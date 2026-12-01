"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Loader2, Mail, Send, X } from "lucide-react";
import { toast } from "sonner";

import { cn, formatDateTime } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { SECTION_HEADING } from "@/components/sales/next-steps";

/**
 * Gmail block inside a lead or deal panel. Fetches threads matching the
 * person's email from the signed-in user's own Gmail, shows them, and lets
 * the user open one and reply. All API calls go to /api/gmail/threads,
 * /api/gmail/threads/[id], and /api/gmail/threads/[id]/reply, which do the
 * rate-limiting + auditing server-side.
 *
 * Pure UI / state machine — no business logic. Access control sits on the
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
    // eslint-disable-next-line react-hooks/set-state-in-effect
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
        <Body
          state={state}
          email={email}
          personName={personName}
          openThreadId={openThreadId}
          setOpenThreadId={setOpenThreadId}
        />
      </div>
    </section>
  );
}

function Body({
  state,
  email,
  personName,
  openThreadId,
  setOpenThreadId,
}: {
  state: ListState;
  email: string | null;
  personName: string | null;
  openThreadId: string | null;
  setOpenThreadId: (id: string | null) => void;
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
          Connect your Gmail to see and reply to email threads with this lead right here.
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
    return (
      <p className="m-0 px-3 py-4 text-destructive">
        {state.message}
      </p>
    );
  }

  if (state.threads.length === 0) {
    return (
      <p className="m-0 px-3 py-4 text-muted-foreground">
        No Gmail threads with this address yet.
        {email ? " Once they reply, the thread will show up here." : ""}
      </p>
    );
  }

  return (
    <ul className="m-0 list-none divide-y p-0">
      {state.threads.map((t) => (
        <ThreadRow
          key={t.id}
          summary={t}
          open={openThreadId === t.id}
          onToggle={() => setOpenThreadId(openThreadId === t.id ? null : t.id)}
          replyTo={email ?? ""}
        />
      ))}
    </ul>
  );
}

function ThreadRow({
  summary,
  open,
  onToggle,
  replyTo,
}: {
  summary: ThreadSummary;
  open: boolean;
  onToggle: () => void;
  replyTo: string;
}) {
  return (
    <li className="m-0 p-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(
          "flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none pointer-coarse:min-h-10",
          summary.unread ? "font-medium" : ""
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            summary.unread ? "bg-primary" : "bg-transparent"
          )}
        />
        <span className="min-w-0 flex-1 truncate">
          <span className="truncate text-foreground">{formatAddress(summary.lastFrom)}</span>
          <span className="truncate text-muted-foreground"> · {summary.subject || "(no subject)"}</span>
        </span>
        {summary.messageCount > 1 ? (
          <span className="shrink-0 rounded-full border bg-muted/60 px-1.5 text-[11px] text-muted-foreground">
            {summary.messageCount}
          </span>
        ) : null}
        <span className="shrink-0 text-[11.5px] text-muted-foreground">
          {summary.lastMessageAt ? formatDateTime(new Date(summary.lastMessageAt)) : ""}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open ? "rotate-180" : "")}
        />
      </button>
      {open ? <ThreadBody threadId={summary.id} replyTo={replyTo} /> : null}
    </li>
  );
}

type DetailState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; detail: ThreadDetail };

function ThreadBody({ threadId, replyTo }: { threadId: string; replyTo: string }) {
  const [state, setState] = useState<DetailState>({ kind: "loading" });
  const latestLoad = useRef(0);

  useEffect(() => {
    const ticket = ++latestLoad.current;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState({ kind: "loading" });
    void fetch(`/api/gmail/threads/${encodeURIComponent(threadId)}`, { cache: "no-store" })
      .then(async (res) => {
        if (ticket !== latestLoad.current) return;
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          setState({ kind: "error", message: body?.error ?? "Couldn't load that thread." });
          return;
        }
        const body = (await res.json()) as { thread: ThreadDetail };
        setState({ kind: "ready", detail: body.thread });
      })
      .catch((err: unknown) => {
        if (ticket !== latestLoad.current) return;
        setState({
          kind: "error",
          message: err instanceof Error ? err.message : "Couldn't load that thread.",
        });
      });
  }, [threadId]);

  if (state.kind === "loading") {
    return (
      <div className="border-t bg-muted/30 px-3 py-3" aria-busy="true">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="mt-2 h-4 w-4/5" />
        <Skeleton className="mt-2 h-4 w-3/5" />
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <p className="m-0 border-t bg-muted/30 px-3 py-3 text-destructive">{state.message}</p>
    );
  }

  const detail = state.detail;
  const lastMessage = detail.messages[detail.messages.length - 1];
  return (
    <div className="border-t bg-muted/30">
      <ul className="m-0 list-none divide-y p-0">
        {detail.messages.map((m) => (
          <li key={m.id} className="m-0 px-3 py-2.5">
            <div className="flex items-baseline justify-between gap-2 text-[12px]">
              <span className="min-w-0 truncate font-semibold text-foreground">{m.from}</span>
              <span className="shrink-0 text-muted-foreground">
                {m.date ? formatDateTime(new Date(m.date)) : ""}
              </span>
            </div>
            <p className="m-0 mt-1 whitespace-pre-wrap text-[13px] text-foreground/90">{m.bodyText}</p>
          </li>
        ))}
      </ul>
      {lastMessage ? (
        <ReplyForm
          threadId={detail.id}
          to={replyTo}
          subject={buildReplySubject(detail.subject)}
          inReplyTo={lastMessage.messageIdHeader}
          references={lastMessage.referencesHeader}
        />
      ) : null}
    </div>
  );
}

function ReplyForm({
  threadId,
  to,
  subject,
  inReplyTo,
  references,
}: {
  threadId: string;
  to: string;
  subject: string;
  inReplyTo: string | null;
  references: string | null;
}) {
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const id = useId();

  async function handleSend() {
    const trimmed = body.trim();
    if (!trimmed) return;
    setSending(true);
    try {
      const res = await fetch(`/api/gmail/threads/${encodeURIComponent(threadId)}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to,
          subject,
          bodyText: trimmed,
          inReplyTo,
          references,
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(data?.error ?? "Couldn't send that reply.");
        return;
      }
      toast.success("Reply sent from your Gmail.");
      setBody("");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="border-t bg-background px-3 py-3">
      <label htmlFor={`${id}-body`} className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        Reply to {to}
      </label>
      <textarea
        id={`${id}-body`}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        placeholder="Write your reply…"
        rows={4}
        maxLength={50_000}
        className="block w-full resize-y rounded-md border bg-background px-2.5 py-2 text-[13px] leading-snug outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
      />
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="m-0 text-[11.5px] text-muted-foreground">
          Sends from your Gmail — lands in your Sent folder and threads correctly.
        </p>
        <div className="flex gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setBody("")}
            disabled={sending || !body}
            className="pointer-coarse:min-h-10"
          >
            <X aria-hidden="true" className="size-3.5" />
            Clear
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => void handleSend()}
            disabled={sending || body.trim().length === 0}
            className="pointer-coarse:min-h-10"
          >
            {sending ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : <Send aria-hidden="true" className="size-3.5" />}
            Send reply
          </Button>
        </div>
      </div>
    </div>
  );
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
