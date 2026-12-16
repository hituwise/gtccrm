'use client';

import { useMemo } from 'react';
import { Calendar, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import {
  DATE_PRESETS,
  type ContactDateField,
  type ContactDateFilter,
  type DateCondition,
  type DatePreset,
  isCompleteDateFilter,
  presetFilter,
  resolveBrowserTimeZone,
} from '@/lib/contacts/date-filter';
import { Button } from '@/components/ui/button';

/**
 * "When did they arrive?" filter, shared by the Contacts list and the
 * broadcast audience step.
 *
 * The parent owns the value: `null` means no date filter. Picking a
 * field or condition without a date is allowed — it is simply
 * incomplete, and `resolveDateBounds` returns null so no rows are
 * filtered until a day is chosen.
 *
 * `allowTagAdded` is false when no tags are selected, because "when was
 * the tag added" only has meaning once there is a tag to ask about.
 */
export function DateFilterControls({
  value,
  onChange,
  allowTagAdded,
  className,
}: {
  value: ContactDateFilter | null;
  onChange: (next: ContactDateFilter | null) => void;
  allowTagAdded: boolean;
  className?: string;
}) {
  const t = useTranslations('DateFilter');
  const timeZone = useMemo(() => resolveBrowserTimeZone(), []);

  const active: ContactDateFilter = value ?? {
    field: 'lead_added',
    condition: 'after',
    from: '',
  };
  const field: ContactDateField =
    !allowTagAdded && active.field === 'tag_added' ? 'lead_added' : active.field;

  function update(patch: Partial<ContactDateFilter>) {
    onChange({ ...active, field, ...patch });
  }

  function updateCondition(condition: DateCondition) {
    if (condition === 'between') {
      update({ condition, to: active.to || active.from });
      return;
    }
    update({ condition, to: undefined });
  }

  function applyPreset(preset: DatePreset) {
    onChange(presetFilter(preset, field, timeZone));
  }

  return (
    <div className={className}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Calendar className="size-4 text-muted-foreground" />
          {t('label')}
        </span>
        <div className="flex items-center gap-2">
          {isCompleteDateFilter(value) && (
            <span className="text-[11px] text-primary">{t('active')}</span>
          )}
          {value && (
            <button
              type="button"
              onClick={() => onChange(null)}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
              {t('clear')}
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={field}
          onChange={(e) => update({ field: e.target.value as ContactDateField })}
          aria-label={t('fieldLabel')}
          className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
        >
          <option value="lead_added">{t('field.lead_added')}</option>
          <option value="tag_added" disabled={!allowTagAdded}>
            {t('field.tag_added')}
          </option>
        </select>

        <select
          value={active.condition}
          onChange={(e) => updateCondition(e.target.value as DateCondition)}
          aria-label={t('conditionLabel')}
          className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
        >
          <option value="after">{t('condition.after')}</option>
          <option value="before">{t('condition.before')}</option>
          <option value="between">{t('condition.between')}</option>
        </select>

        <input
          type="date"
          value={active.from}
          onChange={(e) => update({ from: e.target.value })}
          aria-label={t('dateLabel')}
          className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
        />

        {active.condition === 'between' && (
          <>
            <span className="text-xs text-muted-foreground">{t('and')}</span>
            <input
              type="date"
              value={active.to ?? ''}
              onChange={(e) => update({ to: e.target.value })}
              aria-label={t('endDateLabel')}
              className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
            />
          </>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {DATE_PRESETS.map((preset) => (
          <Button
            key={preset}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => applyPreset(preset)}
            className="h-7 border-border px-2 text-[11px] text-muted-foreground hover:bg-muted"
          >
            {t(`presets.${preset}`)}
          </Button>
        ))}
      </div>

      {!allowTagAdded && (
        <p className="mt-2 text-[11px] text-muted-foreground">{t('tagHint')}</p>
      )}
    </div>
  );
}
