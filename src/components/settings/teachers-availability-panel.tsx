'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Plus, Trash2, Loader2, Clock, Check, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

export interface TeamTeacher {
  id: string;
  name: string;
  program: string;
  is_active: boolean;
  weekly_days: string[];
  daily_slots: string[];
  day_slots?: Record<string, string[]>;
  notes: string | null;
}

const ALL_DAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

const PRESET_PROGRAMS = ['GOC', 'GTC', 'BOTH'] as const;
const DEFAULT_SLOTS = '10:00 AM, 4:00 PM, 6:00 PM';

function parseSlotsList(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildDaySlotsFromUniform(
  selectedDays: string[],
  slotsText: string,
): Record<string, string[]> {
  const slots = parseSlotsList(slotsText);
  const out: Record<string, string[]> = {};
  for (const d of ALL_DAYS) {
    if (selectedDays.includes(d) && slots.length > 0) {
      out[d] = slots;
    }
  }
  return out;
}

function buildDaySlotsFromMap(
  enabledDays: string[],
  perDayText: Record<string, string>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const d of ALL_DAYS) {
    if (!enabledDays.includes(d)) continue;
    const slots = parseSlotsList(perDayText[d] || '');
    if (slots.length > 0) out[d] = slots;
  }
  return out;
}

function initPerDayText(t?: TeamTeacher): Record<string, string> {
  const map: Record<string, string> = {};
  const fallback = (t?.daily_slots ?? []).join(', ') || DEFAULT_SLOTS;
  for (const d of ALL_DAYS) {
    const custom = t?.day_slots?.[d];
    map[d] = custom && custom.length > 0 ? custom.join(', ') : fallback;
  }
  return map;
}

function hasDistinctDaySlots(daySlots?: Record<string, string[]>): boolean {
  if (!daySlots) return false;
  const entries = Object.values(daySlots).filter((v) => v && v.length > 0);
  if (entries.length <= 1) return false;
  const first = entries[0].join('|');
  return entries.some((e) => e.join('|') !== first);
}

export function TeachersAvailabilityPanel() {
  const [teachers, setTeachers] = useState<TeamTeacher[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Add teacher form state
  const [name, setName] = useState('');
  const [programChoice, setProgramChoice] = useState<'GOC' | 'GTC' | 'BOTH' | 'OTHER'>('GOC');
  const [customProgram, setCustomProgram] = useState('');
  const [dayWiseMode, setDayWiseMode] = useState(false);
  const [slotsText, setSlotsText] = useState(DEFAULT_SLOTS);
  const [days, setDays] = useState<string[]>([
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
  ]);
  const [perDayText, setPerDayText] = useState<Record<string, string>>(() =>
    initPerDayText()
  );

  // Edit teacher state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingProgramChoice, setEditingProgramChoice] = useState<'GOC' | 'GTC' | 'BOTH' | 'OTHER'>('GOC');
  const [editingCustomProgram, setEditingCustomProgram] = useState('');
  const [editingDayWise, setEditingDayWise] = useState(false);
  const [editingSlotsVal, setEditingSlotsVal] = useState('');
  const [editingDays, setEditingDays] = useState<string[]>([]);
  const [editingPerDayText, setEditingPerDayText] = useState<Record<string, string>>({});

  async function loadTeachers() {
    setLoading(true);
    try {
      const res = await fetch('/api/team-teachers');
      const data = await res.json();
      if (res.ok) setTeachers(data.teachers ?? []);
    } catch {
      toast.error('Failed to load teachers');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadTeachers();
  }, []);

  function toggleDay(day: string) {
    setDays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]
    );
  }

  function toggleEditingDay(day: string) {
    setEditingDays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]
    );
  }

  function resolveProgram(
    choice: 'GOC' | 'GTC' | 'BOTH' | 'OTHER',
    customVal: string,
  ): string | null {
    if (choice !== 'OTHER') return choice;
    const trimmed = customVal.trim();
    return trimmed ? trimmed : null;
  }

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    const resolvedProgram = resolveProgram(programChoice, customProgram);
    if (!resolvedProgram) {
      toast.error('Please enter a product name for Other');
      return;
    }

    const day_slots = dayWiseMode
      ? buildDaySlotsFromMap(days, perDayText)
      : buildDaySlotsFromUniform(days, slotsText);

    if (Object.keys(day_slots).length === 0) {
      toast.error('Please select at least one day and time slot');
      return;
    }

    setSaving(true);
    try {
      const res = await fetch('/api/team-teachers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          program: resolvedProgram,
          day_slots,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to add teacher');
      setTeachers((prev) => [...prev, data.teacher]);
      setName('');
      setCustomProgram('');
      toast.success(`Added ${data.teacher.name}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to add teacher');
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleActive(t: TeamTeacher) {
    try {
      const res = await fetch('/api/team-teachers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: t.id, is_active: !t.is_active }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setTeachers((prev) =>
        prev.map((row) => (row.id === t.id ? data.teacher : row))
      );
    } catch {
      toast.error('Failed to update teacher status');
    }
  }

  function startEditing(t: TeamTeacher) {
    setEditingId(t.id);
    if ((PRESET_PROGRAMS as readonly string[]).includes(t.program)) {
      setEditingProgramChoice(t.program as 'GOC' | 'GTC' | 'BOTH');
      setEditingCustomProgram('');
    } else {
      setEditingProgramChoice('OTHER');
      setEditingCustomProgram(t.program || '');
    }
    const dayKeys = t.day_slots ? Object.keys(t.day_slots) : [];
    const activeDays = dayKeys.length > 0 ? dayKeys : (t.weekly_days ?? []);
    setEditingDays(activeDays);
    setEditingSlotsVal((t.daily_slots ?? []).join(', '));
    setEditingPerDayText(initPerDayText(t));
    setEditingDayWise(hasDistinctDaySlots(t.day_slots));
  }

  async function handleSaveEdit(t: TeamTeacher) {
    const resolvedProgram = resolveProgram(editingProgramChoice, editingCustomProgram);
    if (!resolvedProgram) {
      toast.error('Please enter a product name for Other');
      return;
    }

    const day_slots = editingDayWise
      ? buildDaySlotsFromMap(editingDays, editingPerDayText)
      : buildDaySlotsFromUniform(editingDays, editingSlotsVal);

    if (Object.keys(day_slots).length === 0) {
      toast.error('Please select at least one day and time slot');
      return;
    }

    try {
      const res = await fetch('/api/team-teachers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: t.id,
          program: resolvedProgram,
          day_slots,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setTeachers((prev) =>
        prev.map((row) => (row.id === t.id ? data.teacher : row))
      );
      setEditingId(null);
      toast.success(`Updated ${t.name}`);
    } catch {
      toast.error('Failed to update teacher');
    }
  }

  async function handleDelete(t: TeamTeacher) {
    try {
      const res = await fetch(`/api/team-teachers?id=${encodeURIComponent(t.id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Delete failed');
      setTeachers((prev) => prev.filter((row) => row.id !== t.id));
      toast.success(`Removed ${t.name}`);
    } catch {
      toast.error('Failed to remove teacher');
    }
  }

  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Clock className="h-4 w-4 text-primary" />
          Teachers &amp; Demo Availability (No CRM Login Required)
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Assign each staff member to GOC, GTC, Both, or a custom product and set
          same or day-wise timings. If no matching slot fits, the AI asks your
          team on Telegram.
        </p>
      </CardHeader>
      <CardContent className="space-y-5">
        <form onSubmit={handleAdd} className="space-y-3 rounded-lg border border-border p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label className="text-xs">Teacher / Staff Name</Label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Pinal Ma'am"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Assigned Product</Label>
              <select
                value={programChoice}
                onChange={(e) =>
                  setProgramChoice(e.target.value as 'GOC' | 'GTC' | 'BOTH' | 'OTHER')
                }
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
              >
                <option value="GOC">GOC (Kids Demo)</option>
                <option value="GTC">GTC (Teacher Training / Call)</option>
                <option value="BOTH">Both (GOC &amp; GTC)</option>
                <option value="OTHER">Other (Write manually...)</option>
              </select>
              {programChoice === 'OTHER' && (
                <Input
                  value={customProgram}
                  onChange={(e) => setCustomProgram(e.target.value)}
                  placeholder="Write product/course name"
                  className="mt-1.5 h-8 text-xs"
                />
              )}
            </div>
          </div>

          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
              <input
                type="checkbox"
                checked={dayWiseMode}
                onChange={(e) => setDayWiseMode(e.target.checked)}
                className="rounded border-border"
              />
              Set different timings for each day
            </label>
          </div>

          {dayWiseMode ? (
            <div className="space-y-1.5 rounded-md border border-border/60 p-2">
              {ALL_DAYS.map((d) => {
                const active = days.includes(d);
                return (
                  <div key={d} className="flex items-center gap-2">
                    <label className="flex w-24 items-center gap-1.5 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={active}
                        onChange={() => toggleDay(d)}
                      />
                      <span className={active ? 'text-foreground' : 'text-muted-foreground'}>
                        {d.slice(0, 3)}
                      </span>
                    </label>
                    <Input
                      value={perDayText[d] || ''}
                      disabled={!active}
                      onChange={(e) =>
                        setPerDayText((prev) => ({ ...prev, [d]: e.target.value }))
                      }
                      placeholder="10:00 AM, 4:00 PM"
                      className="h-7 text-xs"
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="space-y-1">
                <Label className="text-xs">Demo Slots (comma separated)</Label>
                <Input
                  value={slotsText}
                  onChange={(e) => setSlotsText(e.target.value)}
                  placeholder="10:00 AM, 4:00 PM, 6:00 PM"
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {ALL_DAYS.map((d) => {
                  const active = days.includes(d);
                  return (
                    <button
                      key={d}
                      type="button"
                      onClick={() => toggleDay(d)}
                      className={`rounded px-2 py-1 text-xs border transition-colors ${
                        active
                          ? 'border-primary bg-primary/15 text-primary'
                          : 'border-border text-muted-foreground'
                      }`}
                    >
                      {d.slice(0, 3)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={saving || !name.trim()}>
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Plus className="h-3.5 w-3.5" />
              )}
              Add Teacher
            </Button>
          </div>
        </form>

        {loading ? (
          <div className="flex justify-center py-4">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : teachers.length === 0 ? (
          <p className="text-sm text-muted-foreground">No teachers added yet.</p>
        ) : (
          <div className="space-y-2">
            {teachers.map((t) => {
              const showDayWise = hasDistinctDaySlots(t.day_slots);
              return (
                <div
                  key={t.id}
                  className="flex flex-col gap-2 rounded-lg border border-border p-3 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-sm text-foreground">
                        {t.name}
                      </span>
                      <Badge variant="outline" className="text-[10px]">
                        {t.program}
                      </Badge>
                      <button
                        type="button"
                        onClick={() => handleToggleActive(t)}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          t.is_active
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        {t.is_active ? 'Active' : 'Paused'}
                      </button>
                    </div>

                    {editingId === t.id ? (
                      <div className="space-y-2 pt-1">
                        <div className="grid gap-2 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label className="text-[11px]">Product</Label>
                            <select
                              value={editingProgramChoice}
                              onChange={(e) =>
                                setEditingProgramChoice(
                                  e.target.value as 'GOC' | 'GTC' | 'BOTH' | 'OTHER'
                                )
                              }
                              className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                            >
                              <option value="GOC">GOC (Kids Demo)</option>
                              <option value="GTC">GTC (Teacher Training / Call)</option>
                              <option value="BOTH">Both (GOC &amp; GTC)</option>
                              <option value="OTHER">Other (Write manually...)</option>
                            </select>
                            {editingProgramChoice === 'OTHER' && (
                              <Input
                                value={editingCustomProgram}
                                onChange={(e) => setEditingCustomProgram(e.target.value)}
                                placeholder="Write product/course name"
                                className="h-8 text-xs"
                              />
                            )}
                          </div>
                          {!editingDayWise && (
                            <div className="space-y-1">
                              <Label className="text-[11px]">Slots (comma separated)</Label>
                              <Input
                                value={editingSlotsVal}
                                onChange={(e) => setEditingSlotsVal(e.target.value)}
                                className="h-8 text-xs"
                              />
                            </div>
                          )}
                        </div>

                        <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={editingDayWise}
                            onChange={(e) => setEditingDayWise(e.target.checked)}
                          />
                          Different timings per day
                        </label>

                        {editingDayWise ? (
                          <div className="space-y-1 rounded-md border border-border/60 p-2">
                            {ALL_DAYS.map((d) => {
                              const active = editingDays.includes(d);
                              return (
                                <div key={d} className="flex items-center gap-2">
                                  <label className="flex w-20 items-center gap-1.5 text-[11px] cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={active}
                                      onChange={() => toggleEditingDay(d)}
                                    />
                                    <span>{d.slice(0, 3)}</span>
                                  </label>
                                  <Input
                                    value={editingPerDayText[d] || ''}
                                    disabled={!active}
                                    onChange={(e) =>
                                      setEditingPerDayText((prev) => ({
                                        ...prev,
                                        [d]: e.target.value,
                                      }))
                                    }
                                    placeholder="10:00 AM, 4:00 PM"
                                    className="h-7 text-xs"
                                  />
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {ALL_DAYS.map((d) => {
                              const active = editingDays.includes(d);
                              return (
                                <button
                                  key={d}
                                  type="button"
                                  onClick={() => toggleEditingDay(d)}
                                  className={`rounded px-1.5 py-0.5 text-[11px] border ${
                                    active
                                      ? 'border-primary bg-primary/15 text-primary'
                                      : 'border-border text-muted-foreground'
                                  }`}
                                >
                                  {d.slice(0, 3)}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        <div className="flex justify-end gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-7 text-xs"
                            onClick={() => setEditingId(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => handleSaveEdit(t)}
                          >
                            <Check className="h-3.5 w-3.5 mr-1" />
                            Save
                          </Button>
                        </div>
                      </div>
                    ) : showDayWise && t.day_slots ? (
                      <div className="space-y-0.5 text-xs">
                        {Object.entries(t.day_slots).map(([day, slots]) => (
                          <div key={day} className="text-muted-foreground">
                            <span className="font-medium text-foreground/90">
                              {day.slice(0, 3)}:
                            </span>{' '}
                            {(slots || []).join(', ')}
                          </div>
                        ))}
                        <button
                          type="button"
                          onClick={() => startEditing(t)}
                          className="text-left text-xs text-primary hover:underline inline-flex items-center gap-1 pt-0.5"
                        >
                          Edit day-wise timings
                          <Pencil className="h-3 w-3 opacity-70" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <p className="text-xs text-muted-foreground">
                          Days: {(t.weekly_days ?? []).map((d) => d.slice(0, 3)).join(', ')}
                        </p>
                        <button
                          type="button"
                          onClick={() => startEditing(t)}
                          className="text-left text-xs text-primary hover:underline inline-flex items-center gap-1"
                        >
                          Slots: {(t.daily_slots ?? []).join(', ') || 'Click to set slots'}
                          <Pencil className="h-3 w-3 opacity-70" />
                        </button>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    {editingId !== t.id && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => startEditing(t)}
                        className="h-8 w-8 text-muted-foreground hover:text-foreground"
                        aria-label={`Edit ${t.name}`}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => handleDelete(t)}
                      className="h-8 w-8 text-muted-foreground hover:text-red-400"
                      aria-label={`Delete ${t.name}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
