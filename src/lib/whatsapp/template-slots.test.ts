import { describe, expect, it } from 'vitest';
import type { MessageTemplate } from '@/types';
import {
  collectTemplateSlots,
  templateHasVariableSlots,
} from './template-slots';

function template(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 't1',
    user_id: 'u1',
    name: 'welcome',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hello {{1}}',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('collectTemplateSlots', () => {
  it('collects body variables in numeric order', () => {
    const slots = collectTemplateSlots(
      template({ body_text: 'Hi {{2}}, order {{10}} is ready for {{1}}' })
    );
    expect(slots.bodyVars).toEqual([1, 2, 10]);
    expect(slots.headerVarCount).toBe(0);
    expect(slots.urlButtonSlots).toEqual([]);
  });

  it('counts a text header variable but ignores media headers', () => {
    expect(
      collectTemplateSlots(
        template({ header_type: 'text', header_content: 'Hi {{1}}' })
      ).headerVarCount
    ).toBe(1);

    expect(
      collectTemplateSlots(
        template({ header_type: 'image', header_media_url: 'https://x.test/a.png' })
      ).headerVarCount
    ).toBe(0);
  });

  it('only reports URL buttons whose suffix has a variable', () => {
    const slots = collectTemplateSlots(
      template({
        body_text: 'static body',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Yes' },
          { type: 'URL', text: 'Static', url: 'https://x.test/fixed' },
          { type: 'URL', text: 'Booking', url: 'https://x.test/{{1}}' },
          { type: 'COPY_CODE', text: 'Copy', example: 'ABC123' },
        ],
      })
    );
    expect(slots.urlButtonSlots).toEqual([
      { index: 2, text: 'Booking', url: 'https://x.test/{{1}}' },
    ]);
  });
});

describe('templateHasVariableSlots', () => {
  it('is false for a fully static template', () => {
    expect(
      templateHasVariableSlots(
        collectTemplateSlots(
          template({
            body_text: 'Static body',
            buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }],
          })
        )
      )
    ).toBe(false);
  });

  it('is true when only the header or a button needs a value', () => {
    expect(
      templateHasVariableSlots(
        collectTemplateSlots(
          template({
            body_text: 'Static body',
            header_type: 'text',
            header_content: 'Hi {{1}}',
          })
        )
      )
    ).toBe(true);

    expect(
      templateHasVariableSlots(
        collectTemplateSlots(
          template({
            body_text: 'Static body',
            buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/{{1}}' }],
          })
        )
      )
    ).toBe(true);
  });
});
