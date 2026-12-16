"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Calendar, Clock, GraduationCap, Loader2, User, Video } from "lucide-react";

interface DemoInfo {
  childName: string;
  parentName: string;
  demoDate: string;
  demoTime: string;
  assignedTeacher: string;
}

export default function DemoJoinPage() {
  const params = useParams<{ token: string }>();
  const token = params?.token ?? "";
  const [info, setInfo] = useState<DemoInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);

  useEffect(() => {
    if (!token) return;
    fetch(`/api/demo-join/${encodeURIComponent(token)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error("Demo link not found or expired.");
        return (await res.json()) as DemoInfo;
      })
      .then(setInfo)
      .catch((err) =>
        setError(err instanceof Error ? err.message : "Could not load demo")
      );
  }, [token]);

  async function handleJoin() {
    setJoining(true);
    try {
      const res = await fetch(`/api/demo-join/${encodeURIComponent(token)}`, {
        method: "POST",
      });
      const data = (await res.json()) as { zoomUrl?: string; error?: string };
      if (!res.ok || !data.zoomUrl) {
        throw new Error(data.error || "Unable to open classroom link");
      }
      window.location.href = data.zoomUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join demo");
      setJoining(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-indigo-950 via-slate-900 to-purple-950 p-4 text-white">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-white/5 p-6 shadow-2xl backdrop-blur">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-500/20 text-indigo-300">
            <GraduationCap className="h-6 w-6" />
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
              Geniplus Kids Academy
            </p>
            <h1 className="text-lg font-bold">Live Abacus Demo Class</h1>
          </div>
        </div>

        {error ? (
          <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
            {error}
          </div>
        ) : !info ? (
          <div className="flex items-center justify-center py-10 text-sm text-slate-300">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading demo details...
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-xl border border-white/10 bg-black/20 p-4 space-y-2 text-sm">
              <div className="text-base font-semibold text-white">
                Welcome, {info.childName}!
              </div>
              {info.demoDate ? (
                <div className="flex items-center gap-2 text-slate-300">
                  <Calendar className="h-4 w-4 text-indigo-300" />
                  <span>{info.demoDate}</span>
                </div>
              ) : null}
              {info.demoTime ? (
                <div className="flex items-center gap-2 text-slate-300">
                  <Clock className="h-4 w-4 text-indigo-300" />
                  <span>{info.demoTime}</span>
                </div>
              ) : null}
              {info.assignedTeacher ? (
                <div className="flex items-center gap-2 text-slate-300">
                  <User className="h-4 w-4 text-indigo-300" />
                  <span>Teacher: {info.assignedTeacher}</span>
                </div>
              ) : null}
            </div>

            <button
              type="button"
              onClick={handleJoin}
              disabled={joining}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 py-3.5 text-sm font-semibold text-slate-950 shadow-lg transition hover:bg-emerald-400 disabled:opacity-60"
            >
              {joining ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Video className="h-4 w-4" />
              )}
              {joining ? "Opening Live Classroom..." : "JOIN LIVE DEMO CLASS"}
            </button>

            <p className="text-center text-xs text-slate-400">
              Parents are welcome to sit beside their child and observe the live
              class.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
