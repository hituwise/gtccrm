'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  IndianRupee,
  Loader2,
  Plus,
  StickyNote,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

interface ContactNoteRow {
  id: string;
  contact_id: string;
  note_text: string;
  created_at: string;
}

interface PaymentPlanRow {
  id: string;
  program: string;
  plan_name: string;
  total_amount: number;
  paid_amount: number;
  currency: string;
  due_date: string | null;
  next_followup_date: string | null;
  status: 'pending' | 'partial' | 'paid' | 'overdue' | 'cancelled';
  notes: string | null;
  created_at: string;
}

interface PaymentTxRow {
  id: string;
  plan_id: string;
  amount: number;
  payment_mode: string;
  reference: string | null;
  notes: string | null;
  paid_at: string;
}

export interface ContactNotesPaymentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contactId: string | null;
  contactName: string;
  defaultProgram?: string;
  initialTab?: 'notes' | 'payment';
  onUpdated?: () => void;
}

const STATUS_BADGE: Record<string, string> = {
  paid: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  partial: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  pending: 'bg-indigo-500/15 text-indigo-400 border-indigo-500/30',
  overdue: 'bg-red-500/15 text-red-400 border-red-500/30',
  cancelled: 'bg-muted text-muted-foreground border-border',
};

export function ContactNotesPaymentDialog({
  open,
  onOpenChange,
  contactId,
  contactName,
  defaultProgram = 'GOC',
  initialTab = 'notes',
  onUpdated,
}: ContactNotesPaymentDialogProps) {
  const [tab, setTab] = useState<'notes' | 'payment'>(initialTab);
  const [loading, setLoading] = useState(false);

  // Notes state (shared with Inbox `contact_notes`)
  const [notes, setNotes] = useState<ContactNoteRow[]>([]);
  const [newNote, setNewNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  // Payment plans state
  const [plans, setPlans] = useState<PaymentPlanRow[]>([]);
  const [transactions, setTransactions] = useState<PaymentTxRow[]>([]);
  const [showNewPlan, setShowNewPlan] = useState(false);
  const [planProgram, setPlanProgram] = useState(defaultProgram);
  const [planName, setPlanName] = useState('Standard Plan');
  const [totalAmount, setTotalAmount] = useState('');
  const [initialPaid, setInitialPaid] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [planNotes, setPlanNotes] = useState('');
  const [creatingPlan, setCreatingPlan] = useState(false);

  // Collect payment state
  const [collectPlanId, setCollectPlanId] = useState<string | null>(null);
  const [collectAmount, setCollectAmount] = useState('');
  const [collectMode, setCollectMode] = useState('UPI');
  const [collectRef, setCollectRef] = useState('');
  const [collecting, setCollecting] = useState(false);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setPlanProgram(defaultProgram);
    }
  }, [open, initialTab, defaultProgram]);

  const loadAll = useCallback(async () => {
    if (!contactId) return;
    setLoading(true);
    try {
      const [nRes, pRes] = await Promise.all([
        fetch(`/api/contact-notes?contact_id=${encodeURIComponent(contactId)}`),
        fetch(`/api/payment-plans?contact_id=${encodeURIComponent(contactId)}`),
      ]);
      const nData = await nRes.json();
      const pData = await pRes.json();
      if (nRes.ok) setNotes(nData.notes ?? []);
      if (pRes.ok) {
        setPlans(pData.plans ?? []);
        setTransactions(pData.transactions ?? []);
        setShowNewPlan((pData.plans ?? []).length === 0);
      }
    } catch {
      toast.error('Failed to load notes & payment plans');
    } finally {
      setLoading(false);
    }
  }, [contactId]);

  useEffect(() => {
    if (open && contactId) {
      void loadAll();
    }
  }, [open, contactId, loadAll]);

  async function handleAddNote(e: React.FormEvent) {
    e.preventDefault();
    if (!contactId || !newNote.trim()) return;
    setSavingNote(true);
    try {
      const res = await fetch('/api/contact-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contact_id: contactId, note_text: newNote.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save note');
      setNotes((prev) => [data.note, ...prev]);
      setNewNote('');
      toast.success('Note saved (synced with Inbox)');
      onUpdated?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save note');
    } finally {
      setSavingNote(false);
    }
  }

  async function handleDeleteNote(id: string) {
    try {
      const res = await fetch(`/api/contact-notes?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Delete failed');
      setNotes((prev) => prev.filter((n) => n.id !== id));
      toast.success('Note deleted');
      onUpdated?.();
    } catch {
      toast.error('Failed to delete note');
    }
  }

  async function handleCreatePlan(e: React.FormEvent) {
    e.preventDefault();
    if (!contactId || !totalAmount) return;
    setCreatingPlan(true);
    try {
      const res = await fetch('/api/payment-plans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contact_id: contactId,
          program: planProgram.trim() || 'GOC',
          plan_name: planName.trim() || 'Standard Plan',
          total_amount: Number(totalAmount),
          paid_amount: initialPaid ? Number(initialPaid) : 0,
          due_date: dueDate || null,
          notes: planNotes.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create plan');
      toast.success('Payment plan created');
      setTotalAmount('');
      setInitialPaid('');
      setDueDate('');
      setPlanNotes('');
      setShowNewPlan(false);
      await loadAll();
      onUpdated?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create plan');
    } finally {
      setCreatingPlan(false);
    }
  }

  async function handleCollectPayment(planId: string) {
    const amt = Number(collectAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      toast.error('Enter a valid collection amount');
      return;
    }
    setCollecting(true);
    try {
      const res = await fetch('/api/payment-plans', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plan_id: planId,
          collect_amount: amt,
          payment_mode: collectMode,
          reference: collectRef.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to record collection');
      toast.success(`Collected ₹${amt.toLocaleString('en-IN')}`);
      setCollectPlanId(null);
      setCollectAmount('');
      setCollectRef('');
      await loadAll();
      onUpdated?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to record collection');
    } finally {
      setCollecting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-base">
            {contactName || 'Contact'} — Notes &amp; Payment Plan
          </DialogTitle>
        </DialogHeader>

        {!contactId ? (
          <p className="text-sm text-muted-foreground py-4">
            This record is not linked to a CRM contact yet. Sync contacts first to add Inbox notes or payment plans.
          </p>
        ) : loading ? (
          <div className="flex justify-center py-8">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <Tabs value={tab} onValueChange={(v) => setTab(v as 'notes' | 'payment')}>
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="notes" className="gap-1.5">
                <StickyNote className="h-3.5 w-3.5" />
                Notes ({notes.length})
              </TabsTrigger>
              <TabsTrigger value="payment" className="gap-1.5">
                <IndianRupee className="h-3.5 w-3.5" />
                Payment Plan ({plans.length})
              </TabsTrigger>
            </TabsList>

            <TabsContent value="notes" className="space-y-4 pt-3">
              <form onSubmit={handleAddNote} className="flex gap-2">
                <Input
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  placeholder="Write a note (visible in Inbox, Webinars & Students)..."
                  className="text-sm"
                />
                <Button type="submit" size="sm" disabled={savingNote || !newNote.trim()}>
                  {savingNote ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save'}
                </Button>
              </form>

              {notes.length === 0 ? (
                <p className="text-xs text-muted-foreground py-2">
                  No notes yet. Any note added here or in Inbox appears in both places.
                </p>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {notes.map((n) => (
                    <div
                      key={n.id}
                      className="flex items-start justify-between gap-2 rounded-md border border-border p-2.5 text-sm"
                    >
                      <div className="space-y-1 min-w-0">
                        <p className="whitespace-pre-wrap break-words text-foreground">
                          {n.note_text}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          {new Date(n.created_at).toLocaleString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                            hour: 'numeric',
                            minute: '2-digit',
                            hour12: true,
                          })}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-red-400 shrink-0"
                        onClick={() => handleDeleteNote(n.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>

            <TabsContent value="payment" className="space-y-4 pt-3">
              {plans.length > 0 && (
                <div className="space-y-3">
                  {plans.map((p) => {
                    const total = Number(p.total_amount);
                    const paid = Number(p.paid_amount);
                    const balance = Math.max(0, total - paid);
                    return (
                      <div
                        key={p.id}
                        className="rounded-lg border border-border p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-sm">{p.plan_name}</span>
                              <Badge variant="outline" className="text-[10px]">
                                {p.program}
                              </Badge>
                            </div>
                            {p.due_date && (
                              <p className="text-[11px] text-muted-foreground">
                                Due: {p.due_date}
                              </p>
                            )}
                          </div>
                          <Badge
                            variant="outline"
                            className={STATUS_BADGE[p.status] || ''}
                          >
                            {p.status}
                          </Badge>
                        </div>

                        <div className="grid grid-cols-3 gap-2 rounded bg-muted/40 p-2 text-xs">
                          <div>
                            <span className="text-muted-foreground block">Total</span>
                            <span className="font-semibold">₹{total.toLocaleString('en-IN')}</span>
                          </div>
                          <div>
                            <span className="text-muted-foreground block">Collected</span>
                            <span className="font-semibold text-emerald-400">
                              ₹{paid.toLocaleString('en-IN')}
                            </span>
                          </div>
                          <div>
                            <span className="text-muted-foreground block">Balance</span>
                            <span className="font-semibold text-amber-400">
                              ₹{balance.toLocaleString('en-IN')}
                            </span>
                          </div>
                        </div>

                        {p.notes && (
                          <p className="text-xs text-muted-foreground">{p.notes}</p>
                        )}

                        {collectPlanId === p.id ? (
                          <div className="space-y-2 rounded border border-border/70 p-2">
                            <div className="grid grid-cols-2 gap-2">
                              <Input
                                type="number"
                                value={collectAmount}
                                onChange={(e) => setCollectAmount(e.target.value)}
                                placeholder="Amount (₹)"
                                className="h-8 text-xs"
                              />
                              <select
                                value={collectMode}
                                onChange={(e) => setCollectMode(e.target.value)}
                                className="flex h-8 rounded-md border border-input bg-background px-2 text-xs"
                              >
                                <option value="UPI">UPI</option>
                                <option value="Bank Transfer">Bank Transfer</option>
                                <option value="Razorpay">Razorpay</option>
                                <option value="Card">Card</option>
                                <option value="Cash">Cash</option>
                              </select>
                            </div>
                            <Input
                              value={collectRef}
                              onChange={(e) => setCollectRef(e.target.value)}
                              placeholder="Transaction ID / Note (optional)"
                              className="h-8 text-xs"
                            />
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs"
                                onClick={() => setCollectPlanId(null)}
                              >
                                Cancel
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                className="h-7 text-xs"
                                disabled={collecting}
                                onClick={() => handleCollectPayment(p.id)}
                              >
                                {collecting ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  'Record Collection'
                                )}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          balance > 0 && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs w-full"
                              onClick={() => {
                                setCollectPlanId(p.id);
                                setCollectAmount(String(balance));
                              }}
                            >
                              <Plus className="h-3 w-3 mr-1" />
                              Collect Payment
                            </Button>
                          )
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {!showNewPlan && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full text-xs"
                  onClick={() => setShowNewPlan(true)}
                >
                  <Plus className="h-3.5 w-3.5 mr-1" />
                  Add Another Payment Plan
                </Button>
              )}

              {showNewPlan && (
                <form
                  onSubmit={handleCreatePlan}
                  className="space-y-2.5 rounded-lg border border-border p-3"
                >
                  <p className="text-xs font-medium">New Payment Plan</p>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label className="text-[11px]">Program</Label>
                      <Input
                        value={planProgram}
                        onChange={(e) => setPlanProgram(e.target.value)}
                        placeholder="GOC / GTC / Course"
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[11px]">Plan Name</Label>
                      <Input
                        value={planName}
                        onChange={(e) => setPlanName(e.target.value)}
                        placeholder="Full Fee / 2-Part"
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[11px]">Total Amount (₹)</Label>
                      <Input
                        type="number"
                        required
                        value={totalAmount}
                        onChange={(e) => setTotalAmount(e.target.value)}
                        placeholder="9999"
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[11px]">Paid Now (₹)</Label>
                      <Input
                        type="number"
                        value={initialPaid}
                        onChange={(e) => setInitialPaid(e.target.value)}
                        placeholder="0"
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label className="text-[11px]">Due Date</Label>
                      <Input
                        type="date"
                        value={dueDate}
                        onChange={(e) => setDueDate(e.target.value)}
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[11px]">Notes</Label>
                      <Input
                        value={planNotes}
                        onChange={(e) => setPlanNotes(e.target.value)}
                        placeholder="Installment details"
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    {plans.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs"
                        onClick={() => setShowNewPlan(false)}
                      >
                        Cancel
                      </Button>
                    )}
                    <Button type="submit" size="sm" className="h-7 text-xs" disabled={creatingPlan}>
                      {creatingPlan ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Save Plan'}
                    </Button>
                  </div>
                </form>
              )}

              {transactions.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    Collection History
                  </p>
                  {transactions.map((tx) => (
                    <div
                      key={tx.id}
                      className="flex items-center justify-between rounded border border-border/60 px-2.5 py-1.5 text-xs"
                    >
                      <div>
                        <span className="font-medium text-emerald-400">
                          ₹{Number(tx.amount).toLocaleString('en-IN')}
                        </span>{' '}
                        <span className="text-muted-foreground">· {tx.payment_mode}</span>
                        {tx.reference && (
                          <span className="text-muted-foreground"> ({tx.reference})</span>
                        )}
                      </div>
                      <span className="text-[11px] text-muted-foreground">
                        {new Date(tx.paid_at).toLocaleDateString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                        })}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}
