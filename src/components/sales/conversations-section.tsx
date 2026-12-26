"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Mail, MessageSquare, MessagesSquare } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { SECTION_HEADING } from "@/components/sales/next-steps";
import { ThreadPane, formatWhen } from "@/components/sales/gmail-threads-section";
import { MUTED_TONE } from "@/components/sales/sales-pills";
import type {
  ConversationChannel,
  ConversationDirection,
  ConversationItem,
} from "@/lib/sales/conversations-merge";

/**
 * Unified Conversations tab inside the deal panel: email (from the signed-in
 * user's Gmail) + SMS (from HighLevel via ConversationMessage cache) in one
 * chronological feed. Polls /api/deals/[dealId]/conversations every 12 s while
 * the browser tab is on screen and shows a Live indicator; newly arrived rows flash briefly. Phase 1:
 * clicking an email row opens the existing Gmail ThreadPane sheet; SMS rows
 * expand inline with the full body + an "Open in HighLevel" link.
 */

type Fetched = {
  items: ConversationItem[];
  latestAt: string | null;
  unchanged: boolean;
  gmailWarning: string | null;
  gmailNeedsConnect: boolean;
};

type Filter = "all" | "email" | "sms" | "unread";

const POLL_MS = 12_000;
const JUST_IN_MS = 10_000;

/**
 * Calls `poll` every `intervalMs` while the browser tab is on screen, and once
 * right away when the person comes back to it. Each poll costs up to 26 Gmail
 * requests, so a deal left open in a background tab must not keep asking.
 * Returns the function that stops it.
 */
export function pollWhileVisible(poll: () => void, intervalMs: number): () => void {
  const pollIfVisible = () => {
    if (document.visibilityState === "visible") poll();
  };
  const timer = setInterval(pollIfVisible, intervalMs);
  document.addEventListener("visibilitychange", pollIfVisible);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", pollIfVisible);
  };
}

export function ConversationsSection({
  dealId,
  personEmail,
  personName,
}: {
  dealId: string;
  personEmail: string | null;
  personName: string | null;
}) {
  const id = useId();
  const [items, setItems] = useState<ConversationItem[]>([]);
  const [latestAt, setLatestAt] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [gmailNeedsConnect, setGmailNeedsConnect] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [expandedSmsId, setExpandedSmsId] = useState<string | null>(null);
  const [justInIds, setJustInIds] = useState<Set<string>>(() => new Set());
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const latestLoad = useRef(0);
  const prevIdsRef = useRef<Set<string>>(new Set());

  // Fetch once, then poll with ?since=<latestAt> to short-circuit when nothing
  // is newer. A short retry delay backs off errors.
  useEffect(() => {
    let cancelled = false;

    async function run(sinceOverride?: string | null) {
      const ticket = ++latestLoad.current;
      try {
        const qs = new URLSearchParams();
        const since = sinceOverride === undefined ? latestAt : sinceOverride;
        if (since) qs.set("since", since);
        const res = await fetch(`/api/deals/${dealId}/conversations${qs.toString() ? `?${qs.toString()}` : ""}`, {
          cache: "no-store",
        });
        if (cancelled || ticket !== latestLoad.current) return;
        if (!res.ok) {
          setStatus("error");
          setError(`Couldn't load conversations (HTTP ${res.status}).`);
          return;
        }
        const body = (await res.json()) as Fetched;
        setLastUpdatedAt(Date.now());
        setGmailNeedsConnect(body.gmailNeedsConnect);
        if (body.unchanged) {
          setStatus("ready");
          return;
        }
        // Compare against the previous id set to flash new rows.
        const prev = prevIdsRef.current;
        const fresh = body.items.filter((it) => !prev.has(it.id)).map((it) => it.id);
        prevIdsRef.current = new Set(body.items.map((it) => it.id));
        setItems(body.items);
        setLatestAt(body.latestAt);
        setStatus("ready");
        if (prev.size > 0 && fresh.length > 0) {
          setJustInIds((current) => {
            const next = new Set(current);
            for (const freshId of fresh) next.add(freshId);
            return next;
          });
          // Clear just-in flags after the animation window.
          setTimeout(() => {
            if (cancelled) return;
            setJustInIds((current) => {
              const next = new Set(current);
              for (const freshId of fresh) next.delete(freshId);
              return next;
            });
          }, JUST_IN_MS);
        }
      } catch (err) {
        if (cancelled || ticket !== latestLoad.current) return;
        setStatus("error");
        setError(err instanceof Error ? err.message : "Couldn't load conversations.");
      }
    }

    // Initial load from scratch (no since).
    void run(null);
    const stopPolling = pollWhileVisible(() => void run(), POLL_MS);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [dealId, latestAt]);

  const counts = useMemo(() => {
    const result = { all: items.length, email: 0, sms: 0, unread: 0 };
    for (const it of items) {
      if (it.channel === "email") result.email += 1;
      else result.sms += 1;
      if (it.unread) result.unread += 1;
    }
    return result;
  }, [items]);

  const visible = useMemo(() => {
    if (filter === "all") return items;
    if (filter === "unread") return items.filter((it) => it.unread);
    return items.filter((it) => it.channel === filter);
  }, [items, filter]);

  const grouped = useMemo(() => groupByDay(visible), [visible]);

  return (
    <section aria-labelledby={`${id}-conversations`} className="grid gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 id={`${id}-conversations`} className={SECTION_HEADING}>
          <MessagesSquare aria-hidden="true" className="size-3.5" />
          Conversations
          {counts.all > 0 ? (
            <span className="normal-case tracking-normal text-muted-foreground font-normal">· {counts.all}</span>
          ) : null}
        </h3>
        <LiveIndicator status={status} lastUpdatedAt={lastUpdatedAt} />
      </div>

      {/* Filter chips */}
      <div className="flex gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="Filter conversations">
        <Chip onClick={() => setFilter("all")} active={filter === "all"} count={counts.all}>All</Chip>
        <Chip onClick={() => setFilter("email")} active={filter === "email"} count={counts.email} icon={<Mail className="size-3" />}>Email</Chip>
        <Chip onClick={() => setFilter("sms")} active={filter === "sms"} count={counts.sms} icon={<MessageSquare className="size-3" />}>SMS</Chip>
        <Chip onClick={() => setFilter("unread")} active={filter === "unread"} count={counts.unread}>Unread</Chip>
      </div>

      <div className="overflow-hidden rounded-[9px] border text-[13px]">
        <Body
          status={status}
          error={error}
          items={visible}
          grouped={grouped}
          personName={personName}
          personEmail={personEmail}
          gmailNeedsConnect={gmailNeedsConnect}
          justInIds={justInIds}
          expandedSmsId={expandedSmsId}
          onOpenEmail={(threadId) => setOpenThreadId(threadId)}
          onToggleSms={(itemId) => setExpandedSmsId((prev) => (prev === itemId ? null : itemId))}
        />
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
              replyTo={personEmail ?? ""}
              personName={personName}
              onClose={() => setOpenThreadId(null)}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </section>
  );
}

function LiveIndicator({ status, lastUpdatedAt }: { status: "loading" | "ready" | "error"; lastUpdatedAt: number | null }) {
  // A pure "now" state the effect ticks every second, so render stays pure.
  const [nowMs, setNowMs] = useState<number | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const agoSeconds = lastUpdatedAt !== null && nowMs !== null ? Math.max(0, Math.round((nowMs - lastUpdatedAt) / 1000)) : null;

  if (status === "error") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-destructive/30 bg-destructive/5 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-destructive">
        <span className="size-1.5 rounded-full bg-destructive" aria-hidden="true" />
        Offline
      </span>
    );
  }
  return (
    <span
      aria-live="polite"
      className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400"
    >
      <span className="relative inline-flex size-1.5">
        <span className="absolute inset-0 rounded-full bg-emerald-500 opacity-70 motion-safe:animate-ping" aria-hidden="true" />
        <span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
      </span>
      Live
      {agoSeconds !== null ? (
        <span className="ml-0.5 font-normal normal-case tracking-normal opacity-80">· {agoLabel(agoSeconds)}</span>
      ) : null}
    </span>
  );
}

function Chip({ active, count, icon, children, onClick }: { active: boolean; count: number; icon?: React.ReactNode; children: React.ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors pointer-coarse:min-h-8",
        active
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-background text-muted-foreground hover:bg-muted"
      )}
    >
      {icon}
      {children}
      {count > 0 ? (
        <span className={cn("ml-0.5 text-[10px] font-semibold", active ? "opacity-90" : "opacity-70")}>{count}</span>
      ) : null}
    </button>
  );
}

/** Exported so tests can render each state without a browser. */
export function Body({
  status,
  error,
  items,
  grouped,
  personName,
  personEmail,
  gmailNeedsConnect,
  justInIds,
  expandedSmsId,
  onOpenEmail,
  onToggleSms,
}: {
  status: "loading" | "ready" | "error";
  error: string | null;
  items: ConversationItem[];
  grouped: Array<{ label: string; items: ConversationItem[] }>;
  personName: string | null;
  personEmail: string | null;
  gmailNeedsConnect: boolean;
  justInIds: Set<string>;
  expandedSmsId: string | null;
  onOpenEmail: (threadId: string) => void;
  onToggleSms: (itemId: string) => void;
}) {
  if (status === "loading" && items.length === 0) {
    return (
      <div className="grid gap-2 px-3 py-3" aria-busy="true">
        <Skeleton className="h-4 w-3/5" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/5" />
      </div>
    );
  }
  if (status === "error" && items.length === 0) {
    return <p className="m-0 px-3 py-4 text-destructive">{error ?? "Couldn't load conversations."}</p>;
  }
  if (items.length === 0) {
    return (
      <div className="m-0 grid gap-2 px-3 py-4">
        <p className="m-0 text-muted-foreground">
          No conversations with {personName || "this contact"} yet. Email or SMS activity will show up here as it happens.
        </p>
        {gmailNeedsConnect ? (
          <div>
            <Button size="sm" render={<Link href="/settings/gmail" />}>
              Connect Gmail to see email
            </Button>
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <>
      {/* A list of texts looks complete, so say when email is missing from it. */}
      {gmailNeedsConnect ? (
        <p className="m-0 border-b bg-muted/30 px-3 py-2 text-muted-foreground">
          Gmail is not connected, so email may be missing.{" "}
          <Link
            href="/settings/gmail"
            className="rounded-sm font-semibold text-foreground underline underline-offset-2 outline-none hover:decoration-current focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:inline-flex pointer-coarse:min-h-10 pointer-coarse:items-center"
          >
            Connect Gmail
          </Link>
        </p>
      ) : null}
      <ul className="m-0 list-none divide-y p-0">
        {grouped.map((group) => (
          <li key={group.label} className="m-0 p-0">
            <div className="bg-muted/30 px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {group.label}
            </div>
            <ul className="m-0 list-none divide-y p-0">
              {group.items.map((item) => (
                <ConversationRow
                  key={item.id}
                  item={item}
                  justIn={justInIds.has(item.id)}
                  expanded={expandedSmsId === item.id}
                  personEmail={personEmail}
                  onOpen={() => {
                    if (item.channel === "email") onOpenEmail(item.threadRef);
                    else onToggleSms(item.id);
                  }}
                />
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </>
  );
}

function ConversationRow({
  item,
  justIn,
  expanded,
  personEmail,
  onOpen,
}: {
  item: ConversationItem;
  justIn: boolean;
  expanded: boolean;
  personEmail: string | null;
  onOpen: () => void;
}) {
  const ChannelIcon = item.channel === "email" ? Mail : MessageSquare;
  const DirIcon = item.direction === "in" ? ArrowDownLeft : ArrowUpRight;
  const dirLabel = item.direction === "in" ? "Incoming" : item.direction === "out" ? "Outgoing" : "Internal";
  const avatarBg =
    item.channel === "email"
      ? "bg-blue-500/10 text-blue-700 dark:text-blue-300"
      : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  const dirBg =
    item.direction === "in"
      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : "bg-blue-500/10 text-blue-700 dark:text-blue-300";

  return (
    <li className={cn("m-0 p-0 transition-colors", justIn && "motion-safe:animate-pulse bg-emerald-500/10", item.unread && "bg-primary/5")}>
      <button
        type="button"
        onClick={onOpen}
        aria-haspopup={item.channel === "email" ? "dialog" : undefined}
        aria-expanded={item.channel === "sms" ? expanded : undefined}
        className="grid w-full grid-cols-[40px_1fr_auto] items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none pointer-coarse:min-h-14"
      >
        <span className={cn("relative mt-0.5 grid size-10 shrink-0 place-items-center rounded-[9px]", avatarBg)} aria-hidden="true">
          <ChannelIcon className="size-4" />
          {item.handledBy ? (
            <span
              className={cn(
                "absolute -right-1 -bottom-1 grid size-[18px] place-items-center rounded-full border-2 border-background text-[9px] font-bold text-white",
                handlerColor(item.handledBy.firstName),
              )}
              title={`Handled by ${item.handledBy.name}`}
            >
              {initial(item.handledBy.firstName)}
            </span>
          ) : null}
        </span>

        <span className="min-w-0">
          {/* line 1: direction + sender + address + channel chip */}
          <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className={cn("inline-flex items-center gap-0.5 rounded-sm px-1 py-0.5 text-[9.5px] font-bold uppercase tracking-wider", dirBg)}>
              <DirIcon className="size-2.5" />
              <span className="hidden sm:inline">{dirLabel}</span>
            </span>
            <span className="truncate font-semibold text-foreground">{item.fromName}</span>
            {item.fromAddress ? (
              <span className="truncate text-[11px] font-normal text-muted-foreground">{item.fromAddress}</span>
            ) : null}
            <span className={cn("ml-auto hidden sm:inline-flex rounded-sm px-1 py-0.5 text-[9.5px] font-bold uppercase tracking-wider", avatarBg)}>
              {item.channel}
            </span>
          </span>

          {/* line 2: subject (bold if unread) */}
          <span className={cn("mt-0.5 block truncate text-[13px] text-foreground", item.unread ? "font-semibold" : "font-medium")}>
            {item.subject || (item.channel === "sms" ? item.snippet : "(no subject)")}
          </span>

          {/* line 3: snippet */}
          {item.subject && item.snippet ? (
            <span className="mt-0.5 block truncate text-[11.5px] text-muted-foreground">{item.snippet}</span>
          ) : null}

          {/* line 4: handler */}
          {item.handledBy ? (
            <span className="mt-1 flex items-center gap-1 text-[10.5px] text-muted-foreground">
              <span className={cn("inline-block size-1.5 rounded-full", handlerColor(item.handledBy.firstName))} aria-hidden="true" />
              {item.direction === "in" ? "To" : item.direction === "internal" ? "By" : "By"}{" "}
              <span className="font-semibold text-foreground">{item.handledBy.firstName}</span>
              {" · "}
              {item.channel === "email" ? "Gmail" : "HighLevel"}
            </span>
          ) : null}
        </span>

        <span className="shrink-0 text-right">
          <span className="block text-[11px] text-muted-foreground">{formatWhen(item.occurredAt)}</span>
          {item.msgCount > 1 ? (
            <span className={cn("mt-0.5 inline-block rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold", MUTED_TONE)}>
              {item.msgCount} msgs
            </span>
          ) : null}
        </span>
      </button>

      {item.channel === "sms" && expanded ? (
        <div className="border-t bg-muted/20 px-3 py-3 text-[12.5px]">
          <p className="m-0 whitespace-pre-wrap text-foreground">{item.snippet}</p>
          <p className="mt-2 text-[11px] text-muted-foreground">
            {item.direction === "in" ? "Received" : "Sent"} via HighLevel ·{" "}
            <Link
              href={`https://app.gohighlevel.com/location/conversations?search=${encodeURIComponent(personEmail ?? "")}`}
              target="_blank"
              rel="noreferrer"
              className="font-medium text-primary underline-offset-2 hover:underline"
            >
              Open in HighLevel
            </Link>
          </p>
        </div>
      ) : null}
    </li>
  );
}

/** Group items into day buckets: TODAY, YESTERDAY, otherwise "Mon D". */
function groupByDay(items: ConversationItem[]): Array<{ label: string; items: ConversationItem[] }> {
  const today = startOfDay(new Date());
  const yesterday = startOfDay(new Date(today.getTime() - 24 * 60 * 60 * 1000));
  const groups = new Map<string, ConversationItem[]>();
  const labelOrder: string[] = [];
  for (const item of items) {
    const d = new Date(item.occurredAt);
    const dayStart = startOfDay(d);
    let label: string;
    if (dayStart.getTime() === today.getTime()) label = "TODAY";
    else if (dayStart.getTime() === yesterday.getTime()) label = "YESTERDAY";
    else label = d.toLocaleDateString("en-US", { month: "short", day: "numeric" }).toUpperCase();
    if (!groups.has(label)) {
      groups.set(label, []);
      labelOrder.push(label);
    }
    groups.get(label)!.push(item);
  }
  return labelOrder.map((label) => ({ label, items: groups.get(label)! }));
}

function startOfDay(d: Date): Date {
  const copy = new Date(d);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function agoLabel(seconds: number): string {
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

function initial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed[0]!.toUpperCase() : "·";
}

const HANDLER_COLORS: Record<string, string> = {
  ben: "bg-orange-500",
  robert: "bg-purple-500",
  you: "bg-blue-500",
};

function handlerColor(firstName: string): string {
  const key = firstName.trim().toLowerCase();
  return HANDLER_COLORS[key] ?? "bg-slate-500";
}

export type { ConversationChannel, ConversationDirection };
