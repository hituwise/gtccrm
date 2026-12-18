"use client";

import { useState } from "react";
import { GraduationCap, Loader2, Phone, User, Video } from "lucide-react";

export default function OpenDemoJoinPage() {
  const [childName, setChildName] = useState("");
  const [phone, setPhone] = useState("");
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoomUrl, setZoomUrl] = useState<string | null>(null);

  async function handleJoin(e: React.FormEvent) {
    e.preventDefault();
    if (!childName.trim() || !phone.trim()) {
      setError("Please enter your child's name and phone number.");
      return;
    }

    setError(null);
    setJoining(true);
    try {
      const teacher =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("teacher") || undefined
          : undefined;

      const res = await fetch("/api/demo-join/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          childName: childName.trim(),
          phone: phone.trim(),
          teacher,
        }),
      });
      const data = (await res.json()) as { zoomUrl?: string; error?: string };
      if (!res.ok || !data.zoomUrl) {
        throw new Error(data.error || "Unable to open classroom link");
      }
      setZoomUrl(data.zoomUrl);
      window.location.href = data.zoomUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join demo");
      setJoining(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-indigo-950 via-slate-900 to-purple-950 p-4 text-white">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-white/5 p-6 shadow-2xl backdrop-blur">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-500/20 text-indigo-300">
            <GraduationCap className="h-6 w-6" />
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
              Geniplus Kids Academy
            </p>
            <h1 className="text-lg font-bold">Join Live Abacus Demo Class</h1>
          </div>
        </div>

        {zoomUrl ? (
          <div className="space-y-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-center">
            <p className="text-sm text-emerald-200">
              Welcome, <strong>{childName}</strong>! Opening your live Zoom classroom...
            </p>
            <a
              href={zoomUrl}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
            >
              <Video className="h-4 w-4" />
              Tap Here If Zoom Did Not Open
            </a>
          </div>
        ) : (
          <form onSubmit={handleJoin} className="space-y-4">
            <div className="space-y-1.5">
              <label className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <User className="h-3.5 w-3.5 text-indigo-300" />
                Child Name
              </label>
              <input
                type="text"
                required
                value={childName}
                onChange={(e) => setChildName(e.target.value)}
                placeholder="Enter your child's name"
                className="w-full rounded-xl border border-white/15 bg-black/30 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-400 outline-none focus:border-indigo-400"
              />
            </div>

            <div className="space-y-1.5">
              <label className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <Phone className="h-3.5 w-3.5 text-indigo-300" />
                WhatsApp / Phone Number
              </label>
              <input
                type="tel"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="10-digit mobile number"
                className="w-full rounded-xl border border-white/15 bg-black/30 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-400 outline-none focus:border-indigo-400"
              />
            </div>

            {error ? (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
                {error}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={joining}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 py-3.5 text-sm font-semibold text-slate-950 shadow-lg transition hover:bg-emerald-400 disabled:opacity-60"
            >
              {joining ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Video className="h-4 w-4" />
              )}
              {joining ? "Joining Classroom..." : "JOIN LIVE DEMO CLASS"}
            </button>

            <p className="text-center text-xs text-slate-400">
              Parents are welcome to sit beside their child during the live session.
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
