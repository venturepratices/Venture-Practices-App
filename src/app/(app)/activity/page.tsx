import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft, ChevronRight, History } from "lucide-react";

import type { Prisma } from "@/generated/prisma/client";
import { auth } from "@/lib/auth";
import { accessibleClientFilter, canUseCapability, hiddenPrivateTaskIds, loadPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { endOfDay, formatDateTime, startOfDay, todayDateString } from "@/lib/utils";
import { ActivityFilters } from "@/components/activity/activity-filters";
import { InfoTip } from "@/components/info-tip";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { TruncateTooltip } from "@/components/ui/truncate-tooltip";

const PAGE_SIZE = 100;

type SearchParams = {
  q?: string;
  actorId?: string;
  entityType?: string;
  range?: string;
  from?: string;
  to?: string;
  clientId?: string;
  page?: string;
};

function rangeStart(range?: string): Date | null {
  if (!range) return null;
  // "Today" is the app's calendar day, not the server's.
  if (range === "TODAY") return startOfDay(todayDateString());
  const start = new Date();
  if (range === "WEEK") {
    start.setDate(start.getDate() - 7);
    return start;
  }
  if (range === "MONTH") {
    start.setDate(start.getDate() - 30);
    return start;
  }
  return null;
}

export default async function ActivityPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (!(await canUseCapability("canViewActivity"))) notFound();

  const session = await auth();
  const params = await searchParams;

  const where: Prisma.ActivityLogWhereInput = {};
  if (params.q) where.description = { contains: params.q, mode: "insensitive" };
  if (params.actorId) where.actorId = params.actorId;
  if (params.entityType) where.entityType = params.entityType;
  if (params.clientId) where.clientId = params.clientId;
  if (params.from || params.to) {
    where.createdAt = {
      ...(params.from ? { gte: startOfDay(params.from) } : {}),
      ...(params.to ? { lte: endOfDay(params.to) } : {}),
    };
  } else {
    const start = rangeStart(params.range);
    if (start) where.createdAt = { gte: start };
  }

  // A private task is visible only to its creator (see taskVisibilityFilter) —
  // this feed must honor the same rule, or another person's private task
  // title and edits leak into the agency-wide list.
  const excludedTaskIds = await hiddenPrivateTaskIds(session?.user?.id ?? null);
  if (excludedTaskIds.length > 0) {
    where.NOT = { entityType: "Task", entityId: { in: excludedTaskIds } };
  }

  // Limited staff see their own clients' entries plus the ones tied to no client.
  // Under AND so the client dropdown can only narrow this, never widen it.
  const perms = await loadPermissions();
  if (!perms) notFound();
  const limits: Prisma.ActivityLogWhereInput[] = [];
  if (!perms.isAdmin && !perms.allClientsAccess) {
    limits.push({ OR: [{ clientId: { in: [...perms.clientIds] } }, { clientId: null }] });
  }
  // Gmail entries name the lead or deal whose email was read, so they are for
  // people with Sales access only.
  if (!perms.isAdmin && !perms.caps.canUseSales) {
    limits.push({ NOT: { entityType: "gmail" } });
  }
  if (limits.length > 0) where.AND = limits;

  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);

  const clientWhere = await accessibleClientFilter("id");

  const [entries, totalCount, teamMembers, clients] = await Promise.all([
    prisma.activityLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.activityLog.count({ where }),
    prisma.teamMember.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.client.findMany({ where: clientWhere, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const rangeStartIndex = totalCount === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const rangeEndIndex = Math.min(page * PAGE_SIZE, totalCount);

  function pageHref(targetPage: number): string {
    const query = new URLSearchParams();
    if (params.q) query.set("q", params.q);
    if (params.actorId) query.set("actorId", params.actorId);
    if (params.entityType) query.set("entityType", params.entityType);
    if (params.range) query.set("range", params.range);
    if (params.from) query.set("from", params.from);
    if (params.to) query.set("to", params.to);
    if (params.clientId) query.set("clientId", params.clientId);
    if (targetPage > 1) query.set("page", String(targetPage));
    const qs = query.toString();
    return qs ? `/activity?${qs}` : "/activity";
  }

  const hasFilters = Boolean(
    params.q || params.actorId || params.entityType || params.range || params.from || params.to || params.clientId,
  );

  return (
    <div>
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          Activity
          <InfoTip>
            A permanent log of every action in the app — who did what, and exactly when. Use the search and filters to
            backtrack any change: filter by person, by what was affected, or by time period.
          </InfoTip>
        </h1>
        <p className="mt-1 text-muted-foreground">Every meaningful action across the agency, most recent first.</p>
      </div>

      <div className="mt-4">
        <ActivityFilters teamMembers={teamMembers} clients={clients} />
      </div>

      <div className="mt-4 rounded-lg border divide-y">
        {entries.length === 0 ? (
          <EmptyState icon={History} title={hasFilters ? "No activity matches these filters." : "No activity yet."} />
        ) : (
          entries.map((entry, i) => (
            <div
              key={entry.id}
              style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}
              className="flex animate-in items-center justify-between gap-4 fade-in slide-in-from-bottom-1 px-4 py-3 text-sm duration-300"
            >
              <TruncateTooltip text={entry.description} className="min-w-0 flex-1" />
              <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
                {formatDateTime(entry.createdAt)}
              </span>
            </div>
          ))
        )}
      </div>

      {totalCount > 0 ? (
        <div className="mt-4 flex items-center justify-between gap-4">
          <p className="text-xs text-muted-foreground">
            Showing {rangeStartIndex}–{rangeEndIndex} of {totalCount}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} render={<Link href={pageHref(page - 1)} scroll={false} />}>
              <ChevronLeft className="size-4" />
              Previous
            </Button>
            <span className="text-xs text-muted-foreground">
              Page {page} of {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= totalPages}
              render={<Link href={pageHref(page + 1)} scroll={false} />}
            >
              Next
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
