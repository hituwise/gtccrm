import type { SupabaseClient } from '@supabase/supabase-js';

import {
  runAutomationsForTrigger,
  type AutomationContext,
} from '@/lib/automations/engine';
import { addContactTagIfAbsent } from './tag-write';
import { MAX_TAG_CHAIN_DEPTH, getTagChainDepth } from './tag-chain';
import { ensureStudentForInterestTag } from '@/lib/students/sync';

export { MAX_TAG_CHAIN_DEPTH, getTagChainDepth } from './tag-chain';

interface AddContactTagAndDispatchInput {
  db: SupabaseClient;
  accountId: string;
  contactId: string;
  tagId: string;
  context?: AutomationContext;
}

export interface AddContactTagResult {
  added: boolean;
  dispatched: boolean;
  reason?: 'duplicate' | 'max_depth';
}

/**
 * Central server-side tag writer. It dispatches tag_added only for a
 * newly-created join and caps chained tag automations to avoid loops.
 */
export async function addContactTagAndDispatch(
  input: AddContactTagAndDispatchInput
): Promise<AddContactTagResult> {
  const { data: targetTag } = await input.db
    .from('tags')
    .select('name')
    .eq('id', input.tagId)
    .maybeSingle();

  const targetTagName = (targetTag?.name as string | undefined)?.trim() ?? '';
  if (/^(?:gtc_nurture|gtc_interest|gtc_webinar)/i.test(targetTagName)) {
    const { data: existingTags } = await input.db
      .from('contact_tags')
      .select('tags(name)')
      .eq('contact_id', input.contactId);

    const hasGocTag = ((existingTags ?? []) as Array<{
      tags: { name?: string } | Array<{ name?: string }> | null;
    }>).some((row) => {
      const t = Array.isArray(row.tags) ? row.tags[0] : row.tags;
      const name = (t?.name ?? '').trim().toLowerCase();
      return (
        name === 'direct_goc' ||
        name === 'kids' ||
        name === 'joined_demo' ||
        name === 'goc_nurture' ||
        name === 'goc_enrolled' ||
        name === 'abacus_kids_interest' ||
        name === 'demo_booked' ||
        name === 'demo_attended'
      );
    });

    if (hasGocTag) {
      return { added: false, dispatched: false };
    }
  }

  const added = await addContactTagIfAbsent(input.db, {
    accountId: input.accountId,
    contactId: input.contactId,
    tagId: input.tagId,
  });

  if (!added) return { added: false, dispatched: false, reason: 'duplicate' };

  try {
    const { data: tagRow } = await input.db
      .from('tags')
      .select('name')
      .eq('id', input.tagId)
      .maybeSingle();
    if (tagRow?.name) {
      await ensureStudentForInterestTag(
        input.db,
        input.accountId,
        input.contactId,
        tagRow.name as string
      );
    }
  } catch (err) {
    console.warn('[students] auto-pull on tag failed', err);
  }

  const depth = getTagChainDepth(input.context);
  if (depth >= MAX_TAG_CHAIN_DEPTH) {
    console.warn('[automations] tag_added chain depth limit reached', {
      accountId: input.accountId,
      contactId: input.contactId,
      tagId: input.tagId,
      depth,
    });
    return { added: true, dispatched: false, reason: 'max_depth' };
  }

  await runAutomationsForTrigger({
    accountId: input.accountId,
    triggerType: 'tag_added',
    contactId: input.contactId,
    context: {
      ...input.context,
      tag_id: input.tagId,
      vars: {
        ...(input.context?.vars ?? {}),
        _tag_chain_depth: depth + 1,
      },
    },
  });

  return { added: true, dispatched: true };
}
