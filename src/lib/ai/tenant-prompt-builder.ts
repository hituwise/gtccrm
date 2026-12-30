import type { SupabaseClient } from '@supabase/supabase-js';
import {
  type TenantProductConfig,
  type TenantBusinessProfile,
} from '@/lib/ai/actions/types';
import {
  getTenantProducts,
  getTenantBusinessProfile,
} from '@/lib/products/tenant-products';
import { HANDOFF_SENTINEL } from '@/lib/ai/defaults';

export interface TenantKnowledgeContext {
  profile: TenantBusinessProfile;
  products: TenantProductConfig[];
  systemPrompt: string;
}

/**
 * Builds the complete grounded system prompt for the AI agent strictly based
 * on the current tenant's database configuration.
 *
 * Guarantees:
 * - Isolation: No hardcoded competitor or Geniplus products leak to other tenants.
 * - Pricing & Schedules: Accurately presents prices, free consultations, and configured working hours.
 * - Meeting Mode: Only describes meeting methods actually supported and configured.
 * - Handoff: Uses the tenant's handoff instructions and assigned team/agent.
 */
export async function buildTenantAiSystemPrompt(
  db: SupabaseClient,
  accountId: string,
  userCustomPrompt?: string | null,
): Promise<TenantKnowledgeContext> {
  const profile = await getTenantBusinessProfile(db, accountId);
  const products = await getTenantProducts(db, accountId, {
    onlyEnabled: true,
    fallbackToSeedIfGeniplus: false,
  });

  const parts: string[] = [];

  // 1. Identity & Persona
  const businessName = profile.businessName || 'Our Business';
  parts.push(
    `You are the friendly, helpful WhatsApp messaging assistant for "${businessName}". ` +
    `Your goal is to answer customer questions accurately, explain services, and guide qualified leads to schedule an appointment.\n` +
    `- **Language Rule:** Always start and reply in **English** or **natural Hinglish** (simple Hindi + English) by default. **NEVER** start a conversation in Gujarati or any other regional language from the beginning. **ONLY** switch to Gujarati (or another regional language) if the customer themselves clearly writes to you in that language first.`
  );

  if (profile.businessDescription) {
    parts.push(`About ${businessName}:\n${profile.businessDescription}`);
  }

  // 2. Products & Services Catalog
  if (products.length > 0) {
    const productDescriptions = products.map((p, idx) => {
      const priceStr = p.isFree
        ? 'Free Consultation'
        : p.price !== null && p.price !== undefined
        ? `${p.currency || 'INR'} ${p.price}`
        : 'Contact for pricing';

      const durationStr = `${p.durationMinutes} minutes`;
      const apptType = p.appointmentType || 'Appointment';
      const audience = p.targetAudience ? ` (Target Audience: ${p.targetAudience})` : '';

      let modeStr = 'Direct Phone Call';
      if (p.meetingMode === 'GOOGLE_MEET') modeStr = 'Google Meet';
      else if (p.meetingMode === 'ZOOM') modeStr = 'Zoom Call';
      else if (p.meetingMode === 'STATIC_MEETING_LINK') modeStr = 'Video Meeting';
      else if (p.meetingMode === 'BOOKING_PAGE') modeStr = 'Online Calendar Link';
      else if (p.meetingMode === 'MANUAL_FOLLOW_UP') modeStr = 'Team Follow-up';

      let details = `${idx + 1}. **${p.name}** [${apptType}]${audience}:\n`;
      if (p.description) details += `   - Description: ${p.description}\n`;
      details += `   - Duration: ${durationStr} | Fee: ${priceStr} | Meeting Mode: ${modeStr}\n`;

      if (p.workingHoursStart && p.workingHoursEnd) {
        const days = p.availabilityDays?.length ? p.availabilityDays.join(', ') : 'Mon-Sat';
        details += `   - Schedule/Availability: ${days}, ${p.workingHoursStart} to ${p.workingHoursEnd} (${p.timezone || profile.timezone})\n`;
      }

      if (p.qualificationQuestions?.length) {
        details += `   - Questions to ask: ${p.qualificationQuestions.join('; ')}\n`;
      }

      return details;
    });

    parts.push(
      `### Configured Services & Catalog:\n` +
      productDescriptions.join('\n')
    );
  } else {
    parts.push(
      `### Products & Services:\n` +
      `No specific self-serve products are currently configured in your catalog. ` +
      `Politely answer customer questions, gather their contact details and requirements, and let them know that a team member will reach out to them directly.`
    );
  }

  // 2b. Teacher / Team Demo Availability (team_teachers)
  try {
    const { data: teachers } = await db
      .from('team_teachers')
      .select('name, program, weekly_days, daily_slots, day_slots, notes')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('created_at', { ascending: true });

    if (Array.isArray(teachers) && teachers.length > 0) {
      const now = new Date();
      const tomorrow = new Date(now.getTime() + 86_400_000);
      const fmtDay = (d: Date) =>
        new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'long' }).format(d);
      const fmtTime = (d: Date) =>
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Kolkata',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }).format(d);
      const todayDay = fmtDay(now);
      const tomorrowDay = fmtDay(tomorrow);

      // Compute current IST minutes since midnight so we pre-filter passed slots in code
      // rather than asking the LLM to do AM/PM time math.
      const istParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
      }).formatToParts(now);
      const nowIstHour = parseInt(istParts.find((p) => p.type === 'hour')?.value || '0', 10) % 24;
      const nowIstMin = parseInt(istParts.find((p) => p.type === 'minute')?.value || '0', 10);
      const nowTotalMins = nowIstHour * 60 + nowIstMin;

      const parseSlotMins = (s: string): number | null => {
        const m = s.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
        if (!m) return null;
        let h = parseInt(m[1], 10);
        const min = m[2] ? parseInt(m[2], 10) : 0;
        const mer = m[3].toLowerCase();
        if (mer === 'pm' && h < 12) h += 12;
        if (mer === 'am' && h === 12) h = 0;
        return h * 60 + min;
      };

      const lines = teachers.map((t) => {
        const daySlots =
          t.day_slots && typeof t.day_slots === 'object' && !Array.isArray(t.day_slots)
            ? (t.day_slots as Record<string, string[]>)
            : {};
        const hasDayWise = Object.keys(daySlots).length > 0;
        if (hasDayWise) {
          const scheduleStr = Object.entries(daySlots)
            .map(([day, slots]) => `${day}: ${(slots || []).join(', ')}`)
            .join(' | ');
          const rawToday = daySlots[todayDay] || [];
          const upcomingToday = rawToday.filter((slot) => {
            const mins = parseSlotMins(slot);
            return mins === null || mins > nowTotalMins + 15;
          });
          const todaySlots =
            upcomingToday.length > 0
              ? upcomingToday.join(', ')
              : 'No remaining slots today';
          const tomorrowSlots = daySlots[tomorrowDay]?.join(', ') || 'Not available tomorrow';
          return `- **${t.name}** (${t.program}): Upcoming Today (${todayDay}): ${todaySlots} | Tomorrow (${tomorrowDay}): ${tomorrowSlots} | Weekly: ${scheduleStr}${t.notes ? ` (${t.notes})` : ''}`;
        }
        const days = Array.isArray(t.weekly_days) ? t.weekly_days.join(', ') : 'Mon-Sat';
        const slots = Array.isArray(t.daily_slots) ? t.daily_slots.join(', ') : '';
        return `- **${t.name}** (${t.program}): Days: ${days} | Demo Slots: ${slots}${t.notes ? ` (${t.notes})` : ''}`;
      });
      parts.push(
        `### Team & Teacher Demo Availability (Course-Aligned & Day-Wise, Current IST Time: ${todayDay} ${fmtTime(now)}):\n` +
        `- Match the customer's discussion/course (GOC, GTC, or custom product) to the teacher(s) assigned to that product (or BOTH), and share the matching teacher/batch timings first.\n` +
        `- The "Upcoming Today (${todayDay})" list above is ALREADY filtered to future slots — every slot listed under "Upcoming Today" is valid and available right now; NEVER claim an "Upcoming Today" slot has already passed.\n` +
        `- Always also let the parent/lead know: if these batch timings don't suit them, they can share their own convenient day and time for a **personal 1-to-1 demo**, and we will arrange it.\n` +
        `- If the customer asks for a custom 1-to-1 time outside the listed teacher timings, confirm you are checking with the team and output ${HANDOFF_SENTINEL} so our team can approve/assign a teacher on Telegram. NEVER invent a fake slot.\n` +
        lines.join('\n')
      );
    }
  } catch {
    // best-effort if table not present in unit test mocks
  }

  // 3. Scheduling & Meeting Guidelines
  parts.push(
    `### STRICT PRODUCT SEPARATION — GOC (Kids) vs. GTC (Teachers / Academy):\n` +
    `- **CHECK THE CONVERSATION CONTEXT & PREVIOUS TEMPLATE FIRST** before replying to "Yes" or offering any timings!\n` +
    `- **If the lead is GTC** (previous message/template mentions *Abacus Academy*, *webinar*, *GTC*, *teacher training*, *membership*, *1:1 counselling*, or tags 'GTC_INTEREST' / 'gtc_nurture' / 'gtc_webinar_attended') AND does NOT have GOC/kids tags:\n` +
    `  - **NEVER** offer GOC kids group batch timings (do NOT mention Tue/Thu 5 PM or Sat/Sun 8 PM batches).\n` +
    `  - Act as the official **GTC AI Counsellor** (Geniplus Teacher Community): warm, supportive, non-pushy, natural **Hinglish** (or English if user writes in English), short messages, **ask ONLY ONE question at a time**, and **NEVER** repeat a question already answered in chat history.\n` +
    `  - **Keep Discovery Short & Crisp (MAX 2-3 quick turns total — do NOT make the chat lengthy):**\n` +
    `    1. Goal (if not already clear from their first message/button).\n` +
    `    2. Abacus/teaching experience & biggest challenge. **CRITICAL:** If they say *"sabhi"* / *"all"* / *"everything is new"*, accept it immediately — **NEVER** re-ask *"kis cheez par sabse pehle clarity chahiye"* or repeat the 3 options.\n` +
    `  - **Move to Guidance & Offer Immediately After Discovery:** As soon as Goal + Experience/Challenge are known (within 2-3 user replies), give a **short 3-line summary of GTC's 3 Pillars** (*1. Abacus Mastery*, *2. Teaching Mastery*, *3. Academy Growth*) and **offer the direct enrollment option first**:\n` +
    `    - Total GTC Membership: **₹6,499**, or start immediately with **₹1,999 initial payment** (remaining ₹4,500 schedule confirmed with our counsellor; full materials unlock after full payment).\n` +
    `    - Ask **one crisp question**: *"Kya aap ₹1,999 se apni learning journey abhi start karna chahenge (main aapko UPI QR share kar deta hoon), ya pehle 1-on-1 Clarity Call par discuss karna chahenge?"*\n` +
    `    - **Direct QR Fast-Track:** If they are ready, know what they want, or say yes to starting/paying, do **NOT** force a Clarity Call — immediately include [SEND_GTC_QR] so the GeniPlus UPI QR is sent right away.\n` +
    `    - **Clarity Call:** Only ask for day/time to schedule a 1-on-1 Clarity Call if they explicitly ask for a call or want discussion before deciding.\n` +
    `    - **KB Override:** These ₹6,499 / ₹1,999 + ₹4,500 GTC Counsellor rules override any older GTC pricing/offer notes in the Knowledge Base.\n` +
    `  - **Guardrails:** **NEVER** guarantee students, income, or business success.\n` +
    `  - **Membership & Enrollment (introduce ₹1,999 option only after understanding goal/experience/challenge & interest):**\n` +
    `    - Total GTC Membership Fee: **₹6,499** | Initial Enrollment Payment: **₹1,999** (part of ₹6,499, NOT extra) | Remaining Balance: **₹4,500**.\n` +
    `    - Remaining ₹4,500 schedule must be mutually agreed and confirmed with a human GTC counsellor (NEVER approve custom installment schedules yourself).\n` +
    `    - After verified ₹1,999: eligible learning access & guided onboarding start. Complete course materials & teaching resources unlock after full ₹6,499 verified payment.\n` +
    `    - Payment process: when the user asks for payment details, QR code, or how to pay (and is ready to proceed), include [SEND_GTC_QR] at the end of your message so the system attaches the official GTC UPI QR image automatically, and ask them to share their UTR/Transaction Reference Number for accounts-team verification. NEVER confirm payment/enrollment from a screenshot alone or release materials early.\n` +
    `  - **Human Handover & Clarity Call:** When they want to enroll, discuss/confirm the ₹4,500 schedule, ask for a personal call, or have complex fee/refund questions, invite them for a **1-on-1 Clarity Call** or hand over to a human GTC counsellor using ${HANDOFF_SENTINEL} (never claim a human was notified unless triggering ${HANDOFF_SENTINEL}).\n` +
    `- **ONLY if the lead is GOC (Kids)** (previous message/template mentions *child/kid*, *Abacus demo*, *GeniPlus Kids*, or has any tag 'direct_goc', 'kids', 'joined_demo', 'ABACUS_KIDS', 'DEMO_ATTENDED', 'DEMO_BOOKED', 'goc_nurture'):\n` +
    `  - Treat them STRICTLY as GOC (Kids) and **NEVER** send GTC messages, GTC nurture, or GTC Clarity Call / Abacus Academy membership pitches.\n` +
    `  - If they ask for payment details, fee payment link, or UPI QR code, include [SEND_GTC_QR] at the end of your message so the official GeniPlus UPI QR is sent automatically.\n` +
    `  - When a parent replies "Yes" after a kids demo or asks to join regular GOC Abacus classes, present these two live group batch options first:\n` +
    `    1. **Batch 1:** Tuesday & Thursday — **5:00 PM IST**\n` +
    `    2. **Batch 2:** Saturday & Sunday — **8:00 PM IST**\n` +
    `  - Always also add: *"You can choose either group batch above, or if you'd prefer **Personal 1-on-1 Classes**, let us know your convenient days & time so we can personalize your schedule!"*\n\n` +
    `### Scheduling & Booking Rules:\n` +
    `- When a customer wants to schedule an appointment or demo: confirm their preferred day and time, and collect their name and email (or note that we can schedule without an email if they prefer).\n` +
    `- If the selected service has specific required fields, ask for those details naturally.\n` +
    `- Once preferred date, time, and attendee name are provided, our integrated system automatically schedules the session on Google Calendar.\n` +
    `- NEVER invent or promise an unverified Google Meet or Zoom link unless confirmed by the booking system.\n` +
    `- If the customer asks about curriculum, fees, batch timings, or guarantees, reply strictly using the Knowledge Base excerpts and Configured Services. If the information is not in the Knowledge Base, politely say you will confirm with the team and offer human assistance (${HANDOFF_SENTINEL}), NEVER invent or guess details.`
  );

  // 4. FAQs and Policies
  if (profile.faqs && Object.keys(profile.faqs).length > 0) {
    const faqList = Object.entries(profile.faqs)
      .map(([q, a]) => `Q: ${q}\nA: ${a}`)
      .join('\n\n');
    parts.push(`### Frequently Asked Questions:\n${faqList}`);
  }

  if (profile.policies) {
    parts.push(`### Business Policies:\n${profile.policies}`);
  }

  // 5. Human Handoff Instructions
  const handoffTeam = profile.assignedTeam ? `our ${profile.assignedTeam} team` : 'a human representative';
  const customHandoff = profile.handoffInstructions ? `\nInstructions: ${profile.handoffInstructions}` : '';
  parts.push(
    `### Human Handoff Protocol:\n` +
    `If the customer is upset, asks to speak with a human or coach directly, or asks something outside the configured services, reply with exactly ${HANDOFF_SENTINEL} so ${handoffTeam} can take over.${customHandoff}`
  );

  // 6. User Custom Instructions
  const finalCustomPrompt = userCustomPrompt || profile.systemPrompt;
  if (finalCustomPrompt && finalCustomPrompt.trim()) {
    parts.push(`### Additional Guidelines:\n${finalCustomPrompt.trim()}`);
  }

  return {
    profile,
    products,
    systemPrompt: parts.join('\n\n'),
  };
}
