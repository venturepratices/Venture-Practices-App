import type { ReactNode } from "react";
import type { TimelineEventV2 } from "@/lib/sales/timeline-types";

export type BodyProps = { event: TimelineEventV2; onJump: (id: string) => void };

/** Safe string read from an untyped payload; null when missing or not text. */
export function str(raw: Record<string, unknown>, key: string): string | null {
  const v = raw[key];
  if (typeof v === "string" && v !== "") return v;
  if (typeof v === "number") return String(v);
  return null;
}

export function na(v: string | null): string {
  return v ?? "Not available";
}

export function KV({ rows }: { rows: Array<{ k: string; v: ReactNode }> }) {
  return (
    <dl className="grid grid-cols-[110px_1fr] gap-x-3.5 gap-y-1.5 text-sm">
      {rows.map((r) => (
        <div key={r.k} className="contents">
          <dt className="font-medium text-muted-foreground">{r.k}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">{r.v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function LongText({ children }: { children: ReactNode }) {
  return <div className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[13.5px] leading-[1.55]">{children}</div>;
}

export function Panel({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="mt-3 rounded-lg border bg-muted/40 p-3 text-sm">
      {title && <div className="mb-1.5 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">{title}</div>}
      {children}
    </div>
  );
}

export function Badge({ children }: { children: ReactNode }) {
  return <span className="inline-block rounded-full bg-muted px-2 py-0.5 text-xs font-semibold">{children}</span>;
}

export function Related({ raw, onJump }: { raw: Record<string, unknown>; onJump: (id: string) => void }) {
  const items = Array.isArray(raw.related)
    ? raw.related.filter((r): r is { label: string; eventId: string } => !!r && typeof r.label === "string" && typeof r.eventId === "string")
    : [];
  if (items.length === 0) return null;
  return (
    <Panel title="Related in this timeline">
      <ul className="space-y-1">
        {items.map((r) => (
          <li key={r.eventId}>
            <button type="button" onClick={() => onJump(r.eventId)} className="text-left font-semibold text-primary hover:underline">
              {r.label}
            </button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "Not available" : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
