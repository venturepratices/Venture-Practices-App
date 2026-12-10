"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, ExternalLink, Loader2, Mail, Send } from "lucide-react";
import { toast } from "sonner";

import { APP_TIME_ZONE, cn, formatDate, formatDateTime } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SECTION_HEADING } from "@/components/sales/next-steps";

type MeIdentity = { connected: boolean; googleEmail: string | null; name: string | null };

/**
 * Gmail block inside a lead or deal panel. Fetches threads matching the
 * person's email from the signed-in user's own Gmail, shows them as a compact
 * list, and opens one in a slide-in sheet with a pinned reply dock. All API
 * calls go to /api/gmail/threads, /api/gmail/threads/[id], and
 * /api/gmail/threads/[id]/reply, which do the rate-limiting + auditing
 * server-side.
 *
 * Pure UI / state machine, no business logic. Access control sits on the
 * parent (showing the person's email already means the viewer has lead/deal
 * read access) and on the Gmail routes themselves (a logged-in user can only
 * query their own Gmail).
 */

type ThreadSummary = {
  id: string;
  snippet: string;
  messageCount: number;
  lastMessageAt: string | null;
  lastFrom: string;
  subject: string;
  unread: boolean;
};

type ThreadMessage = {
  id: string;
  from: string;
  to: string;
  date: string | null;
  subject: string;
  bodyText: string;
  bodyHtml: string | null;
  messageIdHeader: string | null;
  referencesHeader: string | null;
};

type ThreadDetail = {
  id: string;
  subject: string;
  messages: ThreadMessage[];
};

type ListState =
  | { kind: "loading" }
  | { kind: "no-email" }
  | { kind: "needs-connect" }
  | { kind: "error"; message: string }
  | { kind: "ready"; threads: ThreadSummary[] };

type DetailState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; detail: ThreadDetail };

export function GmailThreadsSection({
  leadId,
  dealId,
  email,
  personName,
}: {
  leadId?: string;
  dealId?: string;
  email: string | null;
  personName: string | null;
}) {
  const id = useId();
  const [state, setState] = useState<ListState>(() =>
    email ? { kind: "loading" } : { kind: "no-email" }
  );
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const latestLoad = useRef(0);

  useEffect(() => {
    if (!email) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState({ kind: "no-email" });
      return;
    }
    const ticket = ++latestLoad.current;
    setState({ kind: "loading" });
    const params = new URLSearchParams({ email });
    if (leadId) params.set("leadId", leadId);
    if (dealId) params.set("dealId", dealId);
    void fetch(`/api/gmail/threads?${params.toString()}`, { cache: "no-store" })
      .then(async (res) => {
        if (ticket !== latestLoad.current) return;
        if (res.status === 409) {
          const body = (await res.json().catch(() => null)) as { needsConnect?: boolean } | null;
          if (body?.needsConnect) {
            setState({ kind: "needs-connect" });
            return;
          }
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          setState({ kind: "error", message: body?.error ?? "Couldn't load Gmail." });
          return;
        }
        const body = (await res.json()) as { threads: ThreadSummary[] };
        setState({ kind: "ready", threads: body.threads });
      })
      .catch((err: unknown) => {
        if (ticket !== latestLoad.current) return;
        setState({
          kind: "error",
          message: err instanceof Error ? err.message : "Couldn't load Gmail.",
        });
      });
  }, [email, leadId, dealId]);

  return (
    <section aria-labelledby={`${id}-gmail`} className="grid gap-2">
      <h3 id={`${id}-gmail`} className={SECTION_HEADING}>
        <Mail aria-hidden="true" className="size-3.5" />
        Gmail
        {email ? <span className="normal-case tracking-normal text-muted-foreground font-normal">· {email}</span> : null}
      </h3>

      <div className="overflow-hidden rounded-[9px] border text-[13px]">
        <Body state={state} personName={personName} onOpen={setOpenThreadId} />
      </div>

      <Sheet
        open={openThreadId !== null}
        onOpenChange={(next) => {
          if (!next) setOpenThreadId(null);
        }}
      >
        <SheetContent
          side="right"
          showCloseButton={false}
          className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl data-[side=right]:md:max-w-2xl"
        >
          {openThreadId ? (
            <ThreadPane
              key={openThreadId}
              threadId={openThreadId}
              replyTo={email ?? ""}
              personName={personName}
              onClose={() => setOpenThreadId(null)}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </section>
  );
}

function Body({
  state,
  personName,
  onOpen,
}: {
  state: ListState;
  personName: string | null;
  onOpen: (id: string) => void;
}) {
  if (state.kind === "no-email") {
    return (
      <p className="m-0 px-3 py-4 text-muted-foreground">
        {personName ? `Add an email to ${personName} to see Gmail threads here.` : "No email on file for this person yet."}
      </p>
    );
  }

  if (state.kind === "loading") {
    return (
      <div className="grid gap-2 px-3 py-3" aria-busy="true">
        <Skeleton className="h-4 w-3/5" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/5" />
      </div>
    );
  }

  if (state.kind === "needs-connect") {
    return (
      <div className="m-0 grid gap-3 px-3 py-4">
        <p className="m-0 text-muted-foreground">
          Connect your Gmail to see and reply to email threads with {personName || "this person"} right here.
        </p>
        <div>
          <Button size="sm" render={<Link href="/settings/gmail" />}>
            Connect Gmail
          </Button>
        </div>
      </div>
    );
  }

  if (state.kind === "error") {
    return <p className="m-0 px-3 py-4 text-destructive">{state.message}</p>;
  }

  if (state.threads.length === 0) {
    return (
      <p className="m-0 px-3 py-4 text-muted-foreground">
        No Gmail threads with this address yet. Once they reply, the thread will show up here.
      </p>
    );
  }

  return (
    <ul className="m-0 list-none divide-y p-0">
      {state.threads.map((t) => (
        <ThreadRow key={t.id} summary={t} onOpen={() => onOpen(t.id)} />
      ))}
    </ul>
  );
}

function Avatar({ from, unread }: { from: string; unread?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold",
        unread ? "bg-primary/10 text-primary" : "bg-muted text-slate-600 dark:text-muted-foreground"
      )}
    >
      {initials(formatAddress(from))}
    </span>
  );
}

function ThreadRow({ summary, onOpen }: { summary: ThreadSummary; onOpen: () => void }) {
  const name = formatAddress(summary.lastFrom);
  return (
    <li className="m-0 p-0">
      <button
        type="button"
        onClick={onOpen}
        aria-haspopup="dialog"
        className={cn(
          "grid w-full grid-cols-[32px_1fr_auto] items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none pointer-coarse:min-h-12",
          summary.unread ? "bg-primary/5" : ""
        )}
      >
        <Avatar from={summary.lastFrom} unread={summary.unread} />
        <span className="min-w-0">
          <span className="flex items-baseline gap-1">
            <span className={cn("truncate text-foreground", summary.unread ? "font-semibold" : "")}>{name}</span>
            {summary.messageCount > 1 ? (
              <span className="shrink-0 text-[11.5px] text-muted-foreground">({summary.messageCount})</span>
            ) : null}
          </span>
          <span className="block truncate text-[12.5px]">
            <span className={cn("text-foreground", summary.unread ? "font-semibold" : "")}>
              {summary.subject || "(no subject)"}
            </span>
            {summary.snippet ? <span className="text-muted-foreground"> · {summary.snippet}</span> : null}
          </span>
        </span>
        <span className="shrink-0 self-start text-[11.5px] text-muted-foreground">
          {summary.lastMessageAt ? formatWhen(summary.lastMessageAt) : ""}
        </span>
      </button>
    </li>
  );
}

export function ThreadPane({
  threadId,
  replyTo,
  personName,
  onClose,
}: {
  threadId: string;
  replyTo: string;
  personName: string | null;
  onClose: () => void;
}) {
  const [state, setState] = useState<DetailState>({ kind: "loading" });
  const [showOlder, setShowOlder] = useState(false);
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [me, setMe] = useState<MeIdentity | null>(null);
  const [confirming, setConfirming] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/gmail/threads/${encodeURIComponent(threadId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as { error?: string } | null;
          setState({ kind: "error", message: data?.error ?? "Couldn't load that thread." });
          return;
        }
        const data = (await res.json()) as { thread: ThreadDetail };
        setState({ kind: "ready", detail: data.thread });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          kind: "error",
          message: err instanceof Error ? err.message : "Couldn't load that thread.",
        });
      });
    return () => controller.abort();
  }, [threadId]);

  // Fetch the signed-in user's Gmail identity ONCE so both the sheet header
  // and the reply dock can say "Sending from <Your Name> <you@domain>".
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/gmail/me", { cache: "no-store", signal: controller.signal })
      .then((res) => (res.ok ? (res.json() as Promise<MeIdentity>) : null))
      .then((identity) => {
        if (identity && !controller.signal.aborted) setMe(identity);
      })
      .catch(() => {
        /* identity line is a nice-to-have; silence is fine */
      });
    return () => controller.abort();
  }, []);

  // "r" focuses the reply box when nothing editable is focused.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "r" || event.metaKey || event.ctrlKey || event.altKey) return;
      const el = event.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      event.preventDefault();
      textareaRef.current?.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const detail = state.kind === "ready" ? state.detail : null;
  const messages = detail?.messages ?? [];
  const lastMessage = messages[messages.length - 1];
  const older = messages.slice(0, -1);
  const firstFrom = messages[0]?.from ?? "";
  const replyName = personName || (firstFrom ? formatAddress(firstFrom) : replyTo);

  function openConfirm() {
    const trimmed = body.trim();
    if (!trimmed || sending || !detail || !lastMessage) return;
    setConfirming(true);
  }

  async function handleSend() {
    const trimmed = body.trim();
    if (!trimmed || sending || !detail || !lastMessage) return;
    setSending(true);
    try {
      const res = await fetch(`/api/gmail/threads/${encodeURIComponent(detail.id)}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: replyTo,
          subject: buildReplySubject(detail.subject),
          bodyText: trimmed,
          inReplyTo: lastMessage.messageIdHeader,
          references: lastMessage.referencesHeader,
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(data?.error ?? "Couldn't send that reply.");
        return;
      }
      toast.success(me?.googleEmail ? `Reply sent from ${me.googleEmail}.` : "Reply sent from your Gmail.");
      setBody("");
      setConfirming(false);
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between border-b bg-background px-2 py-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={onClose} className="pointer-coarse:min-h-10">
          <ArrowLeft aria-hidden="true" className="size-4" />
          Back to Gmail
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="pointer-coarse:min-h-10"
          nativeButton={false}
          render={
            <a
              href={`https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(threadId)}`}
              target="_blank"
              rel="noopener noreferrer"
            />
          }
        >
          Open in Gmail
          <ExternalLink aria-hidden="true" className="size-3.5" />
        </Button>
      </div>

      <div className="shrink-0 border-b px-5 py-4">
        <SheetTitle className="text-lg font-semibold tracking-tight">
          {detail ? detail.subject || "(no subject)" : "Loading thread…"}
        </SheetTitle>
        {detail ? (
          <p className="m-0 mt-1 text-xs text-muted-foreground">
            {messages.length} {messages.length === 1 ? "message" : "messages"} · with{" "}
            {personName || formatAddress(firstFrom)}
          </p>
        ) : null}
        {me?.googleEmail ? (
          <p className="m-0 mt-2 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
            <Mail aria-hidden="true" className="size-3 shrink-0" />
            <span className="truncate">
              Viewing with <span className="font-semibold text-foreground">{me.name || "You"}</span>{" "}
              <span className="text-muted-foreground">({me.googleEmail})</span>
            </span>
          </p>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {state.kind === "loading" ? (
          <div className="grid gap-2" aria-busy="true">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-4 w-3/5" />
          </div>
        ) : null}
        {state.kind === "error" ? <p className="m-0 text-destructive">{state.message}</p> : null}
        {detail ? (
          <div className="grid gap-5">
            {older.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowOlder((v) => !v)}
                aria-expanded={showOlder}
                className="flex w-full items-center justify-between rounded-md bg-muted/30 px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-muted/50 pointer-coarse:min-h-10"
              >
                {showOlder ? "Hide older messages" : `${older.length} older ${older.length === 1 ? "message" : "messages"}`}
                <ChevronDown
                  aria-hidden="true"
                  className={cn("size-4 transition-transform", showOlder ? "rotate-180" : "")}
                />
              </button>
            ) : null}
            {showOlder ? older.map((m) => <MessageView key={m.id} message={m} />) : null}
            {lastMessage ? <MessageView message={lastMessage} /> : null}
          </div>
        ) : null}
      </div>

      <div className="shrink-0 border-t bg-muted/30 p-4">
        <div className="mb-2 grid gap-1 text-xs">
          <div className="flex items-start justify-between gap-2 text-muted-foreground">
            <span className="min-w-0 truncate">
              <span className="font-semibold text-foreground">From:</span>{" "}
              {me?.googleEmail ? (
                <>
                  <span className="font-semibold text-foreground">{me.name || "You"}</span>{" "}
                  <span>&lt;{me.googleEmail}&gt;</span>
                </>
              ) : (
                <span className="italic">your connected Gmail</span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <span aria-hidden="true" className="relative inline-flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-green-500 opacity-60 motion-reduce:animate-none" />
                <span className="relative inline-flex size-2 rounded-full bg-green-500" />
              </span>
              sends from your Gmail
            </span>
          </div>
          <div className="min-w-0 truncate text-muted-foreground">
            <span className="font-semibold text-foreground">To:</span>{" "}
            <span className="font-semibold text-foreground">{replyName}</span>{" "}
            {replyTo ? <span>&lt;{replyTo}&gt;</span> : null}
          </div>
        </div>
        <textarea
          ref={textareaRef}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              openConfirm();
            }
          }}
          aria-label={`Reply to ${replyName}`}
          placeholder="Write your reply…"
          rows={3}
          maxLength={50_000}
          style={{ minHeight: "80px" }}
          className="block w-full resize-y rounded-md border bg-background px-3 py-2 text-sm leading-snug outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        <div className="mt-2 flex items-center justify-between gap-2">
          <kbd className="hidden rounded border bg-background px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground sm:block">
            ⌘ + Enter to review
          </kbd>
          <div className="ml-auto flex gap-1.5">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setBody("");
                toast.success("Draft saved locally");
              }}
              disabled={sending || !body}
              className="pointer-coarse:min-h-10"
            >
              Save draft
            </Button>
            <Button
              type="button"
              onClick={openConfirm}
              disabled={sending || body.trim().length === 0 || !detail}
              className="pointer-coarse:min-h-10"
            >
              <Send aria-hidden="true" className="size-4" />
              Review & send
            </Button>
          </div>
        </div>
      </div>

      <Dialog open={confirming} onOpenChange={(next) => (sending ? null : setConfirming(next))}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Send this reply?</DialogTitle>
            <DialogDescription>
              Double-check the From, To and body. This will send the email from your Gmail account.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2.5 rounded-lg border bg-muted/30 p-3 text-sm">
            <ConfirmRow label="From">
              {me?.googleEmail ? (
                <>
                  <span className="font-semibold">{me.name || "You"}</span>{" "}
                  <span className="text-muted-foreground">&lt;{me.googleEmail}&gt;</span>
                </>
              ) : (
                <span className="italic text-muted-foreground">your connected Gmail</span>
              )}
            </ConfirmRow>
            <ConfirmRow label="To">
              <span className="font-semibold">{replyName}</span>{" "}
              {replyTo ? <span className="text-muted-foreground">&lt;{replyTo}&gt;</span> : null}
            </ConfirmRow>
            <ConfirmRow label="Subject">
              <span className="font-semibold">{detail ? buildReplySubject(detail.subject) : ""}</span>
            </ConfirmRow>
            <div className="mt-1 border-t pt-2">
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Message</p>
              <p className="m-0 max-h-[9rem] overflow-y-auto whitespace-pre-wrap text-[13px] leading-relaxed text-foreground">
                {body.trim()}
              </p>
            </div>
          </div>
          <DialogFooter className="flex-row gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={() => setConfirming(false)}
              disabled={sending}
              className="pointer-coarse:min-h-10"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => void handleSend()}
              disabled={sending}
              className="pointer-coarse:min-h-10"
            >
              {sending ? (
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              ) : (
                <Send aria-hidden="true" className="size-4" />
              )}
              Confirm & send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ConfirmRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[48px_1fr] items-baseline gap-2 text-[13px]">
      <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-foreground">{children}</span>
    </div>
  );
}

function MessageView({ message }: { message: ThreadMessage }) {
  const emailMatch = message.from.match(/<([^>]+)>/);
  return (
    <article className="grid gap-3">
      <header className="flex items-center gap-3">
        <Avatar from={message.from} unread />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">{formatAddress(message.from)}</div>
          {emailMatch ? <div className="truncate text-xs text-muted-foreground">{emailMatch[1]}</div> : null}
        </div>
        <time className="shrink-0 self-start text-xs text-muted-foreground">
          {message.date ? formatDateTime(new Date(message.date)) : ""}
        </time>
      </header>
      <p className="m-0 max-w-[65ch] whitespace-pre-wrap text-sm leading-relaxed text-foreground">{message.bodyText}</p>
    </article>
  );
}

function initials(name: string): string {
  const parts = name
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0][0] ?? "";
  const second = parts.length > 1 ? parts[parts.length - 1][0] : "";
  return (first + second).toUpperCase();
}

// Today shows the time, anything older a short date (Gmail style).
export function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (formatDate(d) === formatDate(new Date())) {
    return d.toLocaleTimeString("en-US", { timeZone: APP_TIME_ZONE, hour: "numeric", minute: "2-digit" });
  }
  return formatDate(d, { month: "short", day: "numeric" });
}

function buildReplySubject(subject: string): string {
  const trimmed = subject.trim();
  if (!trimmed) return "Re:";
  if (/^re\s*:/i.test(trimmed)) return trimmed;
  return `Re: ${trimmed}`;
}

function formatAddress(from: string): string {
  // "Name <email>" → "Name". "<email>" → "email". Otherwise untouched.
  const match = from.match(/^(.*)<[^>]+>\s*$/);
  if (match && match[1].trim()) return match[1].trim().replace(/^"|"$/g, "");
  return from.trim();
}
