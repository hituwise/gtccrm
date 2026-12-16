'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ExternalLink,
  FileSpreadsheet,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useCan } from '@/hooks/use-can';
import { cn } from '@/lib/utils';
import type { SheetColumnKey, SheetColumnMap, SheetLeadSource } from '@/types';

import { SettingsPanelHead } from './settings-panel-head';

/**
 * Settings → Lead sources.
 *
 * One card per Google Sheet tab. Each sync upserts the rows into
 * contacts, stores unmapped columns as custom fields, and applies the
 * source's tag — which is what starts the `tag_added` nurture
 * automation. The drip itself is edited on the Automations page, not
 * here; this panel only answers "where do leads come from?".
 */

const NONE = '__none__';
const COLUMN_KEYS: SheetColumnKey[] = [
  'phone',
  'name',
  'email',
  'company',
  'tags',
  'date',
];
const INTERVAL_OPTIONS = [5, 15, 30, 60, 180, 360, 720, 1440];
const PREVIEW_ROWS = 5;

interface MappingState {
  phone: string;
  name: string;
  email: string;
  company: string;
  tags: string;
  date: string;
}

interface DraftState {
  id?: string;
  name: string;
  sheet_url: string;
  gid: string;
  header_row: number;
  mapping: MappingState;
  default_country: string;
  tag_name: string;
  save_extra_fields: boolean;
  sync_interval_minutes: number;
  is_active: boolean;
  /** `YYYY-MM-DD`; empty means import every row. */
  lead_since: string;
}

interface PreviewState {
  headers: string[];
  rows: string[][];
  mode: 'service_account' | 'public_csv';
  tabTitle: string | null;
  totalRows: number;
  issues: string[];
}

function emptyMapping(): MappingState {
  return {
    phone: NONE,
    name: NONE,
    email: NONE,
    company: NONE,
    tags: NONE,
    date: NONE,
  };
}

function emptyDraft(): DraftState {
  return {
    name: '',
    sheet_url: '',
    gid: '',
    header_row: 1,
    mapping: emptyMapping(),
    default_country: 'IN',
    tag_name: 'nurture',
    save_extra_fields: true,
    sync_interval_minutes: 15,
    is_active: true,
    lead_since: '',
  };
}

function mappingFromSource(
  map: SheetColumnMap | null | undefined
): MappingState {
  const next = emptyMapping();
  for (const key of COLUMN_KEYS) {
    const value = map?.[key];
    if (value) next[key] = value;
  }
  return next;
}

/** Patch for the API: empty selects become explicit clears. */
function mappingPatch(mapping: MappingState): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const key of COLUMN_KEYS) {
    patch[key] = mapping[key] === NONE ? null : mapping[key];
  }
  return patch;
}

function intervalLabel(minutes: number): string {
  if (minutes >= 1440) return `${Math.round(minutes / 1440)} d`;
  if (minutes >= 60) return `${Math.round(minutes / 60)} h`;
  return `${minutes} min`;
}

function statusTone(status: SheetLeadSource['last_status']): string {
  if (status === 'success') return 'bg-emerald-500/15 text-emerald-500';
  if (status === 'partial') return 'bg-amber-500/15 text-amber-500';
  return 'bg-red-500/15 text-red-400';
}

function relativeTime(iso: string, locale = 'en'): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diff = Date.now() - then;
  const minute = 60_000;
  if (diff < minute) return 'just now';
  if (diff < 60 * minute) {
    return `${Math.round(diff / minute)} min ago`;
  }
  if (diff < 24 * 60 * minute) {
    return `${Math.round(diff / (60 * minute))} h ago`;
  }
  return new Date(iso).toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function LeadSourcesPanel() {
  const t = useTranslations('Settings.leadSources');
  const canEdit = useCan('edit-settings');

  const [sources, setSources] = useState<SheetLeadSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/sheets/sources', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t('loadFailed'));
        setSources([]);
        return;
      }
      setSources((data.sources as SheetLeadSource[]) ?? []);
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
    // `t` is stable for the lifetime of the component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const headers = useMemo(() => preview?.headers ?? [], [preview]);

  const headerOptions = useMemo(() => {
    const seen = new Set<string>(headers);
    // A saved mapping may point at a header the sheet no longer has.
    // Keep it selectable so the dialog explains the mismatch instead of
    // silently switching the user to another column.
    if (draft) {
      for (const key of COLUMN_KEYS) {
        const value = draft.mapping[key];
        if (value !== NONE) seen.add(value);
      }
    }
    return [...seen];
  }, [headers, draft]);

  const loadPreview = useCallback(
    async (
      args: { sheet_url: string; gid: string; header_row: number },
      applySuggested: boolean
    ) => {
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await fetch('/api/sheets/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sheet_url: args.sheet_url,
            gid: args.gid || undefined,
            header_row: args.header_row,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setPreview(null);
          setPreviewError(data.error ?? t('previewFailed'));
          return;
        }
        const next: PreviewState = {
          headers: (data.headers as string[]) ?? [],
          rows: (data.rows as string[][]) ?? [],
          mode:
            data.mode === 'service_account' ? 'service_account' : 'public_csv',
          tabTitle: data.tabTitle ?? null,
          totalRows: Number(data.totalRows) || 0,
          issues: (data.issues as string[]) ?? [],
        };
        setPreview(next);
        if (applySuggested) {
          setDraft((current) =>
            current
              ? {
                  ...current,
                  mapping: mappingFromSource(data.suggested as SheetColumnMap),
                }
              : current
          );
        }
      } catch {
        setPreview(null);
        setPreviewError(t('previewFailed'));
      } finally {
        setPreviewLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const openCreate = () => {
    setPreview(null);
    setPreviewError(null);
    setDraft(emptyDraft());
  };

  const openEdit = (source: SheetLeadSource) => {
    const next: DraftState = {
      id: source.id,
      name: source.name,
      sheet_url: source.sheet_url,
      gid: source.gid,
      header_row: source.header_row ?? 1,
      mapping: mappingFromSource(source.column_map),
      default_country: source.default_country || 'IN',
      tag_name: source.tag?.name ?? '',
      save_extra_fields: source.save_extra_fields !== false,
      sync_interval_minutes: source.sync_interval_minutes ?? 15,
      is_active: source.is_active !== false,
      lead_since: source.lead_since ? source.lead_since.slice(0, 10) : '',
    };
    setPreview(null);
    setPreviewError(null);
    setDraft(next);
    void loadPreview(
      { sheet_url: next.sheet_url, gid: next.gid, header_row: next.header_row },
      false
    );
  };

  const closeDialog = () => {
    if (saving) return;
    setDraft(null);
    setPreview(null);
    setPreviewError(null);
  };

  const save = useCallback(async () => {
    if (!draft) return;
    if (!draft.sheet_url.trim()) {
      toast.error(t('urlRequired'));
      return;
    }
    if (draft.mapping.phone === NONE) {
      toast.error(t('phoneRequired'));
      return;
    }
    if (draft.lead_since && draft.mapping.date === NONE) {
      toast.error(t('dateRequired'));
      return;
    }

    const payload: Record<string, unknown> = {
      name: draft.name.trim() || undefined,
      sheet_url: draft.sheet_url.trim(),
      gid: draft.gid.trim() || undefined,
      header_row: draft.header_row,
      default_country: draft.default_country.trim().toUpperCase(),
      tag_name: draft.tag_name.trim(),
      save_extra_fields: draft.save_extra_fields,
      sync_interval_minutes: draft.sync_interval_minutes,
      is_active: draft.is_active,
      lead_since: draft.lead_since || null,
    };
    // Only re-send the mapping when the dialog actually read the sheet —
    // otherwise editing "paused" would fail on an unreachable sheet.
    if (preview) payload.column_map = mappingPatch(draft.mapping);

    setSaving(true);
    try {
      const res = await fetch(
        draft.id ? `/api/sheets/sources/${draft.id}` : '/api/sheets/sources',
        {
          method: draft.id ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t('saveFailed'));
        return;
      }
      toast.success(draft.id ? t('updated') : t('created'));
      setDraft(null);
      setPreview(null);
      setPreviewError(null);
      await load();
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [draft, preview, load, t]);

  const syncNow = useCallback(
    async (source: SheetLeadSource) => {
      setSyncingId(source.id);
      try {
        const res = await fetch('/api/sheets/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source_id: source.id }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(data.error ?? t('syncFailed'));
          return;
        }
        const summary = data.results?.[0]?.summary as
          | {
              status?: string;
              inserted?: number;
              updated?: number;
              enrolled?: number;
              error?: string;
            }
          | undefined;
        if (summary?.status === 'failed') {
          toast.error(summary.error ?? t('syncFailed'));
        } else {
          toast.success(
            t('syncDone', {
              inserted: summary?.inserted ?? 0,
              updated: summary?.updated ?? 0,
              enrolled: summary?.enrolled ?? 0,
            })
          );
        }
        await load();
      } catch {
        toast.error(t('syncFailed'));
      } finally {
        setSyncingId(null);
      }
    },
    [load, t]
  );

  const toggleActive = useCallback(
    async (source: SheetLeadSource, isActive: boolean) => {
      setSources((current) =>
        current.map((s) =>
          s.id === source.id ? { ...s, is_active: isActive } : s
        )
      );
      const res = await fetch(`/api/sheets/sources/${source.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: isActive }),
      });
      if (!res.ok) {
        setSources((current) =>
          current.map((s) =>
            s.id === source.id ? { ...s, is_active: !isActive } : s
          )
        );
        const data = await res.json().catch(() => ({}));
        toast.error(data.error ?? t('saveFailed'));
      }
    },
    [t]
  );

  const remove = useCallback(
    async (source: SheetLeadSource) => {
      if (!window.confirm(t('deleteConfirm', { name: source.name }))) return;
      setRemovingId(source.id);
      try {
        const res = await fetch(`/api/sheets/sources/${source.id}`, {
          method: 'DELETE',
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          toast.error(data.error ?? t('deleteFailed'));
          return;
        }
        toast.success(t('deleted'));
        await load();
      } catch {
        toast.error(t('deleteFailed'));
      } finally {
        setRemovingId(null);
      }
    },
    [load, t]
  );

  const bodyLabel = (key: SheetColumnKey) => t(`columns.${key}`);

  return (
    <section className="animate-in fade-in-50 max-w-3xl space-y-4 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={
          canEdit ? (
            <Button onClick={openCreate}>
              <Plus className="mr-1 h-4 w-4" />
              {t('add')}
            </Button>
          ) : undefined
        }
      />

      {!canEdit ? (
        <p className="border-border bg-muted/40 text-muted-foreground rounded-lg border p-3 text-sm">
          {t('readOnly')}
        </p>
      ) : null}

      {loading ? (
        <div className="flex justify-center py-10">
          <Loader2 className="text-muted-foreground h-5 w-5 animate-spin" />
        </div>
      ) : sources.length === 0 ? (
        <div className="border-border rounded-lg border border-dashed px-6 py-10 text-center">
          <FileSpreadsheet className="text-muted-foreground mx-auto mb-3 h-6 w-6" />
          <p className="text-muted-foreground text-sm">{t('empty')}</p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {sources.map((source) => {
            const run = source.last_run;
            const busy = syncingId === source.id;
            const removing = removingId === source.id;
            return (
              <li
                key={source.id}
                className={cn(
                  'border-border bg-card rounded-lg border p-4',
                  source.is_active === false && 'opacity-70'
                )}
              >
                <div className="flex items-start gap-3">
                  <span className="bg-primary/10 text-primary mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                    <FileSpreadsheet className="h-4 w-4" />
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-foreground truncate text-sm font-medium">
                        {source.name}
                      </p>
                      {source.tag ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: `${source.tag.color}1f`,
                            color: source.tag.color,
                          }}
                        >
                          {source.tag.name}
                        </span>
                      ) : null}
                      {source.last_status ? (
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 text-[11px] font-medium capitalize',
                            statusTone(source.last_status)
                          )}
                        >
                          {source.last_status}
                        </span>
                      ) : null}
                      {source.is_active === false ? (
                        <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-[11px] font-medium">
                          {t('paused')}
                        </span>
                      ) : null}
                    </div>

                    <p className="text-muted-foreground mt-1 truncate text-xs">
                      {source.last_synced_at
                        ? t('lastSync', {
                            when: relativeTime(source.last_synced_at),
                          })
                        : t('neverSynced')}
                      {' · '}
                      {t('intervalValue', {
                        interval: intervalLabel(source.sync_interval_minutes),
                      })}
                      {' · '}
                      {source.default_country}
                    </p>

                    {run && run.status !== 'running' ? (
                      <p className="text-muted-foreground mt-1 text-xs">
                        {t('runCounts', {
                          inserted: run.inserted,
                          updated: run.updated,
                          enrolled: run.enrolled,
                          invalid: run.invalid,
                          filtered: run.filtered ?? 0,
                        })}
                      </p>
                    ) : null}

                    {source.last_error ? (
                      <p className="mt-1 flex items-start gap-1.5 text-xs text-red-400">
                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                        <span className="min-w-0 break-words">
                          {source.last_error}
                        </span>
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <Switch
                      checked={source.is_active !== false}
                      onCheckedChange={(checked) =>
                        void toggleActive(source, checked)
                      }
                      disabled={!canEdit}
                      aria-label={t('activeToggle')}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void syncNow(source)}
                      disabled={busy}
                    >
                      {busy ? (
                        <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="mr-1 h-3.5 w-3.5" />
                      )}
                      {busy ? t('syncing') : t('syncNow')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => openEdit(source)}
                      disabled={!canEdit}
                      aria-label={t('edit')}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => void remove(source)}
                      disabled={!canEdit || removing}
                      aria-label={t('remove')}
                      className="text-red-400 hover:bg-red-500/10 hover:text-red-300"
                    >
                      {removing ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </Button>
                  </div>
                </div>

                <a
                  href={source.sheet_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-foreground mt-2 inline-flex items-center gap-1 text-xs"
                >
                  <ExternalLink className="h-3 w-3" />
                  {t('openSheet')}
                </a>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={!!draft} onOpenChange={(open) => !open && closeDialog()}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              {draft?.id ? t('dialog.editTitle') : t('dialog.createTitle')}
            </DialogTitle>
            <DialogDescription>{t('dialog.description')}</DialogDescription>
          </DialogHeader>

          {draft ? (
            <div className="max-h-[70vh] space-y-4 overflow-y-auto pr-1">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="lead-source-name">{t('dialog.name')}</Label>
                  <Input
                    id="lead-source-name"
                    value={draft.name}
                    onChange={(e) =>
                      setDraft({ ...draft, name: e.target.value })
                    }
                    placeholder={t('dialog.namePlaceholder')}
                    className="bg-muted mt-1"
                  />
                </div>
                <div>
                  <Label htmlFor="lead-source-tag">{t('dialog.tagName')}</Label>
                  <Input
                    id="lead-source-tag"
                    value={draft.tag_name}
                    onChange={(e) =>
                      setDraft({ ...draft, tag_name: e.target.value })
                    }
                    placeholder="nurture"
                    className="bg-muted mt-1"
                  />
                  <p className="text-muted-foreground mt-1 text-xs">
                    {t('dialog.tagNameHint')}
                  </p>
                </div>
              </div>

              <div>
                <Label htmlFor="lead-source-url">{t('dialog.sheetUrl')}</Label>
                <div className="mt-1 flex flex-col gap-2 sm:flex-row">
                  <Input
                    id="lead-source-url"
                    value={draft.sheet_url}
                    onChange={(e) =>
                      setDraft({ ...draft, sheet_url: e.target.value })
                    }
                    placeholder="https://docs.google.com/spreadsheets/d/…"
                    className="bg-muted"
                  />
                  <Button
                    variant="outline"
                    onClick={() =>
                      void loadPreview(
                        {
                          sheet_url: draft.sheet_url,
                          gid: draft.gid,
                          header_row: draft.header_row,
                        },
                        true
                      )
                    }
                    disabled={previewLoading || !draft.sheet_url.trim()}
                  >
                    {previewLoading ? (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="mr-1 h-4 w-4" />
                    )}
                    {t('dialog.loadColumns')}
                  </Button>
                </div>
                <p className="text-muted-foreground mt-1 text-xs">
                  {t('dialog.sheetUrlHint')}
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <Label htmlFor="lead-source-gid">{t('dialog.gid')}</Label>
                  <Input
                    id="lead-source-gid"
                    value={draft.gid}
                    onChange={(e) =>
                      setDraft({ ...draft, gid: e.target.value })
                    }
                    placeholder="0"
                    inputMode="numeric"
                    className="bg-muted mt-1"
                  />
                </div>
                <div>
                  <Label htmlFor="lead-source-header-row">
                    {t('dialog.headerRow')}
                  </Label>
                  <Input
                    id="lead-source-header-row"
                    type="number"
                    min={1}
                    value={draft.header_row}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        header_row: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
                    className="bg-muted mt-1"
                  />
                </div>
                <div>
                  <Label htmlFor="lead-source-country">
                    {t('dialog.defaultCountry')}
                  </Label>
                  <Input
                    id="lead-source-country"
                    value={draft.default_country}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        default_country: e.target.value
                          .replace(/[^a-zA-Z]/g, '')
                          .toUpperCase()
                          .slice(0, 2),
                      })
                    }
                    placeholder="IN"
                    className="bg-muted mt-1 uppercase"
                  />
                </div>
              </div>

              <p className="text-muted-foreground text-xs">
                {t('dialog.headerRowHint')}
              </p>

              {previewError ? (
                <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{previewError}</span>
                </p>
              ) : null}

              <div>
                <div className="flex items-center justify-between">
                  <Label>{t('dialog.mapping')}</Label>
                  {preview ? (
                    <span className="text-muted-foreground text-xs">
                      {preview.tabTitle ? `${preview.tabTitle} · ` : ''}
                      {t('dialog.dataRows', { count: preview.totalRows })}
                      {' · '}
                      {preview.mode === 'service_account'
                        ? t('dialog.modeServiceAccount')
                        : t('dialog.modePublicCsv')}
                    </span>
                  ) : null}
                </div>
                <p className="text-muted-foreground mt-1 text-xs">
                  {t('dialog.mappingHint')}
                </p>

                <div className="mt-2 space-y-2">
                  {COLUMN_KEYS.map((key) => (
                    <div
                      key={key}
                      className="grid items-center gap-2 sm:grid-cols-[140px_minmax(0,1fr)]"
                    >
                      <span className="text-muted-foreground text-xs font-medium">
                        {bodyLabel(key)}
                        {key === 'phone' ? (
                          <span className="ml-1 text-red-400">*</span>
                        ) : null}
                      </span>
                      <Select
                        value={draft.mapping[key]}
                        onValueChange={(value) =>
                          setDraft({
                            ...draft,
                            mapping: {
                              ...draft.mapping,
                              [key]: (value as string) ?? NONE,
                            },
                          })
                        }
                      >
                        <SelectTrigger className="border-border bg-muted text-foreground w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="border-border bg-popover">
                          <SelectItem value={NONE}>
                            {t('dialog.ignore')}
                          </SelectItem>
                          {headerOptions.map((header) => (
                            <SelectItem key={header} value={header}>
                              {header}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border-border rounded-lg border p-3">
                <Label htmlFor="lead-source-since">
                  {t('dialog.leadSince')}
                </Label>
                <div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    id="lead-source-since"
                    type="date"
                    value={draft.lead_since}
                    onChange={(e) =>
                      setDraft({ ...draft, lead_since: e.target.value })
                    }
                    className="bg-muted sm:w-56"
                  />
                  {draft.lead_since ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setDraft({ ...draft, lead_since: '' })}
                    >
                      {t('dialog.leadSinceClear')}
                    </Button>
                  ) : null}
                </div>
                <p className="text-muted-foreground mt-1 text-xs">
                  {t('dialog.leadSinceHint')}
                </p>
              </div>

              {preview && preview.rows.length > 0 ? (
                <div className="border-border overflow-x-auto rounded-lg border">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="bg-muted/60 text-left">
                        {preview.headers.map((header, idx) => (
                          <th
                            key={`${header}-${idx}`}
                            className="text-muted-foreground max-w-[220px] truncate px-2 py-1.5 font-medium"
                          >
                            {header}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {preview.rows
                        .slice(0, PREVIEW_ROWS)
                        .map((row, rowIdx) => (
                          <tr key={rowIdx} className="border-border border-t">
                            {preview.headers.map((_, cellIdx) => (
                              <td
                                key={cellIdx}
                                className="text-foreground max-w-[220px] truncate px-2 py-1.5"
                              >
                                {row[cellIdx] ?? ''}
                              </td>
                            ))}
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              ) : null}

              <div className="border-border grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="lead-source-interval">
                    {t('dialog.interval')}
                  </Label>
                  <Select
                    value={String(draft.sync_interval_minutes)}
                    onValueChange={(value) =>
                      setDraft({
                        ...draft,
                        sync_interval_minutes: Number(value) || 15,
                      })
                    }
                  >
                    <SelectTrigger
                      id="lead-source-interval"
                      className="border-border bg-muted text-foreground mt-1 w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="border-border bg-popover">
                      {INTERVAL_OPTIONS.map((minutes) => (
                        <SelectItem key={minutes} value={String(minutes)}>
                          {t('dialog.every', {
                            interval: intervalLabel(minutes),
                          })}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2 text-sm">
                  <label className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">
                      {t('dialog.saveExtraFields')}
                    </span>
                    <Switch
                      checked={draft.save_extra_fields}
                      onCheckedChange={(checked) =>
                        setDraft({ ...draft, save_extra_fields: checked })
                      }
                    />
                  </label>
                  <label className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">
                      {t('dialog.active')}
                    </span>
                    <Switch
                      checked={draft.is_active}
                      onCheckedChange={(checked) =>
                        setDraft({ ...draft, is_active: checked })
                      }
                    />
                  </label>
                </div>
              </div>

              <p className="border-border bg-muted/40 text-muted-foreground rounded-lg border p-3 text-xs">
                {t('dialog.nurtureHint')}
              </p>
            </div>
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={closeDialog} disabled={saving}>
              {t('dialog.cancel')}
            </Button>
            <Button onClick={() => void save()} disabled={saving}>
              {saving ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : null}
              {saving ? t('dialog.saving') : t('dialog.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
