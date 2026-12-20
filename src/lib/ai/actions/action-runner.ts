import type { SupabaseClient } from '@supabase/supabase-js';
import {
  type ProductKey,
  type ProductActionConfig,
  type ActionPipelineResult,
  type CalendarActionResult,
  type TenantProductConfig,
  type MeetingLinkMode,
  DEFAULT_PRODUCT_CONFIGS,
} from './types';
import { analyzeCustomerIntent } from './intent-detector';
import { applyContactTag } from './tag-service';
import { applyScoringSignals } from './scoring-service';
import { createInternalCrmNote, assignLeadToTeam } from './crm-service';
import {
  executeCheckAvailability,
  executeGetAvailableSlots,
  executeBookAppointment,
  executeRescheduleAppointment,
} from './calendar-actions';
import { findActiveBookingForContact, loadCalendarConfig } from '@/lib/calendar/booking-coordinator';
import { getTenantProducts, getTenantBusinessProfile } from '@/lib/products/tenant-products';
import {
  detectScheduleQuery,
  formatScheduleResponse,
  extractConversationCollectedFields,
  persistConversationState,
  getPersistedConversationState,
  deriveConversationState,
  didAssistantOfferCallOrDemo,
  didAssistantAskForSlot,
  isAffirmativeReply,
  type PersistedConversationState,
} from '@/lib/ai/conversation-state';
import { logAiAction } from './action-logger';
import { formatBookingDateTime, hasDateSpecified, hasTimeSpecified } from '@/lib/calendar/date-parser';
import type { ChatMessage, AiConfig } from '@/lib/ai/types';
import {
  detectLanguage,
  getAskTimePrompt,
  getAskDatePrompt,
  getAskNamePrompt,
  getAskEmailPrompt,
  getCalendarErrorHandoffNotice,
  DEFAULT_NEUTRAL_HANDOFF_MESSAGE,
} from '@/lib/ai/defaults';

export interface RunAiPipelineArgs {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId: string;
  configOwnerUserId?: string;
  inboundText: string;
  messages: ChatMessage[];
  aiConfig?: AiConfig | null;
  productConfigs?: Record<ProductKey, ProductActionConfig> | TenantProductConfig[];
  contactRecord?: {
    id: string;
    name?: string | null;
    email?: string | null;
    phone?: string | null;
    lead_score?: number;
    lead_temperature?: string | null;
  };
  referenceDate?: Date;
}

/**
 * Strips raw internal command strings, tags, and notes to protect customer-facing output.
 */
export function sanitizeCustomerResponse(text: string): string {
  let cleaned = text;

  // Strip potential leaking tags or pseudo-commands
  cleaned = cleaned.replace(/ADD_TAG:\s*[A-Z_]+/gi, '');
  cleaned = cleaned.replace(/REMOVE_TAG:\s*[A-Z_]+/gi, '');
  cleaned = cleaned.replace(/LEAD_SCORE:\s*\d+/gi, '');
  cleaned = cleaned.replace(/LEAD_TEMP(?:ERATURE)?:\s*[a-z_]+/gi, '');
  cleaned = cleaned.replace(/ASSIGN_TO:\s*[a-z0-9_-]+/gi, '');
  cleaned = cleaned.replace(/BOOK_CALENDAR:\s*(?:true|false)/gi, '');
  cleaned = cleaned.replace(/NOTE:\s*.*(?:\n|$)/gi, '');
  cleaned = cleaned.replace(/INTERNAL_NOTE:\s*.*(?:\n|$)/gi, '');
  cleaned = cleaned.replace(/\[\[ACTION:[^\]]+\]\]/gi, '');

  return cleaned.trim();
}

export function formatDemoBookingConfirmation(args: {
  appointmentType: string;
  isoStartTime: string;
  durationMinutes: number;
  timezone?: string;
  meetLink?: string | null;
  meetingMode?: MeetingLinkMode;
  isReschedule?: boolean;
  customerName?: string;
  parentName?: string;
  childName?: string;
  email?: string | null;
}): string {
  const tz = args.timezone || 'Asia/Kolkata';
  const d = new Date(args.isoStartTime);

  const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, day: 'numeric' }).format(d);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(d);
  const month = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'long' }).format(d);
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(d);

  const tzLabel = tz === 'Asia/Kolkata' ? 'IST' : tz;
  const verb = args.isReschedule ? 'has been rescheduled' : 'is booked';

  let msg =
    `Perfect 😊 Your ${args.appointmentType} ${verb}!\n\n` +
    `📅 ${weekday}, ${day} ${month}\n` +
    `⏰ ${time} ${tzLabel}\n` +
    `⏱️ ${args.durationMinutes} minutes`;

  const pName = args.parentName || args.customerName;
  if (pName && !/^(?:there|customer|user)$/i.test(pName)) {
    const isKidsProgram =
      Boolean(args.childName) ||
      /abacus demo|kids|goc/i.test(args.appointmentType);
    msg += `\n👤 ${isKidsProgram ? 'Parent' : 'Name'}: ${pName}`;
  }
  if (args.childName) {
    msg += `\n👦 Child: ${args.childName}`;
  }

  const mode = args.meetingMode || 'GOOGLE_MEET';

  if (args.meetLink && args.meetLink.startsWith('http')) {
    if (mode === 'ZOOM') {
      msg += `\n📹 Zoom: ${args.meetLink}`;
    } else if (mode === 'STATIC_MEETING_LINK') {
      msg += `\n🔗 Meeting Link: ${args.meetLink}`;
    } else {
      msg += `\n💻 Google Meet: ${args.meetLink}`;
    }
  } else if (args.email && args.email.includes('@')) {
    msg += `\n📧 Google Calendar invite sent to: ${args.email}`;
  } else {
    msg += `\n📅 Added to Google Calendar. We will connect with you at the scheduled time.`;
  }

  msg += `\n\nSee you there! 🎉`;
  return msg;
}

/**
 * Core Action Pipeline: executes intent recognition, CRM actions, calendar interactions,
 * and generates grounded, sanitized customer responses.
 */
export async function runAiActionPipeline(
  args: RunAiPipelineArgs,
): Promise<ActionPipelineResult> {
  const {
    db,
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundText,
    messages,
    aiConfig,
    productConfigs,
    contactRecord,
    referenceDate,
  } = args;

  const tagsAdded: string[] = [];
  const tagsRemoved: string[] = [];
  const lang = detectLanguage(inboundText);

  // Resolve Tenant Product Catalogue
  let resolvedCatalogue: TenantProductConfig[] = [];
  if (Array.isArray(productConfigs)) {
    resolvedCatalogue = productConfigs;
  } else if (productConfigs && Object.keys(productConfigs).length > 0) {
    resolvedCatalogue = Object.values(productConfigs);
  } else {
    resolvedCatalogue = await getTenantProducts(db, accountId, { fallbackToSeedIfGeniplus: true });
  }

  const catalogueMap: Record<string, TenantProductConfig> = {};
  for (const p of resolvedCatalogue) {
    catalogueMap[p.productServiceId] = p;
    if (p.productKey) catalogueMap[p.productKey] = p;
  }

  // 1. Analyze intents, products, signals, dates, and times
  const intents = analyzeCustomerIntent({
    currentText: inboundText,
    messages,
    contactEmail: contactRecord?.email,
    catalogue: resolvedCatalogue.length > 0 ? resolvedCatalogue : undefined,
  });

  // Load conversation state from DB and messages
  let persistedState: PersistedConversationState | null = null;
  try {
    persistedState = await getPersistedConversationState(db, conversationId);
  } catch {
    // best-effort
  }
  const derivedState = deriveConversationState(messages, persistedState);

  let primaryProductKey: ProductKey | undefined = intents.products[0];
  const stickyProduct = (persistedState?.productKey || derivedState.productKey) as
    | ProductKey
    | undefined;
  if (stickyProduct) {
    const lowerInbound = inboundText.toLowerCase();
    const explicitGoc = /\b(goc|genipluskids|kid|kids|child|children|son|daughter|parent)\b/i.test(
      lowerInbound
    );
    const explicitGtc = /\b(gtc|teacher|teachers|academy|webinar|masterclass|community)\b/i.test(
      lowerInbound
    );
    if (
      !primaryProductKey ||
      (stickyProduct === 'GTC' && !explicitGoc) ||
      (stickyProduct === 'ABACUS_KIDS' && !explicitGtc)
    ) {
      primaryProductKey = stickyProduct;
    }
  }
  if (primaryProductKey && !intents.products.includes(primaryProductKey)) {
    intents.products.unshift(primaryProductKey);
  }

  const activeProductConfig = primaryProductKey
    ? catalogueMap[primaryProductKey] || (resolvedCatalogue.length === 0 ? DEFAULT_PRODUCT_CONFIGS[primaryProductKey] : undefined)
    : undefined;

  // Ensure stage tags include CALL_REQUESTED when customer accepted or requested a call
  if (
    activeProductConfig &&
    (intents.signals.includes('requests_demo_or_call') || derivedState.state === 'AWAITING_PREFERRED_SLOT')
  ) {
    const isCall =
      activeProductConfig.ctaType === 'Call' ||
      primaryProductKey === 'GTC' ||
      primaryProductKey === 'GOLD' ||
      /call/i.test(activeProductConfig.appointmentType);

    const tagToEnsure = isCall ? 'CALL_REQUESTED' : 'DEMO_REQUESTED';
    if (!intents.stageTagsToAdd.includes(tagToEnsure)) {
      intents.stageTagsToAdd.push(tagToEnsure);
    }
  }

  // 2. Product Tagging (scoped to tenant)
  for (const prodKey of intents.products) {
    const pCfg = catalogueMap[prodKey] || (resolvedCatalogue.length === 0 ? DEFAULT_PRODUCT_CONFIGS[prodKey] : undefined);
    const tagName = pCfg?.tags?.interestTag || pCfg?.tagName;
    if (tagName) {
      const added = await applyContactTag({
        db,
        accountId,
        contactId,
        conversationId,
        tagName,
        color: '#6366F1',
      });
      if (added) tagsAdded.push(tagName);

      await logAiAction({
        db,
        accountId,
        contactId,
        conversationId,
        action: 'AI_PRODUCT_DETECTED',
        details: { productKey: prodKey, tag: tagName },
      });
    }
  }

  // 3. Stage Tagging (e.g. INTERESTED, DEMO_REQUESTED, etc.)
  for (const stageTag of intents.stageTagsToAdd) {
    const added = await applyContactTag({
      db,
      accountId,
      contactId,
      conversationId,
      tagName: stageTag,
    });
    if (added) tagsAdded.push(stageTag);
  }

  // 4. Lead Scoring & Temperature Classification
  const scoreResult = await applyScoringSignals({
    db,
    accountId,
    contactId,
    conversationId,
    newSignals: intents.signals,
    explicitTemperature: intents.temperature,
  });

  let finalLeadTemperature = scoreResult.temperature;
  let finalLeadScore = scoreResult.newScore;

  // 5. Lead Assignment (if product is identified or high intent)
  let assignedAgentId: string | null = null;
  if (activeProductConfig) {
    const teamName = activeProductConfig.assignmentRules?.teamName || activeProductConfig.teamName || 'General';
    const targetAgentId = activeProductConfig.assignmentRules?.assignedAgentId || activeProductConfig.assignedAgentId;

    assignedAgentId = await assignLeadToTeam({
      db,
      accountId,
      conversationId,
      contactId,
      productKey: activeProductConfig.productKey || activeProductConfig.productServiceId,
      targetAgentId,
      teamName,
    });
  }

  // 6. Handle Human Handoff if requested
  if (intents.isHumanHandoffRequested) {
    await applyContactTag({
      db,
      accountId,
      contactId,
      conversationId,
      tagName: 'HUMAN_HANDOFF',
      color: '#EF4444',
    });

    await logAiAction({
      db,
      accountId,
      contactId,
      conversationId,
      action: 'HUMAN_HANDOFF_TRIGGERED',
      details: { text: inboundText },
    });

    const noteCreated = await createInternalCrmNote({
      db,
      accountId,
      contactId,
      conversationId,
      userId: configOwnerUserId,
      productName: activeProductConfig?.appointmentType || 'General Inquiry',
      customerType: intents.customerType || 'Customer',
      mainRequirement: intents.painPoint || 'Customer requested human representative',
      bookingStatus: 'Handoff to human agent',
      nextAction: 'Agent follow up immediately',
    });

    return {
      customerResponse:
        aiConfig?.handoff_message || DEFAULT_NEUTRAL_HANDOFF_MESSAGE,
      productKey: primaryProductKey,
      tagsAdded,
      tagsRemoved,
      leadTemperature: scoreResult.temperature,
      leadScore: scoreResult.newScore,
      assignedAgentId,
      crmNoteCreated: noteCreated,
      isHandoff: true,
    };
  }

  // 7. Calendar Interaction (Check Availability, Get Slots, Book Appointment)
  let calendarResult: CalendarActionResult | undefined = undefined;
  let customerResponse = '';
  let crmNoteCreated: string | undefined = undefined;

  // Check if contact already has an active confirmed booking
  const activeBooking = await findActiveBookingForContact(db, accountId, contactId);

  const calConfig = await loadCalendarConfig(db, accountId);
  const effectiveProductConfig =
    activeProductConfig || (resolvedCatalogue.length > 0 ? resolvedCatalogue[0] : undefined);
  const timezone =
    effectiveProductConfig?.timezone || calConfig?.default_timezone || 'Asia/Kolkata';

  // Schedule or Timing Query (answer strictly from tenant schedule, never invent timings)
  if (detectScheduleQuery(inboundText)) {
    const profile = await getTenantBusinessProfile(db, accountId);
    customerResponse = formatScheduleResponse(effectiveProductConfig, profile, lang);
    return {
      customerResponse: sanitizeCustomerResponse(customerResponse),
      productKey: primaryProductKey,
      tagsAdded,
      tagsRemoved,
      leadTemperature: 'warm',
      leadScore: finalLeadScore,
      assignedAgentId,
      isHandoff: false,
    };
  }

  // If no product is configured for this tenant and customer wants to book
  if (!effectiveProductConfig && (intents.isReadyToBook || intents.hasBothDateAndTime || intents.hasOnlyDate)) {
    customerResponse =
      `Thank you for reaching out! Our team will contact you directly to help schedule and confirm your appointment. What day and time work best for you?`;
    return {
      customerResponse: sanitizeCustomerResponse(customerResponse),
      productKey: primaryProductKey,
      tagsAdded,
      tagsRemoved,
      leadTemperature: 'warm',
      leadScore: finalLeadScore,
      assignedAgentId,
      isHandoff: false,
    };
  }

  // Check if product is in self-scheduling BOOKING_PAGE mode
  if (effectiveProductConfig && effectiveProductConfig.meetingMode === 'BOOKING_PAGE' && (intents.isReadyToBook || intents.signals.includes('requests_demo_or_call'))) {
    const pageUrl = effectiveProductConfig.meetingLink || '';
    customerResponse = pageUrl
      ? `You can choose a convenient slot and complete your booking directly on our calendar page here:\n🔗 ${pageUrl}`
      : `Please visit our booking page to select your preferred appointment slot.`;
    return {
      customerResponse: sanitizeCustomerResponse(customerResponse),
      productKey: primaryProductKey,
      tagsAdded,
      tagsRemoved,
      leadTemperature: 'warm',
      leadScore: finalLeadScore,
      assignedAgentId,
      isHandoff: false,
    };
  }

  const assistantMessages = messages.filter((m) => m.role === 'assistant');
  const lastAssistantMsg = assistantMessages[assistantMessages.length - 1]?.content || '';
  const allHistory = messages.map((m) => m.content).join(' \n ');
  const hasDemoOrCallInHistory = /demo|trial|book|call|schedule/i.test(allHistory);

  const isCannotAttendOrCancel =
    /\b(?:cannot attend|can't attend|cant attend|won't be able to attend|not able to attend|unable to attend|cannot join|can't join|cant join|unable to join|miss the|due to (?:some )?emergency|cancel (?:the |my )?(?:class|session|webinar|demo|meeting|call))\b/i.test(
      inboundText,
    );
  const hasExplicitBookingIntent =
    /\b(?:book|schedule|reschedule|demo|trial|slot|appointment|meeting|call|1-on-1|one-on-one|another time|other time)\b/i.test(
      inboundText,
    );
  const inActiveSlotSelection =
    persistedState?.state === 'AWAITING_PREFERRED_SLOT' ||
    persistedState?.state === 'OFFERED_CALL_OR_DEMO' ||
    Boolean(persistedState?.offeredSlots?.length) ||
    Boolean(persistedState?.preferredDateText) ||
    didAssistantOfferCallOrDemo(lastAssistantMsg) ||
    didAssistantAskForSlot(lastAssistantMsg);

  const currentHasDateOrTime =
    hasDateSpecified(inboundText) || hasTimeSpecified(inboundText);

  const isRescheduleScenario =
    Boolean(activeBooking) &&
    !(isCannotAttendOrCancel && !hasExplicitBookingIntent) &&
    currentHasDateOrTime &&
    Boolean(
      intents.isSlotCheckOrReschedule ||
      hasTimeSpecified(inboundText) ||
      (hasDateSpecified(inboundText) && hasTimeSpecified(inboundText)) ||
      /\b(?:reschedule|change|move|shift|another|other|instead|postpone)\b/i.test(inboundText)
    );

  const isBookingScenario =
    !isRescheduleScenario &&
    !(isCannotAttendOrCancel && !hasExplicitBookingIntent) &&
    (!activeBooking || currentHasDateOrTime) &&
    (intents.isReadyToBook ||
      (intents.hasBothDateAndTime && (hasExplicitBookingIntent || inActiveSlotSelection)) ||
      (intents.hasOnlyDate && intents.hasOnlyTime && (hasExplicitBookingIntent || inActiveSlotSelection)) ||
      ((intents.hasOnlyTime || intents.hasOnlyDate) &&
        (inActiveSlotSelection || (hasDemoOrCallInHistory && hasExplicitBookingIntent))));

  if (isRescheduleScenario && activeBooking && effectiveProductConfig) {
    // A. RESCHEDULING SCENARIO: Customer requested an alternative slot or reschedule
    const inheritedDate = new Date(activeBooking.start_time);
    const bookingTz = activeBooking.timezone || timezone;
    const reschedRefDate = hasDateSpecified(inboundText) ? new Date() : inheritedDate;

    const check = await executeCheckAvailability({
      db,
      accountId,
      contactId,
      conversationId,
      productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
      productConfig: effectiveProductConfig,
      preferredTimeText: inboundText,
      referenceDate: reschedRefDate,
      timezone: bookingTz,
    });

    if (check.available) {
      const isSameSlot =
        Boolean(check.startTime) &&
        Math.abs(
          new Date(activeBooking.start_time).getTime() - new Date(check.startTime).getTime()
        ) < 5 * 60 * 1000;

      const apptName =
        effectiveProductConfig.productKey === 'ABACUS_KIDS'
          ? 'Abacus demo'
          : effectiveProductConfig.appointmentType || effectiveProductConfig.name || 'session';

      if (isSameSlot) {
        // Reconcile existing confirmed booking for the same slot
        customerResponse = formatDemoBookingConfirmation({
          appointmentType: apptName,
          isoStartTime: activeBooking.start_time,
          durationMinutes: effectiveProductConfig.durationMinutes,
          timezone: bookingTz,
          meetLink: activeBooking.meet_link,
          meetingMode: effectiveProductConfig.meetingMode,
          isReschedule: false,
          parentName: contactRecord?.name || undefined,
        });
      } else {
        const reschedRes = await executeRescheduleAppointment({
          db,
          accountId,
          contactId,
          conversationId,
          configOwnerUserId,
          existingBookingId: activeBooking.id,
          productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
          productConfig: effectiveProductConfig,
          preferredTimeText: inboundText,
          customerName: contactRecord?.name || 'there',
          timezone: bookingTz,
          referenceDate: reschedRefDate,
        });

        calendarResult = reschedRes;

        if (reschedRes.success) {
          customerResponse = formatDemoBookingConfirmation({
            appointmentType: apptName,
            isoStartTime: check.startTime,
            durationMinutes: effectiveProductConfig.durationMinutes,
            timezone: bookingTz,
            meetLink: reschedRes.meetLink,
            meetingMode: effectiveProductConfig.meetingMode,
            isReschedule: true,
            parentName: contactRecord?.name || undefined,
          });
        } else {
          customerResponse =
            `I couldn't move your appointment to that slot on the calendar. Let me know another time that works for you!`;
        }
      }
    } else {
      const alternatives = await executeGetAvailableSlots(
        {
          db,
          accountId,
          contactId,
          conversationId,
          productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
          productConfig: effectiveProductConfig,
          preferredTimeText: inboundText,
          timezone: bookingTz,
        },
        check.startTime,
        3,
      );

      calendarResult = {
        action: 'get_available_slots',
        success: true,
        available: false,
        slots: alternatives,
      };

      await persistConversationState(db, accountId, contactId, conversationId, {
        state: 'AWAITING_PREFERRED_SLOT',
        productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
        appointmentType: effectiveProductConfig.appointmentType,
        offeredSlots: alternatives,
      });

      if (alternatives.length > 0) {
        const bookedSlotFormatted = formatBookingDateTime(check.startTime, bookingTz);
        const slotsList = alternatives.map((s) => `• ${s.humanText}`).join('\n');
        customerResponse =
          `${bookedSlotFormatted} is unfortunately booked, but I found these alternative open slots on our calendar:\n\n` +
          `${slotsList}\n\n` +
          `Which one works best for you?`;
      } else {
        customerResponse =
          `That slot is currently unavailable. Could you let me know another day or time that works for you?`;
      }
    }
  } else if (isBookingScenario && effectiveProductConfig) {
    // B. NEW BOOKING SCENARIO
    let preferredTimeText = inboundText;

    // Check if user is picking one of the offered slots
    if (persistedState?.offeredSlots && persistedState.offeredSlots.length > 0) {
      const matchSlot = persistedState.offeredSlots.find((s) => {
        const textMatch = inboundText.toLowerCase();
        const slotText = s.humanText.toLowerCase();
        return textMatch.includes(slotText) || slotText.includes(textMatch) ||
               (hasTimeSpecified(inboundText) && s.startTime.includes(inboundText)) ||
               (hasTimeSpecified(inboundText) && s.humanText.toLowerCase().includes(textMatch));
      });
      if (matchSlot) {
        // Use exact ISO timestamp to lock the date and timezone across turns
        preferredTimeText = matchSlot.startTime || matchSlot.humanText;
      }
    }

    if (!(hasDateSpecified(preferredTimeText) && hasTimeSpecified(preferredTimeText))) {
      // If current input has neither date nor time, look back at the most recent user message that provided slot info
      if (!hasDateSpecified(preferredTimeText) && !hasTimeSpecified(preferredTimeText)) {
        const slotMsg = [...messages].reverse().find(
          (m) => m.role === 'user' && (hasDateSpecified(m.content) || hasTimeSpecified(m.content))
        );
        if (slotMsg) {
          preferredTimeText = slotMsg.content;
        }
      }

      // If current input has time but no date, combine with previous user date
      if (hasTimeSpecified(preferredTimeText) && !hasDateSpecified(preferredTimeText)) {
        if (persistedState?.preferredDateText && hasDateSpecified(persistedState.preferredDateText)) {
          preferredTimeText = `${persistedState.preferredDateText} at ${preferredTimeText}`;
        } else {
          const prevDateMsg = [...messages]
            .reverse()
            .find((m) => m.role === 'user' && hasDateSpecified(m.content));
          if (prevDateMsg) {
            preferredTimeText = `${prevDateMsg.content} at ${preferredTimeText}`;
          }
        }
      } else if (hasDateSpecified(preferredTimeText) && !hasTimeSpecified(preferredTimeText)) {
        // If current input has date but no time, combine with previous user time
        const prevTimeMsg = [...messages]
          .reverse()
          .find((m) => m.role === 'user' && hasTimeSpecified(m.content));
        if (prevTimeMsg) {
          preferredTimeText = `${preferredTimeText} at ${prevTimeMsg.content}`;
        }
      }
    }

    const collected = extractConversationCollectedFields(messages, contactRecord);

    const isChildCourse =
      effectiveProductConfig.category?.toLowerCase().includes('kid') ||
      effectiveProductConfig.productServiceId === 'ABACUS_KIDS' ||
      effectiveProductConfig.productServiceId === 'RUBIKS_CUBE' ||
      Boolean(collected.childAge || intents.childAge) ||
      collected.isChildCourse ||
      /son|daughter|child|kid/i.test(inboundText) ||
      messages.some((m) => m.role === 'user' && /son|daughter|child|kid/i.test(m.content));

    const childAge = collected.childAge || intents.childAge || null;
    const childName = collected.childName || intents.childName || null;
    const parentName =
      collected.parentName ||
      (collected.explicitNameProvided ? collected.customerName : null) ||
      (intents.explicitNameProvided ? intents.customerName : null) ||
      null;

    const effectiveEmail = collected.email || intents.email || contactRecord?.email || null;
    const emailExplicitlyDeclined = Boolean(collected.noEmailExplicitlyStated || intents.noEmailExplicitlyStated);
    const emailAlreadyAsked = collected.lastQuestionAsked === 'ASKED_EMAIL';

    const hasDate = Boolean(
      intents.requestedDateText ||
      hasDateSpecified(inboundText) ||
      (preferredTimeText && hasDateSpecified(preferredTimeText))
    );
    const hasTime = Boolean(
      intents.requestedTimeText ||
      hasTimeSpecified(inboundText) ||
      (preferredTimeText && hasTimeSpecified(preferredTimeText))
    );

    const isPlaceholderName = (name?: string | null) =>
      !name || /^(?:parent|customer|there|test|lead|user|\+\d+)$/i.test(name.trim());

    const hasExplicitChatName = Boolean(
      parentName ||
      childName ||
      (collected.explicitNameProvided && collected.customerName) ||
      (intents.explicitNameProvided && intents.customerName)
    );

    const hasVerifiedContactRecord = Boolean(
      contactRecord?.name &&
      !isPlaceholderName(contactRecord.name) &&
      (Boolean(contactRecord?.email) || !effectiveProductConfig.requiredFields?.includes('email'))
    );

    const hasKnownName = hasExplicitChatName || hasVerifiedContactRecord;

    // Immediately persist customer email if newly discovered
    if (effectiveEmail && contactRecord && contactRecord.email !== effectiveEmail) {
      await db
        .from('contacts')
        .update({ email: effectiveEmail, updated_at: new Date().toISOString() })
        .eq('id', contactId);
    }

    if (!hasDate && !hasTime) {
      // Allow conversational flow to proceed via LLM & Knowledge Base
      customerResponse = '';
    } else if (!hasDate) {
      const apptLabel =
        effectiveProductConfig.productKey === 'ABACUS_KIDS'
          ? 'demo session'
          : effectiveProductConfig.appointmentType || 'session';
      customerResponse = getAskDatePrompt(
        effectiveProductConfig.customPrompts?.askDate,
        lang,
        apptLabel,
      );
    } else if (!hasTime) {
      customerResponse = getAskTimePrompt(
        effectiveProductConfig.customPrompts?.askTime,
        lang,
      );
    } else if (!hasKnownName) {
      if (isChildCourse && !effectiveEmail) {
        customerResponse =
          `To schedule the demo on our calendar for ${preferredTimeText}, could you please share:\n\n` +
          `1. Parent's name\n` +
          `2. Child's name\n` +
          `3. Email address (for the Google Calendar invite, or let us know if you'd like to book without email 😊)`;
      } else {
        customerResponse = getAskNamePrompt(
          effectiveProductConfig.customPrompts?.askName,
          lang,
        );
      }
    } else if (effectiveProductConfig.requiredFields?.includes('email') && !effectiveEmail && !emailExplicitlyDeclined && !emailAlreadyAsked) {
      customerResponse = getAskEmailPrompt(
        effectiveProductConfig.customPrompts?.askEmail,
        lang,
      );
    } else {
      // ALL REQUIRED FIELDS PRESENT: Construct validated booking object & execute
      const effectiveAttendeeName =
        parentName ||
        collected.customerName ||
        intents.customerName ||
        (contactRecord?.name && !isPlaceholderName(contactRecord.name) ? contactRecord.name : 'Customer');

      if (parentName && contactRecord && contactRecord.name !== parentName) {
        await db
          .from('contacts')
          .update({ name: parentName, email: effectiveEmail, updated_at: new Date().toISOString() })
          .eq('id', contactId);
      }

      const check = await executeCheckAvailability({
        db,
        accountId,
        contactId,
        conversationId,
        productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
        productConfig: effectiveProductConfig,
        preferredTimeText,
        timezone,
        referenceDate,
      });

      if (check.available) {
        if (activeBooking) {
          const isSameSlot =
            Boolean(check.startTime) &&
            Math.abs(
              new Date(activeBooking.start_time).getTime() - new Date(check.startTime).getTime()
            ) < 5 * 60 * 1000;

          if (isSameSlot) {
            // Reconcile existing confirmed booking rather than creating duplicate
            const bookedTag =
              effectiveProductConfig.tags?.bookedTag ||
              (effectiveProductConfig.ctaType === 'Call' ? 'CALL_BOOKED' : 'DEMO_BOOKED');
            if (!tagsAdded.includes(bookedTag)) tagsAdded.push(bookedTag);

            await persistConversationState(db, accountId, contactId, conversationId, {
              state: 'BOOKED',
              productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
              appointmentType: effectiveProductConfig.appointmentType,
              parsedStartTime: activeBooking.start_time,
            });

            const apptName =
              effectiveProductConfig.productKey === 'ABACUS_KIDS'
                ? 'Abacus demo'
                : effectiveProductConfig.appointmentType || effectiveProductConfig.name || 'session';

            customerResponse = formatDemoBookingConfirmation({
              appointmentType: apptName,
              isoStartTime: activeBooking.start_time,
              durationMinutes: effectiveProductConfig.durationMinutes,
              timezone,
              meetLink: activeBooking.meet_link,
              meetingMode: effectiveProductConfig.meetingMode,
              parentName: parentName || effectiveAttendeeName,
              childName: childName || undefined,
              email: effectiveEmail,
            });
          } else {
            // Reschedule rather than duplicating
            const reschedRes = await executeRescheduleAppointment({
              db,
              accountId,
              contactId,
              conversationId,
              configOwnerUserId,
              existingBookingId: activeBooking.id,
              productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
              productConfig: effectiveProductConfig,
              preferredTimeText,
              customerName: effectiveAttendeeName,
              timezone,
              referenceDate,
            });

            calendarResult = reschedRes;

            if (reschedRes.success) {
              const apptName =
                effectiveProductConfig.productKey === 'ABACUS_KIDS'
                  ? 'Abacus demo'
                  : effectiveProductConfig.appointmentType || effectiveProductConfig.name || 'session';
              customerResponse = formatDemoBookingConfirmation({
                appointmentType: apptName,
                isoStartTime: check.startTime,
                durationMinutes: effectiveProductConfig.durationMinutes,
                timezone,
                meetLink: reschedRes.meetLink,
                meetingMode: effectiveProductConfig.meetingMode,
                isReschedule: true,
                parentName: parentName || effectiveAttendeeName,
                childName: childName || undefined,
                email: effectiveEmail,
              });
            } else {
              customerResponse =
                `I couldn't move your appointment to that slot on the calendar. Let me know another time that works for you!`;
            }
          }
        } else {
          // Book new appointment
          const bookRes = await executeBookAppointment({
            db,
            accountId,
            contactId,
            conversationId,
            configOwnerUserId,
            productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
            productConfig: effectiveProductConfig,
            preferredTimeText,
            email: effectiveEmail || null,
            childAge,
            customerName: effectiveAttendeeName,
            parentName: parentName || effectiveAttendeeName,
            childName: childName || undefined,
            timezone,
            referenceDate,
          });

          calendarResult = bookRes;

          if (bookRes.success) {
            const bookedTag =
              effectiveProductConfig.tags?.bookedTag ||
              (effectiveProductConfig.ctaType === 'Call' ? 'CALL_BOOKED' : 'DEMO_BOOKED');
            tagsAdded.push(bookedTag);

            finalLeadScore = Math.min(100, finalLeadScore + 25);
            const isExplicitHotApproved =
              effectiveProductConfig.autoHotOnBooking === true ||
              (effectiveProductConfig.ctaType === 'Demo' && (childAge !== undefined || Boolean(effectiveEmail)));

            if (isExplicitHotApproved || finalLeadScore >= 71) {
              finalLeadTemperature = 'hot';
            } else if (finalLeadScore >= 31) {
              finalLeadTemperature = 'warm';
            }

            await persistConversationState(db, accountId, contactId, conversationId, {
              state: 'BOOKED',
              productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
              appointmentType: effectiveProductConfig.appointmentType,
              parsedStartTime: check.startTime,
            });

            const apptName =
              effectiveProductConfig.productKey === 'ABACUS_KIDS'
                ? 'Abacus demo'
                : effectiveProductConfig.appointmentType || effectiveProductConfig.name || 'session';
            customerResponse = formatDemoBookingConfirmation({
              appointmentType: apptName,
              isoStartTime: check.startTime,
              durationMinutes: effectiveProductConfig.durationMinutes,
              timezone,
              meetLink: bookRes.meetLink,
              meetingMode: effectiveProductConfig.meetingMode,
              parentName: parentName || effectiveAttendeeName,
              childName: childName || undefined,
              email: effectiveEmail,
            });
          } else {
            // Calendar booking failed: create CRM milestone note and assign team
            const apptName = effectiveProductConfig.appointmentType || effectiveProductConfig.name || 'session';

            const noteId = await createInternalCrmNote({
              db,
              accountId,
              contactId,
              conversationId,
              userId: configOwnerUserId,
              productName: apptName,
              customerType: intents.customerType || 'Customer',
              mainRequirement: `Calendar Booking Failed: ${bookRes.error || 'Provider Error'}`,
              importantInfo: `Requested slot: ${preferredTimeText}. Attendee: ${effectiveAttendeeName}`,
              bookingStatus: 'Calendar Booking Failed — Manual Scheduling Required',
              nextAction: 'Contact customer directly to schedule call manually',
            });

            const assignedAgent = await assignLeadToTeam({
              db,
              accountId,
              contactId,
              conversationId,
              productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
              teamName: effectiveProductConfig.teamName,
            });

            const followUpApplied = await applyContactTag({
              db,
              accountId,
              contactId,
              conversationId,
              tagName: 'FOLLOW_UP_REQUIRED',
              color: '#F97316',
            });
            if (followUpApplied && !tagsAdded.includes('FOLLOW_UP_REQUIRED')) {
              tagsAdded.push('FOLLOW_UP_REQUIRED');
            }

            await persistConversationState(db, accountId, contactId, conversationId, {
              state: 'AWAITING_PREFERRED_SLOT',
              productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
              appointmentType: effectiveProductConfig.appointmentType,
            });

            const handoffSucceeded = Boolean(noteId || assignedAgent);
            customerResponse = getCalendarErrorHandoffNotice(
              null,
              apptName,
              preferredTimeText,
              lang,
            );
          }
        }
      } else if (
        activeBooking &&
        check.startTime &&
        Math.abs(new Date(activeBooking.start_time).getTime() - new Date(check.startTime).getTime()) < 5 * 60 * 1000
      ) {
        // Slot is marked busy on Google Calendar because THIS contact already has it booked! Reconcile:
        const bookedTag =
          effectiveProductConfig.tags?.bookedTag ||
          (effectiveProductConfig.ctaType === 'Call' ? 'CALL_BOOKED' : 'DEMO_BOOKED');
        if (!tagsAdded.includes(bookedTag)) tagsAdded.push(bookedTag);

        await persistConversationState(db, accountId, contactId, conversationId, {
          state: 'BOOKED',
          productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
          appointmentType: effectiveProductConfig.appointmentType,
          parsedStartTime: activeBooking.start_time,
        });

        const apptName =
          effectiveProductConfig.productKey === 'ABACUS_KIDS'
            ? 'Abacus demo'
            : effectiveProductConfig.appointmentType || effectiveProductConfig.name || 'session';

        customerResponse = formatDemoBookingConfirmation({
          appointmentType: apptName,
          isoStartTime: activeBooking.start_time,
          durationMinutes: effectiveProductConfig.durationMinutes,
          timezone,
          meetLink: activeBooking.meet_link,
          meetingMode: effectiveProductConfig.meetingMode,
          parentName: parentName || effectiveAttendeeName,
          childName: childName || undefined,
          email: effectiveEmail,
        });
      } else if (check.conflictReason === 'Requested time has already passed') {
        await persistConversationState(db, accountId, contactId, conversationId, {
          state: 'AWAITING_PREFERRED_SLOT',
          productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
          appointmentType: effectiveProductConfig.appointmentType,
        });
        customerResponse =
          `That time (${check.humanText || preferredTimeText}) has already passed today. ` +
          `Could you please share an upcoming time slot (today later or tomorrow) that works for you?`;
      } else if (
        check.error ||
        check.conflictReason?.includes('permission is disabled') ||
        check.conflictReason?.includes('not connected') ||
        check.conflictReason?.includes('Calendar is not connected') ||
        check.conflictReason?.includes('Unable to verify')
      ) {
        const apptName = effectiveProductConfig.appointmentType || effectiveProductConfig.name || 'session';

        const noteId = await createInternalCrmNote({
          db,
          accountId,
          contactId,
          conversationId,
          userId: configOwnerUserId,
          productName: apptName,
          customerType: intents.customerType || 'Customer',
          mainRequirement: `Calendar Availability Check Failed: ${check.conflictReason || check.error}`,
          importantInfo: `Requested slot: ${check.humanText || preferredTimeText}`,
          bookingStatus: 'Calendar Check Failed — Manual Scheduling Required',
          nextAction: 'Verify availability manually and contact customer',
        });

        const assignedAgent = await assignLeadToTeam({
          db,
          accountId,
          contactId,
          conversationId,
          productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
          teamName: effectiveProductConfig.teamName,
        });

        const followUpApplied = await applyContactTag({
          db,
          accountId,
          contactId,
          conversationId,
          tagName: 'FOLLOW_UP_REQUIRED',
          color: '#F97316',
        });
        if (followUpApplied && !tagsAdded.includes('FOLLOW_UP_REQUIRED')) {
          tagsAdded.push('FOLLOW_UP_REQUIRED');
        }

        await persistConversationState(db, accountId, contactId, conversationId, {
          state: 'AWAITING_PREFERRED_SLOT',
          productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
          appointmentType: effectiveProductConfig.appointmentType,
        });

        const handoffSucceeded = Boolean(noteId || assignedAgent);
        customerResponse = getCalendarErrorHandoffNotice(
          null,
          apptName,
          check.humanText,
          lang,
        );
      } else {
        const alternatives = await executeGetAvailableSlots(
          {
            db,
            accountId,
            contactId,
            conversationId,
            productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
            productConfig: effectiveProductConfig,
            preferredTimeText,
            timezone,
            referenceDate,
          },
          check.startTime,
          3,
        );

        calendarResult = {
          action: 'get_available_slots',
          success: true,
          available: false,
          slots: alternatives,
        };

        await persistConversationState(db, accountId, contactId, conversationId, {
          state: 'AWAITING_PREFERRED_SLOT',
          productKey: effectiveProductConfig.productKey || effectiveProductConfig.productServiceId,
          appointmentType: effectiveProductConfig.appointmentType,
          offeredSlots: alternatives,
          preferredDateText: hasDate ? preferredTimeText : undefined,
        });

        if (alternatives.length > 0) {
          const bookedSlotFormatted = formatBookingDateTime(check.startTime, timezone);
          const slotsList = alternatives.map((s) => `• ${s.humanText}`).join('\n');
          customerResponse =
            `${bookedSlotFormatted} is unfortunately booked, but I found these alternative open slots on our calendar:\n\n` +
            `${slotsList}\n\n` +
            `Which one works best for you?`;
        } else {
          customerResponse =
            `That slot is currently unavailable. Could you let me know another day or time that works for you?`;
        }
      }
    }
  } else if (intents.hasOnlyDate && !intents.hasOnlyTime) {
    customerResponse = getAskTimePrompt(
      activeProductConfig?.customPrompts?.askTime,
      lang,
    );
  } else if (intents.hasOnlyTime && !intents.hasOnlyDate) {
    customerResponse = getAskDatePrompt(
      activeProductConfig?.customPrompts?.askDate,
      lang,
      activeProductConfig?.name,
    );
  } else if (intents.signals.includes('asks_payment') || intents.signals.includes('ready_to_join')) {
    // Ready to join / payment intent
    crmNoteCreated = await createInternalCrmNote({
      db,
      accountId,
      contactId,
      conversationId,
      userId: configOwnerUserId,
      productName: activeProductConfig?.appointmentType || 'Program',
      customerType: intents.customerType || 'Customer',
      mainRequirement: intents.painPoint || 'Ready to enroll and pay',
      bookingStatus: 'Payment requested',
      nextAction: 'Provide payment link / invoice details',
    });

    customerResponse =
      `Fantastic! We're excited to have you join us. I'll get the enrollment details and payment link ready for you right now.`;
  } else if (intents.signals.includes('requests_demo_or_call') && activeProductConfig) {
    // Demo or Call requested
    crmNoteCreated = await createInternalCrmNote({
      db,
      accountId,
      contactId,
      conversationId,
      userId: configOwnerUserId,
      productName: activeProductConfig.appointmentType,
      customerType: intents.customerType || 'Customer',
      mainRequirement: intents.painPoint || 'Demo / Call requested',
      bookingStatus: 'Awaiting date & time',
      nextAction: 'Confirm preferred demo slot',
    });

    await persistConversationState(db, accountId, contactId, conversationId, {
      state: 'AWAITING_PREFERRED_SLOT',
      productKey: activeProductConfig.productKey || activeProductConfig.productServiceId,
      appointmentType: activeProductConfig.appointmentType,
    });

    const isSon = /son/i.test(inboundText);
    const isDaughter = /daughter/i.test(inboundText);
    const relation = isSon ? 'son' : isDaughter ? 'daughter' : 'child';
    const agePart = intents.childAge ? ` for your ${intents.childAge}-year-old ${relation}` : '';
    const apptLabel =
      activeProductConfig.productKey === 'ABACUS_KIDS'
        ? 'Abacus demo'
        : activeProductConfig.appointmentType;

    const hasEmail = Boolean(intents.email || contactRecord?.email);
    if (activeProductConfig.productKey === 'GTC') {
      customerResponse =
        `Wonderful! We'd be happy to arrange a quick call with our training advisor. What day and time work best for you?`;
    } else {
      customerResponse = hasEmail
        ? `Wonderful! Our ${apptLabel} takes about ${activeProductConfig.durationMinutes} minutes${agePart}. What day and time work best for you?`
        : `Wonderful 😊 We can arrange a ${activeProductConfig.durationMinutes}-minute ${apptLabel}${agePart}. What day and time work best for you?`;
    }
  } else if (primaryProductKey && activeProductConfig) {
    // Product intent detected without immediate booking slot
    const assistantMessages = messages.filter((m) => m.role === 'assistant');
    const alreadyOffered = assistantMessages.some((m) => didAssistantOfferCallOrDemo(m.content));

    if (alreadyOffered) {
      await persistConversationState(db, accountId, contactId, conversationId, {
        state: 'AWAITING_PREFERRED_SLOT',
        productKey: activeProductConfig.productKey || activeProductConfig.productServiceId,
        appointmentType: activeProductConfig.appointmentType,
      });

      if (activeProductConfig.productKey === 'GTC') {
        customerResponse =
          `We'd be happy to arrange a quick call with our training advisor. What day and time work best for your schedule?`;
      } else {
        const apptLabel =
          activeProductConfig.productKey === 'ABACUS_KIDS'
            ? 'Abacus demo'
            : activeProductConfig.appointmentType;
        customerResponse = `What day and time work best for you to connect for the ${apptLabel}?`;
      }
    } else {
      await persistConversationState(db, accountId, contactId, conversationId, {
        state: 'OFFERED_CALL_OR_DEMO',
        productKey: activeProductConfig.productKey || activeProductConfig.productServiceId,
        appointmentType: activeProductConfig.appointmentType,
      });

      crmNoteCreated = await createInternalCrmNote({
        db,
        accountId,
        contactId,
        conversationId,
        userId: configOwnerUserId,
        productName: activeProductConfig.appointmentType,
        customerType: intents.customerType || 'Customer',
        mainRequirement: intents.painPoint || 'Interested in product',
        bookingStatus: 'Initial inquiry',
        nextAction: 'Offer free demo / introductory call',
      });

      customerResponse =
        `Great! Our ${activeProductConfig.name} is designed to ${activeProductConfig.description || 'help you achieve your goals'}. Would you like to schedule a ${activeProductConfig.durationMinutes}-minute ${activeProductConfig.appointmentType}?`;
    }
  }

  // Ensure customer response never contains internal commands or notes
  const sanitizedResponse = sanitizeCustomerResponse(customerResponse || '');

  return {
    customerResponse: sanitizedResponse,
    productKey: primaryProductKey,
    tagsAdded,
    tagsRemoved,
    leadTemperature: finalLeadTemperature,
    leadScore: finalLeadScore,
    assignedAgentId,
    crmNoteCreated,
    calendarResult,
    isHandoff: false,
  };
}
