import Link from "next/link";
import { notFound } from "next/navigation";
import { CalendarCheck, ChevronLeft, ChevronRight } from "lucide-react";

import type { Prisma } from "@/generated/prisma/client";
import { auth } from "@/lib/auth";
import { accessibleClientFilter, loadPermissions, taskVisibilityFilter } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { getCompleteStatusId, getTaskStatusOptions } from "@/lib/task-status";
import { getPriorityLevelOptions } from "@/lib/priority-level";
import { addDaysToDateString, endOfDay, startOfDay, todayDateString } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InfoTip } from "@/components/info-tip";
import { EmptyState } from "@/components/ui/empty-state";
import { TaskList } from "@/components/tasks/task-list";
import { TaskBoard } from "@/components/tasks/task-board";
import { TaskCompletionToggle } from "@/components/tasks/task-completion-toggle";
import { TaskFilters } from "@/components/tasks/task-filters";
import { DEFAULT_HIDDEN_COLUMNS, taskColumnsFor } from "@/lib/task-columns";
import { TaskListHeader, TaskRow } from "@/components/tasks/task-row";
import { TaskViewToggle } from "@/components/tasks/task-view-toggle";

// Same rationale as src/app/(app)/tasks/page.tsx: Board needs every matching
// task per column, so it gets a high safety ceiling instead of real
// pagination; List gets real pagination. My Day and Private Tasks are
// naturally small per-person lists — a ceiling with no page UI is enough.
const LIST_PAGE_SIZE = 100;
const BOARD_TAKE_CEILING = 500;
const FIXED_SECTION_CEILING = 200;

type SearchParams = {
  view?: string;
  q?: string;
  status?: string;
  clientId?: string;
  assigneeId?: string;
  occurrence?: string;
  kind?: string;
  deadline?: string;
  deadlineFrom?: string;
  deadlineTo?: string;
  page?: string;
  tab?: string;
};

const TASK_INCLUDE = {
  assignees: { include: { teamMember: { select: { id: true, name: true } } } },
  client: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
  workflowInstance: { select: { id: true, name: true } },
  statusOption: { select: { id: true, label: true, tone: true, color: true, isComplete: true } },
  priorityLevel: { select: { id: true, label: true, color: true } },
} as const;

export default async function MyTasksPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  // A login that no longer counts (see the app layout) reads nothing.
  if (!(await loadPermissions())) notFound();
  const session = await auth();
  const params = await searchParams;
  const isBoard = params.view === "board";
  const userId = session?.user?.id ?? null;
  const completeStatusId = await getCompleteStatusId();
  const completionTab = params.tab === "completed" ? "completed" : "active";

  // Filters (search bar + dropdowns) apply only to the main List/Board
  // section below — My Day and Private Tasks are fixed-purpose views and
  // shouldn't quietly narrow along with an unrelated status/kind filter.
  const filterClauses: Prisma.TaskWhereInput[] = [];
  if (params.q) {
    filterClauses.push({
      OR: [
        { title: { contains: params.q, mode: "insensitive" } },
        { description: { contains: params.q, mode: "insensitive" } },
      ],
    });
  }
  if (params.status) filterClauses.push({ statusId: params.status });
  else if (completionTab === "completed") filterClauses.push({ statusId: completeStatusId });
  else filterClauses.push({ statusId: { not: completeStatusId } });
  if (params.clientId === "NONE") filterClauses.push({ clientId: null });
  else if (params.clientId) filterClauses.push({ clientId: params.clientId });
  if (params.assigneeId === "UNASSIGNED") filterClauses.push({ assignees: { none: {} } });
  else if (params.assigneeId) filterClauses.push({ assignees: { some: { teamMemberId: params.assigneeId } } });
  if (params.occurrence) filterClauses.push({ occurrence: params.occurrence as Prisma.TaskWhereInput["occurrence"] });
  if (params.kind) filterClauses.push({ kind: params.kind as Prisma.TaskWhereInput["kind"] });
  if (params.deadlineFrom || params.deadlineTo) {
    filterClauses.push({
      deadline: {
        // Day boundaries in the app's timezone — see the same filter in
        // src/lib/task-filter-where.ts for why `from` can't be a bare Date.
        ...(params.deadlineFrom ? { gte: startOfDay(params.deadlineFrom) } : {}),
        ...(params.deadlineTo ? { lte: endOfDay(params.deadlineTo) } : {}),
      },
    });
  } else if (params.deadline === "OVERDUE") {
    filterClauses.push({ deadline: { lt: new Date() } });
  } else if (params.deadline === "SOON") {
    filterClauses.push({ deadline: { gte: new Date(), lte: endOfDay(addDaysToDateString(todayDateString(), 7)) } });
  } else if (params.deadline === "NONE") {
    filterClauses.push({ deadline: null });
  }

  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);
  const filteredWhere: Prisma.TaskWhereInput = {
    AND: [{ assignees: { some: { teamMemberId: userId ?? "" } } }, taskVisibilityFilter(userId), ...filterClauses],
  };

  // Must be computed in the app's own timezone (America/New_York), not the
  // server's local time — Vercel's Node runtime defaults to UTC, and a
  // raw `new Date().setHours(23,59,59,999)` would resolve "today" and
  // "end of day" against UTC's calendar day instead. Since Eastern's day
  // always ends before UTC's, any task due later in the Eastern afternoon/
  // evening was already past that naive cutoff and got silently dropped
  // from My Day, even though it correctly showed as "due today" everywhere
  // else on this same page (found via a real user report + Sentry).
  const endOfToday = endOfDay(todayDateString());
  const clientWhere = await accessibleClientFilter("id");

  const [myDayTasks, filteredTasks, filteredCount, clients, teamMembers, statusOptions, priorityLevelOptions] = await Promise.all([
    // "My Day" ignores the filters below: it is always the true today's-focus
    // list. Narrowed to due work in the query so the ceiling can't hide any.
    userId
      ? prisma.task.findMany({
          where: {
            AND: [
              { assignees: { some: { teamMemberId: userId } } },
              taskVisibilityFilter(userId),
              { statusId: { not: completeStatusId }, deadline: { lte: endOfToday } },
            ],
          },
          include: TASK_INCLUDE,
          orderBy: { deadline: "asc" },
          take: FIXED_SECTION_CEILING,
        })
      : Promise.resolve([]),
    userId
      ? isBoard
        ? prisma.task.findMany({ where: filteredWhere, include: TASK_INCLUDE, orderBy: { createdAt: "desc" }, take: BOARD_TAKE_CEILING })
        : prisma.task.findMany({
            where: filteredWhere,
            include: TASK_INCLUDE,
            orderBy: { createdAt: "desc" },
            skip: (page - 1) * LIST_PAGE_SIZE,
            take: LIST_PAGE_SIZE,
          })
      : Promise.resolve([]),
    userId ? prisma.task.count({ where: filteredWhere }) : Promise.resolve(0),
    prisma.client.findMany({ where: clientWhere, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.teamMember.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    getTaskStatusOptions(),
    getPriorityLevelOptions(),
  ]);

  const totalPages = Math.max(1, Math.ceil(filteredCount / LIST_PAGE_SIZE));
  const rangeStartIndex = filteredCount === 0 ? 0 : (page - 1) * LIST_PAGE_SIZE + 1;
  const rangeEndIndex = Math.min(page * LIST_PAGE_SIZE, filteredCount);

  function pageHref(targetPage: number): string {
    const query = new URLSearchParams();
    if (params.view) query.set("view", params.view);
    if (params.q) query.set("q", params.q);
    if (params.status) query.set("status", params.status);
    if (params.clientId) query.set("clientId", params.clientId);
    if (params.assigneeId) query.set("assigneeId", params.assigneeId);
    if (params.occurrence) query.set("occurrence", params.occurrence);
    if (params.kind) query.set("kind", params.kind);
    if (params.deadline) query.set("deadline", params.deadline);
    if (params.deadlineFrom) query.set("deadlineFrom", params.deadlineFrom);
    if (params.deadlineTo) query.set("deadlineTo", params.deadlineTo);
    if (params.tab) query.set("tab", params.tab);
    if (targetPage > 1) query.set("page", String(targetPage));
    const qs = query.toString();
    return qs ? `/my-tasks?${qs}` : "/my-tasks";
  }

  return (
    <div>
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-2 text-muted-foreground">
          Everything assigned to you, across every client.
          <InfoTip>
            Only the tasks assigned to you, pulled from every client automatically. Tasks you add here are assigned to
            you by default.
          </InfoTip>
        </p>
        <TaskViewToggle view={isBoard ? "board" : "list"} />
      </div>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            My Day
            <InfoTip>
              Your focus list for today: anything assigned to you that is overdue or due before midnight, sorted by
              deadline. Empty means you&apos;re caught up.
            </InfoTip>
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {myDayTasks.length === 0 ? (
            <EmptyState icon={CalendarCheck} title="Nothing overdue or due today. You're caught up." />
          ) : (
            (() => {
              // Match TaskList's default column set (Date created hidden by
              // default there via DEFAULT_HIDDEN_COLUMNS) so the My Day header
              // + rows line up with the filtered list further down the page,
              // rather than showing a wider column set only here.
              const visibleColumns = new Set(
                taskColumnsFor(true).map((c) => c.key).filter((key) => !DEFAULT_HIDDEN_COLUMNS.includes(key))
              );
              return (
                <div className="divide-y">
                  <TaskListHeader showClient visibleColumns={visibleColumns} />
                  {myDayTasks.map((task, i) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      showClient
                      visibleColumns={visibleColumns}
                      statusOptions={statusOptions}
                      priorityLevelOptions={priorityLevelOptions}
                      delayMs={Math.min(i * 40, 400)}
                    />
                  ))}
                </div>
              );
            })()
          )}
        </CardContent>
      </Card>

      <div className="mt-6">
        <TaskCompletionToggle tab={completionTab} />
      </div>

      <div className="mt-4">
        <TaskFilters clients={clients} teamMembers={teamMembers} statusOptions={statusOptions} priorityLevelOptions={priorityLevelOptions} />
      </div>

      <div className="mt-4">
        {/* Board only renders at md+; below that, List shows instead — see
            src/app/(app)/tasks/page.tsx for the full rationale. */}
        <div className={isBoard ? "hidden md:block" : undefined}>
          {isBoard ? (
            filteredTasks.length === 0 ? (
              <div className="rounded-lg border">
                <EmptyState icon={CalendarCheck} title="No tasks match these filters." />
              </div>
            ) : (
              <TaskBoard tasks={filteredTasks} statusOptions={statusOptions} />
            )
          ) : (
            <TaskList
              tasks={filteredTasks}
              showClientColumn
              newTaskDefaults={{ assigneeId: session?.user?.id }}
              clients={clients}
              teamMembers={teamMembers}
              statusOptions={statusOptions}
              priorityLevelOptions={priorityLevelOptions}
            />
          )}
        </div>
        {isBoard ? (
          <div className="md:hidden">
            <TaskList
              tasks={filteredTasks}
              showClientColumn
              newTaskDefaults={{ assigneeId: session?.user?.id }}
              clients={clients}
              teamMembers={teamMembers}
              statusOptions={statusOptions}
              priorityLevelOptions={priorityLevelOptions}
            />
          </div>
        ) : null}
      </div>

      {isBoard && filteredCount > BOARD_TAKE_CEILING ? (
        <p className="mt-4 text-xs text-muted-foreground">
          Showing the newest {BOARD_TAKE_CEILING} of {filteredCount}. Use List view or filters to see the rest.
        </p>
      ) : null}

      {!isBoard && filteredCount > 0 ? (
        <div className="mt-4 flex items-center justify-between gap-4">
          <p className="text-xs text-muted-foreground">
            Showing {rangeStartIndex}–{rangeEndIndex} of {filteredCount}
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
