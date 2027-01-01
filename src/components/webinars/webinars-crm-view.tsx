"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Calendar,
  Download,
  IndianRupee,
  MessageSquare,
  PackageCheck,
  RefreshCw,
  Search,
  StickyNote,
  Users,
  Video,
} from "lucide-react";
import { toast } from "sonner";
import { ContactNotesPaymentDialog } from "@/components/contacts/contact-notes-payment-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

interface Webinar {
  id: string;
  event_id: string;
  title: string;
  event_date: string;
  duration_minutes: number;
  zoom_meeting_id: string | null;
  registrations_count: number;
  attendance_count: number;
  avg_minutes: number;
}

interface WebinarAttendee {
  id: string;
  webinar_id: string;
  contact_id: string | null;
  conversation_id: string | null;
  email: string;
  name: string;
  phone: string;
  registered_at: string | null;
  first_registered_at: string | null;
  lead_age_days: number | null;
  total_events_reg: number;
  past_events_attended: number;
  total_times_joined: number;
  past_total_minutes: number;
  watch_minutes: number;
  watch_pct: number;
  segment: string;
  lead_score: number;
  lifecycle_stage: string;
  enrolled: boolean;
  source: string;
  remark: string;
  followup_status: string;
  team_notes: string;
  tags?: string[];
  webinars?: { event_id: string; event_date: string; title: string } | null;
}

type SheetTab = "master" | "webinar";
type SegmentFilter = "all" | "hot" | "engaged" | "dropped" | "noshow" | "enrolled";

const FOLLOWUP_OPTIONS = [
  "Pending",
  "No Answer",
  "Interested",
  "Callback",
  "Counselling Booked",
  "Enrolled",
];

function classifyRow(row: WebinarAttendee): "hot" | "engaged" | "dropped" | "noshow" {
  if (row.enrolled || row.watch_pct >= 75 || row.segment === "high" || row.lead_score >= 75) {
    return "hot";
  }
  if (row.watch_pct >= 50 || row.segment === "qualified" || (row.lead_score >= 45 && row.watch_minutes > 0)) {
    return "engaged";
  }
  if (row.watch_minutes > 0) {
    return "dropped";
  }
  return "noshow";
}

function rowBgClass(row: WebinarAttendee): string {
  const bucket = classifyRow(row);
  if (bucket === "hot") return "bg-emerald-500/10 hover:bg-emerald-500/15";
  if (bucket === "engaged") return "bg-amber-500/10 hover:bg-amber-500/15";
  return "bg-rose-500/5 hover:bg-rose-500/10";
}

function segmentBadge(row: WebinarAttendee) {
  if (row.enrolled) {
    return <Badge className="bg-emerald-600/20 text-emerald-300 border-emerald-500/40">Enrolled</Badge>;
  }
  const bucket = classifyRow(row);
  if (bucket === "hot") {
    return <Badge className="bg-emerald-500/20 text-emerald-300 border-emerald-500/40">Hot ≥75%</Badge>;
  }
  if (bucket === "engaged") {
    return <Badge className="bg-amber-500/20 text-amber-300 border-amber-500/40">Engaged 50–74%</Badge>;
  }
  if (bucket === "dropped") {
    return <Badge className="bg-rose-500/20 text-rose-300 border-rose-500/40">Dropped Early</Badge>;
  }
  return <Badge variant="outline" className="text-muted-foreground">No-Show</Badge>;
}

export function WebinarsCrmView({ kind = "zoom" }: { kind?: "zoom" | "evergreen" }) {
  const isEvergreen = kind === "evergreen";
  const router = useRouter();
  const [sheetTab, setSheetTab] = useState<SheetTab>("master");
  const [webinars, setWebinars] = useState<Webinar[]>([]);
  const [selectedEventId, setSelectedEventId] = useState<string>("");
  const [attendees, setAttendees] = useState<WebinarAttendee[]>([]);
  const [loading, setLoading] = useState(true);
  const [segment, setSegment] = useState<SegmentFilter>("all");
  const [search, setSearch] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [openingChatId, setOpeningChatId] = useState<string | null>(null);
  const [notesPayModal, setNotesPayModal] = useState<{
    contactId: string | null;
    name: string;
    tab: "notes" | "payment";
  } | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

  const loadData = useCallback(async (tab: SheetTab, eventId?: string) => {
    setLoading(true);
    try {
      const qs =
        tab === "master"
          ? `?view=master&kind=${kind}`
          : eventId
            ? `?view=latest&kind=${kind}&event_id=${encodeURIComponent(eventId)}`
            : `?view=latest&kind=${kind}`;
      const res = await fetch(`/api/webinars${qs}`, { cache: "no-store" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      setWebinars(data.webinars ?? []);
      if (!eventId && data.selectedWebinar?.event_id) {
        setSelectedEventId(data.selectedWebinar.event_id);
      }
      const list: WebinarAttendee[] = data.attendees ?? [];
      setAttendees(list);
      const drafts: Record<string, string> = {};
      for (const r of list) drafts[r.id] = r.team_notes ?? "";
      setNoteDrafts(drafts);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load webinar data");
    } finally {
      setLoading(false);
    }
  }, [kind]);

  useEffect(() => {
    void loadData(sheetTab, sheetTab === "webinar" ? selectedEventId : undefined);
  }, [sheetTab, selectedEventId, loadData]);

  const updateRow = async (
    id: string,
    patch: {
      followup_status?: string;
      team_notes?: string;
      enrolled?: boolean;
      material_released?: boolean;
    }
  ) => {
    setSavingId(id);
    try {
      const res = await fetch("/api/webinars", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, ...patch }),
      });
      if (!res.ok) throw new Error(`Failed to save (${res.status})`);
      const { attendee } = await res.json();
      setAttendees((prev) =>
        prev.map((r) => {
          if (r.id !== id) return r;
          let nextTags = r.tags ?? [];
          if (typeof patch.material_released === "boolean") {
            const without = nextTags.filter((t) => t.toUpperCase() !== "MATERIAL_RELEASED");
            nextTags = patch.material_released ? [...without, "MATERIAL_RELEASED"] : without;
          }
          return { ...r, ...attendee, tags: nextTags };
        })
      );
      toast.success("Saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSavingId(null);
    }
  };

  const openInboxChat = async (row: WebinarAttendee) => {
    if (row.conversation_id) {
      router.push(`/inbox?c=${row.conversation_id}`);
      return;
    }
    setOpeningChatId(row.id);
    try {
      const res = await fetch("/api/webinars", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attendee_id: row.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.conversation_id) {
        throw new Error(data.error || "Could not open WhatsApp chat");
      }
      router.push(`/inbox?c=${data.conversation_id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not open WhatsApp chat");
    } finally {
      setOpeningChatId(null);
    }
  };

  const counts = useMemo(() => {
    let hot = 0;
    let engaged = 0;
    let dropped = 0;
    let noshow = 0;
    let enrolled = 0;
    let materialsReleased = 0;
    let attended = 0;
    let sumMins = 0;
    for (const r of attendees) {
      if (r.enrolled) enrolled++;
      if ((r.tags ?? []).some((t) => t.toUpperCase() === "MATERIAL_RELEASED")) {
        materialsReleased++;
      }
      if (r.watch_minutes >= 10) {
        attended++;
        sumMins += Number(r.watch_minutes);
      }
      const b = classifyRow(r);
      if (b === "hot") hot++;
      else if (b === "engaged") engaged++;
      else if (b === "dropped") dropped++;
      else noshow++;
    }
    return {
      total: attendees.length,
      attended,
      rate: attendees.length ? ((attended / attendees.length) * 100).toFixed(1) : "0.0",
      avgMins: attended ? (sumMins / attended).toFixed(1) : "0.0",
      hot,
      engaged,
      dropped,
      noshow,
      enrolled,
      materialsReleased,
    };
  }, [attendees]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return attendees.filter((r) => {
      if (segment === "enrolled" && !r.enrolled) return false;
      if (segment === "hot" && classifyRow(r) !== "hot") return false;
      if (segment === "engaged" && classifyRow(r) !== "engaged") return false;
      if (segment === "dropped" && classifyRow(r) !== "dropped") return false;
      if (segment === "noshow" && classifyRow(r) !== "noshow") return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.email.toLowerCase().includes(q) ||
        r.phone.toLowerCase().includes(q) ||
        (r.remark ?? "").toLowerCase().includes(q) ||
        (r.team_notes ?? "").toLowerCase().includes(q)
      );
    });
  }, [attendees, segment, search]);

  const exportCsv = () => {
    const headers = [
      "Name",
      "Email",
      "Phone",
      "Watch Minutes",
      "Watch %",
      "Segment",
      "Lead Age (Days)",
      "Total Regs",
      "Past Attended",
      "Lead Score",
      "Stage",
      "Enrolled",
      "Remark",
      "Follow-Up Status",
      "Team Notes",
    ];
    const lines = [headers.join(",")];
    for (const r of filtered) {
      const cols = [
        r.name,
        r.email,
        r.phone,
        r.watch_minutes,
        `${r.watch_pct}%`,
        r.segment,
        r.lead_age_days ?? "",
        r.total_events_reg,
        r.past_events_attended,
        r.lead_score,
        r.lifecycle_stage,
        r.enrolled ? "Yes" : "No",
        r.remark,
        r.followup_status,
        r.team_notes,
      ].map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`);
      lines.push(cols.join(","));
    }
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = sheetTab === "master" ? "webinar_master_sheet.csv" : `webinar_${selectedEventId || "latest"}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col gap-5 p-4 md:p-6">
      {/* Header + Sheet Switcher + Webinar Dropdown */}
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <Video className="h-6 w-6 text-primary" />
            {isEvergreen ? "Evergreen Webinar CRM" : "Webinar Follow-Up CRM"}
          </h1>
          <p className="text-sm text-muted-foreground">
            {isEvergreen
              ? "Auto-sorted by watch duration & lead score, synced live from WebinarPress (webinar.genipluskids.com)."
              : "Auto-sorted by watch duration & lead score, synced from Zoom, Systeme.io & Hermes."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* 1st Sheet vs 2nd Sheet (Latest Webinar) */}
          <div className="inline-flex rounded-lg border border-border bg-muted/40 p-1">
            <button
              type="button"
              onClick={() => setSheetTab("master")}
              className={cn(
                "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                sheetTab === "master"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              1. All Leads (Master)
            </button>
            <button
              type="button"
              onClick={() => setSheetTab("webinar")}
              className={cn(
                "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                sheetTab === "webinar"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              2. Latest Webinar
            </button>
          </div>

          {sheetTab === "webinar" && webinars.length > 0 && (
            <div className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5">
              <Calendar className="h-4 w-4 text-muted-foreground" />
              <select
                aria-label="Select webinar date"
                value={selectedEventId}
                onChange={(e) => setSelectedEventId(e.target.value)}
                className="bg-transparent text-sm font-medium outline-none"
              >
                {webinars.map((w, idx) => (
                  <option key={w.id} value={w.event_id} className="bg-background text-foreground">
                    {w.event_date} {idx === 0 ? "(Latest)" : ""} · {w.event_id}
                  </option>
                ))}
              </select>
            </div>
          )}

          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadData(sheetTab, sheetTab === "webinar" ? selectedEventId : undefined)}
            disabled={loading}
          >
            <RefreshCw className={cn("mr-1.5 h-4 w-4", loading && "animate-spin")} />
            Refresh
          </Button>

          <Button variant="outline" size="sm" onClick={exportCsv} disabled={filtered.length === 0}>
            <Download className="mr-1.5 h-4 w-4" />
            Export CSV
          </Button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground">Total Leads</div>
          <div className="mt-1 text-2xl font-semibold">{counts.total}</div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground">Attended (≥10m)</div>
          <div className="mt-1 text-2xl font-semibold">
            {counts.attended} <span className="text-sm font-normal text-muted-foreground">({counts.rate}%)</span>
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground">Avg Watch Time</div>
          <div className="mt-1 text-2xl font-semibold">{counts.avgMins} min</div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground">Hot / Enrolled / Materials</div>
          <div className="mt-1 text-2xl font-semibold text-emerald-400">
            {counts.hot}{" "}
            <span className="text-sm font-normal text-muted-foreground">
              / {counts.enrolled} enrolled · {counts.materialsReleased} materials
            </span>
          </div>
        </div>
      </div>

      {/* Filter Pills + Search */}
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ["all", `All (${counts.total})`],
              ["hot", `Hot ≥75% (${counts.hot})`],
              ["engaged", `Engaged 50–74% (${counts.engaged})`],
              ["dropped", `Dropped <50% (${counts.dropped})`],
              ["noshow", `No-Show (${counts.noshow})`],
              ["enrolled", `Enrolled (${counts.enrolled})`],
            ] as Array<[SegmentFilter, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setSegment(key)}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                segment === key
                  ? "border-primary bg-primary/15 text-primary"
                  : "border-border bg-card text-muted-foreground hover:text-foreground"
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative w-full md:w-72">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, email, phone, remark..."
            className="pl-8"
          />
        </div>
      </div>

      {/* Data Table */}
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        {loading ? (
          <div className="p-10 text-center text-sm text-muted-foreground">Loading webinar follow-up sheet...</div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-10 text-center text-sm text-muted-foreground">
            <Users className="h-8 w-8 opacity-50" />
            <p>
              {webinars.length === 0
                ? isEvergreen
                  ? "No evergreen sessions synced yet. Registrations and attendance from webinar.genipluskids.com will appear here automatically."
                  : "No webinars synced yet. Run `zoom_sync.py push-crm` from Hermes to populate this sheet."
                : "No leads match the current filter."}
            </p>
          </div>
        ) : (
          <table className="w-full min-w-[1050px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/50 text-xs uppercase text-muted-foreground">
                <th className="px-3 py-3">Lead</th>
                <th className="px-3 py-3">Watch Time</th>
                <th className="px-3 py-3">Segment</th>
                <th className="px-3 py-3">Age &amp; History</th>
                <th className="px-3 py-3">Remark (What to Say / Ask)</th>
                <th className="px-3 py-3">Follow-Up Status</th>
                <th className="px-3 py-3">Team Notes</th>
                <th className="px-3 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {filtered.map((row) => (
                <tr key={row.id} className={cn("transition-colors", rowBgClass(row))}>
                  <td className="px-3 py-2.5 align-top">
                    <div className="font-medium text-foreground">{row.name || row.email.split("@")[0]}</div>
                    <div className="text-xs text-muted-foreground">{row.email}</div>
                    {row.phone && <div className="text-xs text-muted-foreground">{row.phone}</div>}
                    {sheetTab === "master" && row.webinars?.event_date && (
                      <div className="mt-0.5 text-[11px] text-primary/80">Latest: {row.webinars.event_date}</div>
                    )}
                  </td>

                  <td className="px-3 py-2.5 align-top">
                    <div className="font-medium">{Number(row.watch_minutes).toFixed(0)} min</div>
                    <div className="text-xs text-muted-foreground">{Number(row.watch_pct).toFixed(1)}%</div>
                    <div className="mt-1 h-1.5 w-20 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full bg-primary"
                        style={{ width: `${Math.min(100, Math.max(0, Number(row.watch_pct)))}%` }}
                      />
                    </div>
                  </td>

                  <td className="px-3 py-2.5 align-top">
                    <div className="flex flex-col gap-1">
                      {segmentBadge(row)}
                      <span className="text-[11px] text-muted-foreground">Score: {row.lead_score}</span>
                    </div>
                  </td>

                  <td className="px-3 py-2.5 align-top text-xs text-muted-foreground">
                    <div>Age: {row.lead_age_days ?? "—"}d</div>
                    <div>Regs: {row.total_events_reg} · Past: {row.past_events_attended}</div>
                    <div>Joins: {row.total_times_joined} · Past: {row.past_total_minutes}m</div>
                  </td>

                  <td className="min-w-[340px] max-w-md px-3 py-2.5 align-top">
                    {row.remark ? (
                      <div className="rounded-md border border-border/60 bg-background/70 px-2.5 py-2 text-[13px] leading-relaxed text-foreground whitespace-normal break-words">
                        {row.remark}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </td>

                  <td className="px-3 py-2.5 align-top">
                    <select
                      aria-label={`Follow-up status for ${row.email}`}
                      value={row.followup_status || "Pending"}
                      disabled={savingId === row.id}
                      onChange={(e) => void updateRow(row.id, { followup_status: e.target.value })}
                      className="rounded-md border border-border bg-background px-2 py-1 text-xs outline-none"
                    >
                      {FOLLOWUP_OPTIONS.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  </td>

                  <td className="px-3 py-2.5 align-top">
                    <input
                      type="text"
                      value={noteDrafts[row.id] ?? ""}
                      onChange={(e) => setNoteDrafts((d) => ({ ...d, [row.id]: e.target.value }))}
                      onBlur={() => {
                        if ((noteDrafts[row.id] ?? "") !== (row.team_notes ?? "")) {
                          void updateRow(row.id, { team_notes: noteDrafts[row.id] ?? "" });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          (e.target as HTMLInputElement).blur();
                        }
                      }}
                      placeholder="Add team note..."
                      className="w-40 rounded-md border border-border/70 bg-background/70 px-2 py-1 text-xs outline-none focus:border-primary"
                    />
                  </td>

                  <td className="px-3 py-2.5 text-right align-top">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      {row.contact_id ? (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setNotesPayModal({
                                contactId: row.contact_id,
                                name: row.name || row.email,
                                tab: "notes",
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted"
                            title="Inbox Notes"
                          >
                            <StickyNote className="h-3.5 w-3.5 text-amber-400" />
                            Notes
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setNotesPayModal({
                                contactId: row.contact_id,
                                name: row.name || row.email,
                                tab: "payment",
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted"
                            title="Payment Plan & Collection"
                          >
                            <IndianRupee className="h-3.5 w-3.5 text-emerald-400" />
                            Pay
                          </button>
                          <button
                            type="button"
                            disabled={savingId === row.id}
                            onClick={() => {
                              const isSent = (row.tags ?? []).some(
                                (t) => t.toUpperCase() === "MATERIAL_RELEASED"
                              );
                              void updateRow(row.id, { material_released: !isSent });
                            }}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium transition-colors",
                              (row.tags ?? []).some(
                                (t) => t.toUpperCase() === "MATERIAL_RELEASED"
                              )
                                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                                : "border-border bg-background hover:bg-muted"
                            )}
                            title="Toggle Material Released"
                          >
                            <PackageCheck className="h-3.5 w-3.5" />
                            {(row.tags ?? []).some(
                              (t) => t.toUpperCase() === "MATERIAL_RELEASED"
                            )
                              ? "Material Sent"
                              : "Material"}
                          </button>
                        </>
                      ) : null}
                      {row.conversation_id ? (
                        <Link
                          href={`/inbox?c=${row.conversation_id}`}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted"
                        >
                          <MessageSquare className="h-3.5 w-3.5 text-emerald-400" />
                          Inbox
                        </Link>
                      ) : row.phone ? (
                        <button
                          type="button"
                          disabled={openingChatId === row.id}
                          onClick={() => void openInboxChat(row)}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                        >
                          <MessageSquare className="h-3.5 w-3.5 text-emerald-400" />
                          {openingChatId === row.id ? "Opening..." : "Open Chat"}
                        </button>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <ContactNotesPaymentDialog
        open={Boolean(notesPayModal)}
        onOpenChange={(open) => {
          if (!open) setNotesPayModal(null);
        }}
        contactId={notesPayModal?.contactId ?? null}
        contactName={notesPayModal?.name ?? ""}
        defaultProgram="GTC"
        initialTab={notesPayModal?.tab ?? "notes"}
      />
    </div>
  );
}
