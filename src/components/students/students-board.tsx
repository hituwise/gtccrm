"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowLeftRight,
  Calendar,
  CheckCircle2,
  Copy,
  GraduationCap,
  IndianRupee,
  Kanban,
  List,
  MapPin,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  StickyNote,
  Video,
} from "lucide-react";
import { toast } from "sonner";
import { ContactNotesPaymentDialog } from "@/components/contacts/contact-notes-payment-dialog";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const STAGE_ORDER = [
  "New Lead",
  "Demo Booked",
  "Demo Joined",
  "Demo Done",
  "Demo Not Joined",
  "Enrolled",
  "Lost",
] as const;

const STAGE_BADGE_STYLE: Record<string, string> = {
  "New Lead": "bg-indigo-500/15 text-indigo-400 border-indigo-500/30",
  "Demo Booked": "bg-blue-500/15 text-blue-400 border-blue-500/30",
  "Demo Joined": "bg-cyan-500/15 text-cyan-400 border-cyan-500/30",
  "Demo Done": "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  "Demo Not Joined": "bg-orange-500/15 text-orange-400 border-orange-500/30",
  Enrolled: "bg-green-500/15 text-green-400 border-green-500/30",
  Lost: "bg-red-500/15 text-red-400 border-red-500/30",
};

const DEFAULT_ZOOM_URL =
  "https://us06web.zoom.us/j/86712473625?pwd=u8YwcALrd9oyvyLlSwoS8apgNMcB3o.1";

interface StudentTag {
  id: string;
  name: string;
  color: string | null;
}

interface TeacherOption {
  id: string;
  name: string;
  specialization?: string | null;
}

interface StaffOption {
  user_id: string;
  full_name: string | null;
}

interface StudentItem {
  id: string;
  contactId: string | null;
  conversationId: string | null;
  lastInboundAt: string | null;
  assignedTo: string | null;
  title: string;
  stage: string;
  parentName: string;
  phone: string;
  email: string;
  childName: string;
  childAge: string;
  city: string;
  centre?: string;
  preferredSchedule: string;
  demoDate: string;
  demoTime: string;
  assignedTeacher: string;
  demoZoomUrl: string;
  demoJoinToken: string;
  demoJoinedAt: string;
  demoJoinCount: string;
  erpLeadId: string;
  nextFollowupDate: string;
  leadScore?: number | null;
  notes: string;
  tags: StudentTag[];
  createdAt: string;
  updatedAt: string;
}

type QuickFilter =
  | "All"
  | "TodayLeads"
  | "NoDateOrNotJoined"
  | "DemoToday"
  | "DemoTomorrow"
  | "UpcomingDemos"
  | "MissedDemos"
  | "Unassigned"
  | (typeof STAGE_ORDER)[number];

function ymdToday(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function isWindow24hOpen(lastInboundAt: string | null): boolean {
  if (!lastInboundAt) return false;
  const ts = new Date(lastInboundAt).getTime();
  return !Number.isNaN(ts) && Date.now() - ts < 24 * 60 * 60 * 1000;
}

export function StudentsBoard({
  mode = "online",
}: {
  mode?: "online" | "local";
}) {
  const isLocal = mode === "local";
  const [students, setStudents] = useState<StudentItem[]>([]);
  const [teachers, setTeachers] = useState<TeacherOption[]>([]);
  const [staff, setStaff] = useState<StaffOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  const [viewMode, setViewMode] = useState<"normal" | "kanban">("normal");
  const [filter, setFilter] = useState<QuickFilter>("All");
  const [sortBy, setSortBy] = useState<"recent" | "demo_date" | "name">("recent");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkForm, setBulkForm] = useState({
    demoDate: ymdToday(0),
    demoTime: "5:00 PM",
    assignedTeacher: "",
    reminderMode: "goc_class_reminder_dbc" as
      | "none"
      | "text"
      | "goc_class_reminder_dbc"
      | "goc_class_live",
  });
  const [teacherFilter, setTeacherFilter] = useState<string>("all");
  const [search, setSearch] = useState("");

  const [addOpen, setAddOpen] = useState(false);
  const [savingNew, setSavingNew] = useState(false);
  const [newForm, setNewForm] = useState({
    childName: "",
    parentName: "",
    phone: "",
    email: "",
    childAge: "",
    city: "",
    preferredSchedule: "",
    stage: "New Lead",
  });

  const [demoModalStudent, setDemoModalStudent] = useState<StudentItem | null>(
    null
  );
  const [demoForm, setDemoForm] = useState({
    demoDate: ymdToday(0),
    demoTime: "5:00 PM",
    assignedTeacher: "",
    demoZoomUrl: DEFAULT_ZOOM_URL,
  });
  const [savingDemo, setSavingDemo] = useState(false);
  const [sendingWa, setSendingWa] = useState(false);

  const [notesPayModal, setNotesPayModal] = useState<{
    contactId: string | null;
    name: string;
    tab: "notes" | "payment";
  } | null>(null);
  const [demoTemplate, setDemoTemplate] = useState<
    "goc_class_reminder_dbc" | "goc_class_live"
  >("goc_class_reminder_dbc");

  const loadStudents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/students?mode=${mode}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error("Failed to load students");
      const data = (await res.json()) as {
        students?: StudentItem[];
        teachers?: TeacherOption[];
        staff?: StaffOption[];
      };
      setStudents(data.students ?? []);
      setTeachers(data.teachers ?? []);
      setStaff(data.staff ?? []);
    } catch {
      toast.error(
        isLocal ? "Could not load local leads" : "Could not load students"
      );
    } finally {
      setLoading(false);
    }
  }, [mode, isLocal]);

  useEffect(() => {
    void loadStudents();
  }, [loadStudents]);

  const todayStr = ymdToday(0);
  const tomorrowStr = ymdToday(1);

  const matchesQuickFilter = useCallback(
    (item: StudentItem, f: QuickFilter): boolean => {
      if (f === "All") return true;
      if (f === "TodayLeads") return (item.createdAt || "").slice(0, 10) === todayStr;
      if (f === "NoDateOrNotJoined")
        return (
          !item.demoDate ||
          item.stage === "New Lead" ||
          item.stage === "Demo Not Joined"
        );
      if (f === "DemoToday") return item.demoDate === todayStr;
      if (f === "DemoTomorrow") return item.demoDate === tomorrowStr;
      if (f === "UpcomingDemos")
        return Boolean(item.demoDate && item.demoDate >= todayStr && item.stage === "Demo Booked");
      if (f === "MissedDemos")
        return (
          item.stage === "Demo Not Joined" ||
          Boolean(
            item.demoDate &&
              item.demoDate < todayStr &&
              item.stage === "Demo Booked"
          )
        );
      if (f === "Unassigned") return !item.assignedTeacher && !item.assignedTo;
      return item.stage === f;
    },
    [todayStr, tomorrowStr]
  );

  const counts = useMemo(() => {
    const keys: QuickFilter[] = [
      "All",
      "TodayLeads",
      "NoDateOrNotJoined",
      "DemoToday",
      "DemoTomorrow",
      "UpcomingDemos",
      "MissedDemos",
      "Unassigned",
      ...STAGE_ORDER,
    ];
    const out: Record<string, number> = {};
    for (const k of keys) {
      out[k] = students.filter((s) => matchesQuickFilter(s, k)).length;
    }
    return out;
  }, [students, matchesQuickFilter]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = students.filter((item) => {
      if (!matchesQuickFilter(item, filter)) return false;
      if (teacherFilter === "unassigned") {
        if (item.assignedTeacher || item.assignedTo) return false;
      } else if (teacherFilter !== "all") {
        if (item.assignedTeacher !== teacherFilter && item.assignedTo !== teacherFilter)
          return false;
      }
      if (!q) return true;
      return (
        item.childName.toLowerCase().includes(q) ||
        item.parentName.toLowerCase().includes(q) ||
        item.phone.toLowerCase().includes(q) ||
        item.city.toLowerCase().includes(q) ||
        (item.centre ?? "").toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      if (sortBy === "name") {
        return (a.childName || a.title).localeCompare(b.childName || b.title);
      }
      if (sortBy === "demo_date") {
        return (a.demoDate || "9999-99-99").localeCompare(
          b.demoDate || "9999-99-99"
        );
      }
      return (b.updatedAt || "").localeCompare(a.updatedAt || "");
    });
  }, [students, filter, teacherFilter, search, sortBy, matchesQuickFilter]);

  async function handleStageChange(id: string, nextStage: string) {
    setStudents((prev) =>
      prev.map((s) => (s.id === id ? { ...s, stage: nextStage } : s))
    );
    try {
      const res = await fetch(`/api/students/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stage: nextStage }),
      });
      if (!res.ok) throw new Error("Update failed");
      toast.success(`Moved to ${nextStage} (WhatsApp tag synced)`);
      void loadStudents();
    } catch {
      toast.error("Failed to update stage");
      void loadStudents();
    }
  }

  async function handleTransferMode(id: string) {
    const targetMode = isLocal ? "online" : "local";
    try {
      const res = await fetch(`/api/students/${id}/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetMode }),
      });
      if (!res.ok) throw new Error("Transfer failed");
      toast.success(
        isLocal
          ? "Transferred to Online Students"
          : "Transferred to Local Leads"
      );
      void loadStudents();
    } catch {
      toast.error("Could not transfer lead");
    }
  }

  async function handleAssignTeacher(id: string, teacherName: string) {
    const val = teacherName === "__none__" ? "" : teacherName;
    setStudents((prev) =>
      prev.map((s) => (s.id === id ? { ...s, assignedTeacher: val } : s))
    );
    try {
      const res = await fetch(`/api/students/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignedTeacher: val }),
      });
      if (!res.ok) throw new Error("Failed");
      toast.success(val ? `Assigned to ${val}` : "Unassigned teacher");
    } catch {
      toast.error("Could not assign teacher");
    }
  }

  async function handleNotesBlur(id: string, nextNotes: string) {
    try {
      const res = await fetch(`/api/students/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notes: nextNotes }),
      });
      if (!res.ok) throw new Error("Failed");
      toast.success("Remarks saved");
    } catch {
      toast.error("Could not save remarks");
    }
  }

  async function handleFollowupDateChange(id: string, nextDate: string) {
    setStudents((prev) =>
      prev.map((s) => (s.id === id ? { ...s, nextFollowupDate: nextDate } : s))
    );
    try {
      const res = await fetch(`/api/students/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nextFollowupDate: nextDate }),
      });
      if (!res.ok) throw new Error("Failed");
      toast.success(
        nextDate
          ? `Follow-up scheduled for ${nextDate}`
          : "Follow-up date cleared"
      );
    } catch {
      toast.error("Could not save follow-up date");
    }
  }

  function toggleSelectOne(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function toggleSelectAllFiltered() {
    const filteredIds = filtered.map((s) => s.id);
    const allSelected =
      filteredIds.length > 0 &&
      filteredIds.every((id) => selectedIds.includes(id));
    if (allSelected) {
      setSelectedIds((prev) => prev.filter((id) => !filteredIds.includes(id)));
    } else {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...filteredIds])));
    }
  }

  async function handleBulkDemoSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (selectedIds.length === 0) return;
    setBulkSaving(true);
    try {
      const res = await fetch("/api/students/bulk-demo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentIds: selectedIds,
          demoDate: bulkForm.demoDate,
          demoTime: bulkForm.demoTime,
          assignedTeacher: bulkForm.assignedTeacher,
          reminderMode: bulkForm.reminderMode,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        updatedCount?: number;
        sentCount?: number;
        failedCount?: number;
      };
      if (!res.ok) throw new Error(data.error || "Bulk booking failed");
      const msg =
        bulkForm.reminderMode === "none"
          ? `Booked demo for ${data.updatedCount ?? selectedIds.length} students`
          : `Booked ${data.updatedCount ?? selectedIds.length} demos & sent ${
              data.sentCount ?? 0
            } reminders${data.failedCount ? ` (${data.failedCount} failed)` : ""}`;
      toast.success(msg);
      setBulkModalOpen(false);
      setSelectedIds([]);
      await loadStudents();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Bulk booking failed");
    } finally {
      setBulkSaving(false);
    }
  }

  async function handlePullWhatsAppLeads() {
    setSyncing(true);
    try {
      const res = await fetch("/api/students", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "import_tags", mode }),
      });
      if (!res.ok) throw new Error("Sync failed");
      toast.success(
        isLocal
          ? "Synced local_lead & local_nurture leads"
          : "Synced ABACUS_KIDS_INTEREST & DEMO_REQUESTED leads"
      );
      await loadStudents();
    } catch {
      toast.error("Failed to pull WhatsApp leads");
    } finally {
      setSyncing(false);
    }
  }

  async function handleCreateStudent(e: React.FormEvent) {
    e.preventDefault();
    if (!newForm.phone.trim()) {
      toast.error("WhatsApp phone number is required");
      return;
    }
    setSavingNew(true);
    try {
      const res = await fetch("/api/students", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...newForm, mode }),
      });
      if (!res.ok) throw new Error("Failed to add student");
      toast.success("Student added");
      setAddOpen(false);
      setNewForm({
        childName: "",
        parentName: "",
        phone: "",
        email: "",
        childAge: "",
        city: "",
        preferredSchedule: "",
        stage: "New Lead",
      });
      await loadStudents();
    } catch {
      toast.error("Could not save student");
    } finally {
      setSavingNew(false);
    }
  }

  function openDemoModal(s: StudentItem) {
    setDemoModalStudent(s);
    setDemoForm({
      demoDate: s.demoDate || ymdToday(0),
      demoTime: s.demoTime || "5:00 PM",
      assignedTeacher: s.assignedTeacher || teachers[0]?.name || "",
      demoZoomUrl: s.demoZoomUrl || DEFAULT_ZOOM_URL,
    });
  }

  async function handleBookDemo(e: React.FormEvent) {
    e.preventDefault();
    if (!demoModalStudent) return;
    setSavingDemo(true);
    try {
      const res = await fetch(`/api/students/${demoModalStudent.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stage: "Demo Booked",
          bookDemo: true,
          demoDate: demoForm.demoDate,
          demoTime: demoForm.demoTime,
          assignedTeacher: demoForm.assignedTeacher,
          demoZoomUrl: demoForm.demoZoomUrl,
          demoJoinToken: demoModalStudent.demoJoinToken || undefined,
        }),
      });
      const data = (await res.json()) as { demoJoinToken?: string };
      if (!res.ok) throw new Error("Failed");
      const token = data.demoJoinToken || demoModalStudent.demoJoinToken;
      toast.success("Demo booked & join token link ready!");
      setDemoModalStudent((prev) =>
        prev
          ? {
              ...prev,
              stage: "Demo Booked",
              demoDate: demoForm.demoDate,
              demoTime: demoForm.demoTime,
              assignedTeacher: demoForm.assignedTeacher,
              demoZoomUrl: demoForm.demoZoomUrl,
              demoJoinToken: token || prev.demoJoinToken,
            }
          : null
      );
      void loadStudents();
    } catch {
      toast.error("Could not book demo");
    } finally {
      setSavingDemo(false);
    }
  }

  function getJoinUrl(token: string) {
    const origin =
      typeof window !== "undefined"
        ? window.location.origin
        : "https://leadpilot.mhitendra.in";
    return `${origin}/d/${token}`;
  }

  async function handleSendDemoWhatsApp(
    mode: "text" | "template",
    chosenTemplate: "goc_class_reminder_dbc" | "goc_class_live" = demoTemplate
  ) {
    if (!demoModalStudent?.contactId || !demoModalStudent.demoJoinToken) return;
    const joinUrl = getJoinUrl(demoModalStudent.demoJoinToken);
    const childName = demoModalStudent.childName || demoModalStudent.title;
    const dateVal = demoForm.demoDate || "Upcoming";
    const timeVal = demoForm.demoTime || "5:00 PM";
    setSendingWa(true);
    try {
      const payload =
        mode === "text"
          ? {
              contact_id: demoModalStudent.contactId,
              message_type: "text",
              content_text: `🎉 *Demo Class Confirmed!*\n\nHi ${demoModalStudent.parentName || "Parent"}, ${childName}'s Free 1-on-1 Abacus Demo Class is confirmed for *${demoForm.demoDate} at ${demoForm.demoTime} IST*${demoForm.assignedTeacher ? ` with ${demoForm.assignedTeacher}` : ""}.\n\n🔗 Your joining link (use at class time): ${joinUrl}\n\nSee you there! 😊`,
            }
          : chosenTemplate === "goc_class_reminder_dbc"
            ? {
                contact_id: demoModalStudent.contactId,
                message_type: "template",
                template_name: "goc_class_reminder_dbc",
                template_language: "en_US",
                template_params: [childName, dateVal, timeVal],
              }
            : {
                contact_id: demoModalStudent.contactId,
                message_type: "template",
                template_name: "goc_class_live",
                template_language: "en_US",
                template_params: [
                  childName,
                  joinUrl,
                  `${demoForm.demoDate} ${demoForm.demoTime}`.trim(),
                ],
              };

      const res = await fetch("/api/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || "WhatsApp send failed");
      }
      toast.success(
        mode === "text"
          ? "Join link sent in 24h WhatsApp window!"
          : `Sent via ${chosenTemplate} template!`
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not send WhatsApp message"
      );
    } finally {
      setSendingWa(false);
    }
  }

  return (
    <div className="space-y-4 p-4 lg:p-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-semibold">
            {isLocal ? (
              <MapPin className="h-5 w-5 text-primary" />
            ) : (
              <GraduationCap className="h-5 w-5 text-primary" />
            )}
            {isLocal ? "Local Leads & Offline Demo" : "Students & Demo Flow"}
          </h2>
          <p className="text-sm text-muted-foreground">
            {isLocal
              ? "Manjalpur & Tarsali offline leads, fixed demo slots, and 1-click transfer to Online."
              : "Normal & Kanban views, teacher assignment, trackable demo join links (`/d/token`), and WhatsApp automations."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            onClick={() => {
              const origin =
                typeof window !== "undefined"
                  ? window.location.origin
                  : "https://leadpilot.mhitendra.in";
              void navigator.clipboard.writeText(`${origin}/join-demo`);
              toast.success(
                "Group Join Link copied! Parents just enter Child Name & Phone."
              );
            }}
          >
            <Copy className="mr-1.5 h-3.5 w-3.5" />
            Group Join Link
          </Button>
          <div className="inline-flex rounded-md border border-border p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("normal")}
              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
                viewMode === "normal"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <List className="h-3.5 w-3.5" />
              Normal
            </button>
            <button
              type="button"
              onClick={() => setViewMode("kanban")}
              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
                viewMode === "kanban"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Kanban className="h-3.5 w-3.5" />
              Kanban
            </button>
          </div>

          <Button
            variant="outline"
            size="sm"
            onClick={handlePullWhatsAppLeads}
            disabled={syncing}
          >
            <RefreshCw
              className={`mr-2 h-4 w-4 ${syncing ? "animate-spin" : ""}`}
            />
            Pull WhatsApp Leads
          </Button>

          <Dialog open={addOpen} onOpenChange={setAddOpen}>
            <DialogTrigger
              render={
                <Button size="sm">
                  <Plus className="mr-1.5 h-4 w-4" />
                  Add Student
                </Button>
              }
            />
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Add Student Lead</DialogTitle>
              </DialogHeader>
              <form onSubmit={handleCreateStudent} className="space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label>Child Name</Label>
                    <Input
                      value={newForm.childName}
                      onChange={(e) =>
                        setNewForm({ ...newForm, childName: e.target.value })
                      }
                      placeholder="e.g. Dhyansh"
                    />
                  </div>
                  <div>
                    <Label>Age</Label>
                    <Input
                      value={newForm.childAge}
                      onChange={(e) =>
                        setNewForm({ ...newForm, childAge: e.target.value })
                      }
                      placeholder="e.g. 8"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label>Parent Name</Label>
                    <Input
                      value={newForm.parentName}
                      onChange={(e) =>
                        setNewForm({ ...newForm, parentName: e.target.value })
                      }
                      placeholder="Parent full name"
                    />
                  </div>
                  <div>
                    <Label>WhatsApp Phone *</Label>
                    <Input
                      required
                      value={newForm.phone}
                      onChange={(e) =>
                        setNewForm({ ...newForm, phone: e.target.value })
                      }
                      placeholder="919876543210"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label>City</Label>
                    <Input
                      value={newForm.city}
                      onChange={(e) =>
                        setNewForm({ ...newForm, city: e.target.value })
                      }
                      placeholder="Vadodara"
                    />
                  </div>
                  <div>
                    <Label>Preferred Schedule</Label>
                    <Input
                      value={newForm.preferredSchedule}
                      onChange={(e) =>
                        setNewForm({
                          ...newForm,
                          preferredSchedule: e.target.value,
                        })
                      }
                      placeholder="Saturday 5-6 PM"
                    />
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setAddOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" disabled={savingNew}>
                    {savingNew ? "Saving..." : "Save Student"}
                  </Button>
                </div>
              </form>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {/* Quick Schedule & Stage Filter Pills */}
      <div className="flex flex-wrap gap-1.5">
        {(
          [
            { key: "All", label: "All" },
            { key: "TodayLeads", label: "⚡ Today's Leads" },
            { key: "NoDateOrNotJoined", label: "🕒 No Date / Not Joined" },
            { key: "DemoToday", label: "🎯 Demo Today" },
            { key: "DemoTomorrow", label: "🗓️ Demo Tomorrow" },
            { key: "UpcomingDemos", label: "🚀 Upcoming Demos" },
            { key: "MissedDemos", label: "⚠️ Missed Demos" },
            { key: "Unassigned", label: "👤 Unassigned" },
            ...STAGE_ORDER.map((s) => ({ key: s, label: s })),
          ] as Array<{ key: QuickFilter; label: string }>
        ).map((pill) => {
          const active = filter === pill.key;
          return (
            <button
              key={pill.key}
              type="button"
              onClick={() => setFilter(pill.key)}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-muted-foreground hover:bg-muted"
              }`}
            >
              <span>{pill.label}</span>
              <span className="opacity-75">({counts[pill.key] ?? 0})</span>
            </button>
          );
        })}
      </div>

      {/* Search, Sort & Teacher Filter */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1 max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search child, parent, phone, or city..."
            className="pl-9"
          />
        </div>

        <Select
          value={sortBy}
          onValueChange={(v) => {
            if (v) setSortBy(v as "recent" | "demo_date" | "name");
          }}
        >
          <SelectTrigger className="h-9 w-44 text-xs">
            <SelectValue placeholder="Sort by" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="recent">Recently Added</SelectItem>
            <SelectItem value="demo_date">Demo Date</SelectItem>
            <SelectItem value="name">Child Name (A–Z)</SelectItem>
          </SelectContent>
        </Select>

        <Select
          value={teacherFilter}
          onValueChange={(v) => {
            if (v) setTeacherFilter(v);
          }}
        >
          <SelectTrigger className="h-9 w-48 text-xs">
            <SelectValue placeholder="All Teachers / Staff" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Teachers / Staff</SelectItem>
            <SelectItem value="unassigned">Unassigned</SelectItem>
            {teachers.map((t) => (
              <SelectItem key={t.id} value={t.name}>
                {t.name}
              </SelectItem>
            ))}
            {staff.map((st) =>
              st.full_name ? (
                <SelectItem key={st.user_id} value={st.full_name}>
                  {st.full_name}
                </SelectItem>
              ) : null
            )}
          </SelectContent>
        </Select>
      </div>

      {/* Normal View vs Kanban View */}
      {viewMode === "kanban" ? (
        <div className="flex gap-3 overflow-x-auto pb-4">
          {STAGE_ORDER.map((stageName) => {
            const colItems = filtered.filter((s) => s.stage === stageName);
            return (
              <div
                key={stageName}
                className="flex w-72 shrink-0 flex-col rounded-lg border border-border bg-muted/20"
              >
                <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
                  <span className="text-xs font-semibold">{stageName}</span>
                  <Badge variant="outline" className="text-[10px]">
                    {colItems.length}
                  </Badge>
                </div>
                <div className="space-y-2 p-2 max-h-[68vh] overflow-y-auto">
                  {colItems.map((s) => (
                    <div
                      key={s.id}
                      className="space-y-2 rounded-md border border-border bg-card p-3 text-xs shadow-sm"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-semibold text-foreground">
                            {s.childName || s.title}
                            {s.childAge ? ` (${s.childAge})` : ""}
                          </div>
                          <div className="text-muted-foreground">
                            {s.parentName || "—"} · {s.phone}
                          </div>
                          {s.city ? (
                            <div className="text-muted-foreground">{s.city}</div>
                          ) : null}
                        </div>
                        {s.demoJoinedAt ? (
                          <Badge className="bg-emerald-500/15 text-emerald-400 border-emerald-500/30 text-[10px]">
                            <CheckCircle2 className="mr-1 h-3 w-3" />
                            Joined
                          </Badge>
                        ) : null}
                      </div>

                      {s.demoDate ? (
                        <div className="text-[11px] text-primary">
                          🎯 {s.demoDate} {s.demoTime}
                          {s.assignedTeacher ? ` · ${s.assignedTeacher}` : ""}
                        </div>
                      ) : null}

                      <Select
                        value={s.stage}
                        onValueChange={(val) => {
                          if (val) void handleStageChange(s.id, val);
                        }}
                      >
                        <SelectTrigger className="h-7 text-[11px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {STAGE_ORDER.map((st) => (
                            <SelectItem key={st} value={st}>
                              {st}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>

                      <div className="flex items-center justify-between gap-1 pt-1">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-[11px]"
                          onClick={() => openDemoModal(s)}
                        >
                          <Video className="mr-1 h-3 w-3" />
                          {s.demoJoinToken ? "Demo Link" : "Book Demo"}
                        </Button>
                        {s.contactId ? (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                setNotesPayModal({
                                  contactId: s.contactId,
                                  name: s.parentName || s.childName || s.title,
                                  tab: "notes",
                                })
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium hover:bg-muted"
                            >
                              <StickyNote className="h-3 w-3 text-amber-400" />
                              Notes
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setNotesPayModal({
                                  contactId: s.contactId,
                                  name: s.parentName || s.childName || s.title,
                                  tab: "payment",
                                })
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium hover:bg-muted"
                            >
                              <IndianRupee className="h-3 w-3 text-emerald-400" />
                              Pay
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleTransferMode(s.id)}
                              title={
                                isLocal
                                  ? "Transfer to Online Students"
                                  : "Transfer to Local Leads"
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium hover:bg-muted"
                            >
                              <ArrowLeftRight className="h-3 w-3 text-sky-400" />
                              {isLocal ? "Online" : "Local"}
                            </button>
                            <Link
                              href={
                                s.conversationId
                                  ? `/inbox?c=${s.conversationId}`
                                  : `/inbox?contactId=${s.contactId}`
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium hover:bg-muted"
                            >
                              <MessageSquare className="h-3 w-3" />
                              Chat
                            </Link>
                          </>
                        ) : null}
                      </div>
                    </div>
                  ))}
                  {colItems.length === 0 ? (
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      No leads
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="space-y-3">
          {selectedIds.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-4 py-2.5 text-sm">
              <span className="font-medium">
                {selectedIds.length} student{selectedIds.length === 1 ? "" : "s"} selected
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setBulkModalOpen(true)}
                >
                  <Calendar className="mr-1.5 h-3.5 w-3.5" />
                  Set Demo Date, Time &amp; Send Reminder
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setSelectedIds([])}
                >
                  Clear
                </Button>
              </div>
            </div>
          ) : null}

          <div className="overflow-x-auto rounded-lg border border-border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border bg-muted/40 text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="w-10 px-3 py-3">
                    <input
                      type="checkbox"
                      aria-label="Select all filtered students"
                      className="h-4 w-4 rounded border-border accent-primary"
                      checked={
                        filtered.length > 0 &&
                        filtered.every((s) => selectedIds.includes(s.id))
                      }
                      onChange={toggleSelectAllFiltered}
                    />
                  </th>
                  <th className="px-4 py-3">Child, City &amp; Tags</th>
                  <th className="px-4 py-3">Parent &amp; WhatsApp</th>
                  <th className="px-4 py-3">Demo &amp; Teacher</th>
                  <th className="px-4 py-3">Stage</th>
                  <th className="px-4 py-3">Team Remarks</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {loading ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-muted-foreground"
                    >
                      Loading students...
                    </td>
                  </tr>
                ) : filtered.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-muted-foreground"
                    >
                      No students match this filter.
                    </td>
                  </tr>
                ) : (
                  filtered.map((s) => (
                    <tr key={s.id} className="hover:bg-muted/20">
                      <td className="px-3 py-3 align-top">
                        <input
                          type="checkbox"
                          aria-label={`Select ${s.childName || s.title}`}
                          className="mt-1 h-4 w-4 rounded border-border accent-primary"
                          checked={selectedIds.includes(s.id)}
                          onChange={() => toggleSelectOne(s.id)}
                        />
                      </td>
                      <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5 font-medium text-foreground">
                        <span>{s.childName || s.title}</span>
                        {s.childAge ? (
                          <span className="text-xs text-muted-foreground">
                            ({s.childAge})
                          </span>
                        ) : null}
                        {s.demoJoinedAt ? (
                          <Badge className="bg-emerald-500/15 text-emerald-400 border-emerald-500/30 text-[10px]">
                            Joined {s.demoJoinCount ? `(${s.demoJoinCount}x)` : ""}
                          </Badge>
                        ) : null}
                        {typeof s.leadScore === "number" && s.leadScore > 0 ? (
                          <Badge
                            variant="outline"
                            className={`text-[10px] ${
                              s.leadScore >= 70
                                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                                : s.leadScore >= 40
                                  ? "border-amber-500/40 bg-amber-500/10 text-amber-400"
                                  : "border-muted text-muted-foreground"
                            }`}
                          >
                            {s.leadScore}%
                          </Badge>
                        ) : null}
                      </div>
                      {s.city ? (
                        <div className="text-xs text-muted-foreground">
                          {s.city}
                        </div>
                      ) : null}
                      {s.tags.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {s.tags.slice(0, 3).map((t) => (
                            <Badge
                              key={t.id}
                              variant="outline"
                              className="text-[10px]"
                            >
                              {t.name}
                            </Badge>
                          ))}
                          {s.tags.length > 3 ? (
                            <Badge variant="outline" className="text-[10px]">
                              +{s.tags.length - 3}
                            </Badge>
                          ) : null}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-4 py-3">
                      <div className="text-foreground">{s.parentName || "—"}</div>
                      <div className="text-xs text-muted-foreground">
                        {s.phone}
                      </div>
                    </td>
                    <td className="px-4 py-3 space-y-1.5">
                      {s.demoDate || s.demoTime ? (
                        <div className="text-xs font-medium text-foreground">
                          🎯 {[s.demoDate, s.demoTime].filter(Boolean).join(" · ")}
                        </div>
                      ) : s.preferredSchedule ? (
                        <div className="text-xs text-muted-foreground">
                          Pref: {s.preferredSchedule}
                        </div>
                      ) : null}
                      <Select
                        value={s.assignedTeacher || "__none__"}
                        onValueChange={(val) => {
                          if (val) void handleAssignTeacher(s.id, val);
                        }}
                      >
                        <SelectTrigger className="h-7 w-40 text-xs">
                          <SelectValue placeholder="Assign teacher" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__">Unassigned</SelectItem>
                          {teachers.map((t) => (
                            <SelectItem key={t.id} value={t.name}>
                              {t.name}
                            </SelectItem>
                          ))}
                          {staff.map((st) =>
                            st.full_name ? (
                              <SelectItem key={st.user_id} value={st.full_name}>
                                {st.full_name}
                              </SelectItem>
                            ) : null
                          )}
                        </SelectContent>
                      </Select>
                    </td>
                    <td className="px-4 py-3">
                      <Select
                        value={s.stage}
                        onValueChange={(val) => {
                          if (val) void handleStageChange(s.id, val);
                        }}
                      >
                        <SelectTrigger
                          className={`h-8 w-40 border text-xs font-medium ${
                            STAGE_BADGE_STYLE[s.stage] ?? ""
                          }`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {STAGE_ORDER.map((st) => (
                            <SelectItem key={st} value={st}>
                              {st}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-col gap-1.5">
                        <Input
                          className="h-8 min-w-[160px] text-xs"
                          defaultValue={s.notes}
                          placeholder="Add team remarks..."
                          onBlur={(e) => {
                            const val = e.target.value.trim();
                            if (val !== (s.notes ?? "").trim()) {
                              void handleNotesBlur(s.id, val);
                            }
                          }}
                        />
                        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span className="shrink-0">Follow-up:</span>
                          <input
                            type="date"
                            value={s.nextFollowupDate || ""}
                            onChange={(e) =>
                              void handleFollowupDateChange(s.id, e.target.value)
                            }
                            className="h-6 rounded border border-input bg-background px-1.5 text-[11px] text-foreground"
                          />
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 px-2.5 text-xs"
                          onClick={() => openDemoModal(s)}
                        >
                          <Calendar className="mr-1 h-3.5 w-3.5" />
                          {s.demoJoinToken ? "Demo Link" : "Book Demo"}
                        </Button>
                        {s.contactId ? (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                setNotesPayModal({
                                  contactId: s.contactId,
                                  name: s.parentName || s.childName || s.title,
                                  tab: "notes",
                                })
                              }
                              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted"
                            >
                              <StickyNote className="h-3.5 w-3.5 text-amber-400" />
                              Notes
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setNotesPayModal({
                                  contactId: s.contactId,
                                  name: s.parentName || s.childName || s.title,
                                  tab: "payment",
                                })
                              }
                              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted"
                            >
                              <IndianRupee className="h-3.5 w-3.5 text-emerald-400" />
                              Pay
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleTransferMode(s.id)}
                              title={
                                isLocal
                                  ? "Transfer to Online Students"
                                  : "Transfer to Local Leads"
                              }
                              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted"
                            >
                              <ArrowLeftRight className="h-3.5 w-3.5 text-sky-400" />
                              {isLocal ? "To Online" : "To Local"}
                            </button>
                            <Link
                              href={
                                s.conversationId
                                  ? `/inbox?c=${s.conversationId}`
                                  : `/inbox?contactId=${s.contactId}`
                              }
                              className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted"
                            >
                              <MessageSquare className="h-3.5 w-3.5" />
                              Chat
                            </Link>
                          </>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        </div>
      )}

      {/* Book Demo & Trackable Join Link Modal */}
      <Dialog
        open={Boolean(demoModalStudent)}
        onOpenChange={(open) => {
          if (!open) setDemoModalStudent(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              Book Demo — {demoModalStudent?.childName || demoModalStudent?.title}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleBookDemo} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Demo Date</Label>
                <Input
                  type="date"
                  required
                  value={demoForm.demoDate}
                  onChange={(e) =>
                    setDemoForm({ ...demoForm, demoDate: e.target.value })
                  }
                />
              </div>
              <div>
                <Label>Demo Time</Label>
                <Input
                  required
                  value={demoForm.demoTime}
                  onChange={(e) =>
                    setDemoForm({ ...demoForm, demoTime: e.target.value })
                  }
                  placeholder="5:00 PM"
                />
              </div>
            </div>

            <div>
              <Label>Assign Teacher</Label>
              <Select
                value={demoForm.assignedTeacher || "__none__"}
                onValueChange={(v) =>
                  setDemoForm({
                    ...demoForm,
                    assignedTeacher: !v || v === "__none__" ? "" : v,
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select teacher" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">Unassigned</SelectItem>
                  {teachers.map((t) => (
                    <SelectItem key={t.id} value={t.name}>
                      {t.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label>Zoom / Classroom Join Link (Stored)</Label>
              <Input
                required
                value={demoForm.demoZoomUrl}
                onChange={(e) =>
                  setDemoForm({ ...demoForm, demoZoomUrl: e.target.value })
                }
              />
            </div>

            <Button type="submit" className="w-full" disabled={savingDemo}>
              {savingDemo
                ? "Saving..."
                : "Confirm Demo & Generate Trackable Link"}
            </Button>
          </form>

          {demoModalStudent?.demoJoinToken ? (
            <div className="mt-2 space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-xs">
              <div className="font-medium text-foreground">
                Trackable Parent Join Link (`/d/token` → Auto-marks Demo Joined):
              </div>
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  className="h-8 text-xs"
                  value={getJoinUrl(demoModalStudent.demoJoinToken)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard.writeText(
                      getJoinUrl(demoModalStudent.demoJoinToken)
                    );
                    toast.success("Join link copied!");
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </div>

              <div className="space-y-2 pt-1">
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    WhatsApp Template
                  </Label>
                  <Select
                    value={demoTemplate}
                    onValueChange={(v) =>
                      setDemoTemplate(
                        v as "goc_class_reminder_dbc" | "goc_class_live"
                      )
                    }
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="goc_class_reminder_dbc">
                        Booking Confirmation (`goc_class_reminder_dbc`)
                      </SelectItem>
                      <SelectItem value="goc_class_live">
                        Live Class Join Link (`goc_class_live`)
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-wrap gap-2">
                  {isWindow24hOpen(demoModalStudent.lastInboundAt) ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={sendingWa}
                      onClick={() => void handleSendDemoWhatsApp("text")}
                    >
                      <Send className="mr-1.5 h-3.5 w-3.5" />
                      Send in 24h Window
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={sendingWa}
                    onClick={() =>
                      void handleSendDemoWhatsApp("template", demoTemplate)
                    }
                  >
                    <Send className="mr-1.5 h-3.5 w-3.5" />
                    Send `{demoTemplate}`
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Bulk Book Demo & Send Reminder Modal */}
      <Dialog open={bulkModalOpen} onOpenChange={setBulkModalOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              Bulk Book Demo &amp; Send Reminder ({selectedIds.length})
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleBulkDemoSubmit} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Demo Date</Label>
                <Input
                  type="date"
                  required
                  value={bulkForm.demoDate}
                  onChange={(e) =>
                    setBulkForm({ ...bulkForm, demoDate: e.target.value })
                  }
                />
              </div>
              <div>
                <Label>Demo Time</Label>
                <Input
                  required
                  value={bulkForm.demoTime}
                  onChange={(e) =>
                    setBulkForm({ ...bulkForm, demoTime: e.target.value })
                  }
                  placeholder="5:00 PM"
                />
              </div>
            </div>

            <div>
              <Label>Assign Teacher</Label>
              <Select
                value={bulkForm.assignedTeacher || "__none__"}
                onValueChange={(v) =>
                  setBulkForm({
                    ...bulkForm,
                    assignedTeacher: !v || v === "__none__" ? "" : v,
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select teacher" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">Unassigned</SelectItem>
                  {teachers.map((t) => (
                    <SelectItem key={t.id} value={t.name}>
                      {t.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label>WhatsApp Reminder</Label>
              <Select
                value={bulkForm.reminderMode}
                onValueChange={(v) =>
                  setBulkForm({
                    ...bulkForm,
                    reminderMode: v as typeof bulkForm.reminderMode,
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="goc_class_reminder_dbc">
                    Template: goc_class_reminder_dbc (Demo Confirmation)
                  </SelectItem>
                  <SelectItem value="goc_class_live">
                    Template: goc_class_live (Live Class Reminder)
                  </SelectItem>
                  <SelectItem value="text">
                    24h Freeform Text (with Join Link)
                  </SelectItem>
                  <SelectItem value="none">
                    No WhatsApp Reminder (Book Only)
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setBulkModalOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={bulkSaving}>
                {bulkSaving
                  ? "Applying..."
                  : `Apply to ${selectedIds.length} Student${
                      selectedIds.length === 1 ? "" : "s"
                    }`}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <ContactNotesPaymentDialog
        open={Boolean(notesPayModal)}
        onOpenChange={(open) => {
          if (!open) setNotesPayModal(null);
        }}
        contactId={notesPayModal?.contactId ?? null}
        contactName={notesPayModal?.name ?? ""}
        defaultProgram="GOC"
        initialTab={notesPayModal?.tab ?? "notes"}
      />
    </div>
  );
}
