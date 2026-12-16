"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  GraduationCap,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { toast } from "sonner";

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

interface StudentTag {
  id: string;
  name: string;
  color: string | null;
}

interface StudentItem {
  id: string;
  contactId: string | null;
  conversationId: string | null;
  title: string;
  stage: string;
  parentName: string;
  phone: string;
  email: string;
  childName: string;
  childAge: string;
  city: string;
  preferredSchedule: string;
  demoDate: string;
  demoTime: string;
  assignedTeacher: string;
  erpLeadId: string;
  notes: string;
  tags: StudentTag[];
  updatedAt: string;
}

export default function StudentsPage() {
  const [students, setStudents] = useState<StudentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [stageFilter, setStageFilter] = useState<string>("All");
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

  const loadStudents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/students", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load students");
      const data = (await res.json()) as { students?: StudentItem[] };
      setStudents(data.students ?? []);
    } catch {
      toast.error("Could not load students");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStudents();
  }, [loadStudents]);

  const stageCounts = useMemo(() => {
    const counts: Record<string, number> = { All: students.length };
    for (const s of STAGE_ORDER) counts[s] = 0;
    for (const item of students) {
      counts[item.stage] = (counts[item.stage] ?? 0) + 1;
    }
    return counts;
  }, [students]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return students.filter((item) => {
      if (stageFilter !== "All" && item.stage !== stageFilter) return false;
      if (!q) return true;
      return (
        item.childName.toLowerCase().includes(q) ||
        item.parentName.toLowerCase().includes(q) ||
        item.phone.toLowerCase().includes(q) ||
        item.city.toLowerCase().includes(q)
      );
    });
  }, [students, stageFilter, search]);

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

  async function handlePullWhatsAppLeads() {
    setSyncing(true);
    try {
      const res = await fetch("/api/students", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "import_tags" }),
      });
      if (!res.ok) throw new Error("Sync failed");
      toast.success("Synced ABACUS_KIDS_INTEREST & DEMO_REQUESTED leads");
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
        body: JSON.stringify(newForm),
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

  return (
    <div className="space-y-5 p-4 lg:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-semibold">
            <GraduationCap className="h-5 w-5 text-primary" />
            Students & Demo Flow
          </h2>
          <p className="text-sm text-muted-foreground">
            Track website, ERP, and WhatsApp demo leads through enrollment—one
            record per contact, synced with WhatsApp automations.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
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

      {/* Stage Filter Pills */}
      <div className="flex flex-wrap gap-2">
        {(["All", ...STAGE_ORDER] as const).map((stage) => {
          const active = stageFilter === stage;
          return (
            <button
              key={stage}
              type="button"
              onClick={() => setStageFilter(stage)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-muted-foreground hover:bg-muted"
              }`}
            >
              <span>{stage}</span>
              <span className="opacity-75">({stageCounts[stage] ?? 0})</span>
            </button>
          );
        })}
      </div>

      {/* Search */}
      <div className="relative max-w-sm">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search child, parent, phone, or city..."
          className="pl-9"
        />
      </div>

      {/* Students Table */}
      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-muted/40 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-4 py-3">Child, City & Tags</th>
              <th className="px-4 py-3">Parent & WhatsApp</th>
              <th className="px-4 py-3">Demo Schedule</th>
              <th className="px-4 py-3">Stage</th>
              <th className="px-4 py-3">Team Remarks</th>
              <th className="px-4 py-3 text-right">Inbox</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {loading ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-4 py-8 text-center text-muted-foreground"
                >
                  Loading students...
                </td>
              </tr>
            ) : filtered.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-4 py-8 text-center text-muted-foreground"
                >
                  No students match this filter. Click &ldquo;Pull WhatsApp
                  Leads&rdquo; to import tagged contacts.
                </td>
              </tr>
            ) : (
              filtered.map((s) => (
                <tr key={s.id} className="hover:bg-muted/20">
                  <td className="px-4 py-3">
                    <div className="font-medium text-foreground">
                      {s.childName || s.title}
                      {s.childAge ? (
                        <span className="ml-1.5 text-xs text-muted-foreground">
                          ({s.childAge})
                        </span>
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
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {s.demoDate || s.demoTime ? (
                      <div className="text-foreground">
                        {[s.demoDate, s.demoTime].filter(Boolean).join(" · ")}
                      </div>
                    ) : null}
                    {s.preferredSchedule ? (
                      <div>Pref: {s.preferredSchedule}</div>
                    ) : null}
                    {s.assignedTeacher ? (
                      <div>Teacher: {s.assignedTeacher}</div>
                    ) : null}
                    {!s.demoDate &&
                    !s.demoTime &&
                    !s.preferredSchedule &&
                    !s.assignedTeacher
                      ? "—"
                      : null}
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
                    <Input
                      className="h-8 min-w-[180px] text-xs"
                      defaultValue={s.notes}
                      placeholder="Add team remarks..."
                      onBlur={(e) => {
                        const val = e.target.value.trim();
                        if (val !== (s.notes ?? "").trim()) {
                          void handleNotesBlur(s.id, val);
                        }
                      }}
                    />
                  </td>
                  <td className="px-4 py-3 text-right">
                    {s.contactId ? (
                      <Link
                        href={
                          s.conversationId
                            ? `/inbox?c=${s.conversationId}`
                            : `/inbox?contactId=${s.contactId}`
                        }
                        className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted"
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        Chat
                      </Link>
                    ) : null}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
