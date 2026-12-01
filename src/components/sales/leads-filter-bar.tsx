"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTransition } from "react";

import type { SalesMemberOption } from "@/lib/sales/board";
import { shortName } from "@/lib/sales/format";
import { activeLeadsFilterCount, parseLeadsFilter, type LeadsFilter } from "@/lib/sales/leads-filter";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// The Marketing Inbox filters: Owner, Status, Source and a created-date range.
// The URL is the state (`?owner=...&status=...&source=...&range=7d`), so a
// bookmark or reload keeps them. A change rewrites only the filter params and
// keeps everything else (scope, search, an open panel); the server page then
// re-renders with the new list. On phones the controls wrap, two to a line.

const ALL = "all";

const STATUS_ITEMS = {
  open: "Open",
  converted: "Converted",
  archived: "Archived",
  all: "All statuses",
} as const satisfies Record<LeadsFilter["status"], string>;

const RANGE_ITEMS = {
  all: "All time",
  today: "Today",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
} as const satisfies Record<LeadsFilter["range"], string>;

const TRIGGER = "min-w-0 max-sm:min-w-36 max-sm:flex-auto pointer-coarse:h-10";

export function LeadsFilterBar({
  members,
  sources,
  canPickOwner,
}: {
  members: SalesMemberOption[];
  /** Every distinct lead source on file, sorted. */
  sources: string[];
  /** False for someone who sees only their own leads: the Owner filter would never change anything. */
  canPickOwner: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();

  const filter = parseLeadsFilter(Object.fromEntries(searchParams.entries()));
  const activeCount = activeLeadsFilterCount(filter);

  // A source or owner in the URL that is no longer on file still shows, so the control never lies.
  const sourceList = filter.source && !sources.includes(filter.source) ? [filter.source, ...sources] : sources;
  const ownerItems: Record<string, string> = {
    [ALL]: "All owners",
    ...Object.fromEntries(members.map((member) => [member.id, shortName(member.name)])),
  };
  if (filter.owner && !(filter.owner in ownerItems)) ownerItems[filter.owner] = "Unknown owner";
  const sourceItems: Record<string, string> = {
    [ALL]: "All sources",
    ...Object.fromEntries(sourceList.map((source) => [source, source])),
  };

  /** Sets or clears one filter param (a default value clears it), drops the page cursor, and navigates. */
  function setParam(key: "owner" | "status" | "source" | "range", value: string | null, defaultValue: string | null) {
    const params = new URLSearchParams(searchParams.toString());
    if (value === null || value === defaultValue) params.delete(key);
    else params.set(key, value);
    params.delete("cursor");
    const search = params.toString();
    startTransition(() => router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false }));
  }

  function clearAll() {
    const params = new URLSearchParams(searchParams.toString());
    for (const key of ["owner", "status", "source", "range", "cursor"]) params.delete(key);
    const search = params.toString();
    startTransition(() => router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false }));
  }

  return (
    <div
      role="group"
      aria-label="Filter leads"
      aria-busy={pending}
      className="mb-3.5 flex flex-wrap items-center gap-2"
    >
      {canPickOwner ? (
        <Select
          items={ownerItems}
          value={filter.owner ?? ALL}
          onValueChange={(value) => setParam("owner", typeof value === "string" ? value : null, ALL)}
        >
          <SelectTrigger aria-label="Owner" className={TRIGGER}>
            <SelectValue className="truncate" />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} align="start">
            {Object.entries(ownerItems).map(([value, label]) => (
              <SelectItem key={value} value={value} className="pointer-coarse:min-h-10">
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}

      <Select
        items={STATUS_ITEMS}
        value={filter.status}
        onValueChange={(value) => setParam("status", typeof value === "string" ? value : null, "open")}
      >
        <SelectTrigger aria-label="Status" className={TRIGGER}>
          <SelectValue className="truncate" />
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false} align="start">
          {Object.entries(STATUS_ITEMS).map(([value, label]) => (
            <SelectItem key={value} value={value} className="pointer-coarse:min-h-10">
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select
        items={sourceItems}
        value={filter.source ?? ALL}
        onValueChange={(value) => setParam("source", typeof value === "string" ? value : null, ALL)}
      >
        <SelectTrigger aria-label="Source" className={TRIGGER}>
          <SelectValue className="truncate" />
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false} align="start">
          {Object.entries(sourceItems).map(([value, label]) => (
            <SelectItem key={value} value={value} className="pointer-coarse:min-h-10">
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select
        items={RANGE_ITEMS}
        value={filter.range}
        onValueChange={(value) => setParam("range", typeof value === "string" ? value : null, "all")}
      >
        <SelectTrigger aria-label="Date added" className={TRIGGER}>
          <SelectValue className="truncate" />
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false} align="start">
          {Object.entries(RANGE_ITEMS).map(([value, label]) => (
            <SelectItem key={value} value={value} className="pointer-coarse:min-h-10">
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {activeCount > 0 ? (
        <Button variant="ghost" onClick={clearAll} className="pointer-coarse:h-10">
          Clear filters
        </Button>
      ) : null}
    </div>
  );
}
