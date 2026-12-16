import type { MessageTemplate } from '@/types';

import { extractVariableIndices } from './template-validators';

export interface TemplateUrlButtonSlot {
  /** Index in the template's `buttons` array (what Meta expects). */
  index: number;
  text: string;
  url: string;
}

/**
 * Everything an approved template needs at send time: body {{n}} slots,
 * a text-header variable, and URL buttons whose suffix has a {{1}}.
 *
 * Shared by the inbox composer and the automation builder so both ask
 * for exactly the values Meta will demand — a missing one is a 400.
 */
export interface TemplateVariableSlots {
  bodyVars: number[];
  headerVarCount: number;
  urlButtonSlots: TemplateUrlButtonSlot[];
}

export function collectTemplateSlots(
  template: MessageTemplate
): TemplateVariableSlots {
  const bodyVars = extractVariableIndices(template.body_text);
  const headerVarCount =
    template.header_type === 'text' && template.header_content
      ? extractVariableIndices(template.header_content).length
      : 0;
  const urlButtonSlots: TemplateUrlButtonSlot[] = [];
  (template.buttons ?? []).forEach((b, i) => {
    if (b.type === 'URL' && extractVariableIndices(b.url).length > 0) {
      urlButtonSlots.push({ index: i, text: b.text, url: b.url });
    }
  });
  return { bodyVars, headerVarCount, urlButtonSlots };
}

/** True when the template is fully static and needs no send-time values. */
export function templateHasVariableSlots(
  slots: TemplateVariableSlots
): boolean {
  return (
    slots.bodyVars.length > 0 ||
    slots.headerVarCount > 0 ||
    slots.urlButtonSlots.length > 0
  );
}
