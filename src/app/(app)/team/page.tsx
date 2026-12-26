import Link from "next/link";
import { notFound } from "next/navigation";
import { CalendarClock, CalendarRange, Pencil, Plus, Users } from "lucide-react";

import { auth } from "@/lib/auth";
import { computeFreeSlots, datesBetween, dayBoundsInTz, formatTimeInTz, type Interval } from "@/lib/availability";
import { syncTeamMemberCalendar } from "@/lib/google-calendar";
import { CAPABILITIES, type Capability } from "@/lib/permission-catalog";
import { isAdmin, loadPermissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { initialsOf, zonedDateTime } from "@/lib/utils";
import { InfoTip } from "@/components/info-tip";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusPillBase } from "@/components/ui/status-pill";
import { LazyTeamMemberFormDialog } from "@/components/team/team-member-form-dialog-lazy";
import { DeleteTeamMemberButton } from "@/components/team/delete-team-member-button";
import { AvailabilityFilters } from "@/components/team/availability-filters";
import { AvailabilityDayTimeline } from "@/components/team/availability-day-timeline";
import { MemberFilter } from "@/components/team/member-filter";

type MemberRow = {
  isAdmin: boolean;
  allClientsAccess: boolean;
  clientAccess: { clientId: string }[];
} & Record<Capability, boolean>;

function accessSummary(member: MemberRow): string {
  if (member.isAdmin) return "Admin · full access";
  const clientsPart = member.allClientsAccess
    ? "All clients"
    : `${member.clientAccess.length} client${member.clientAccess.length === 1 ? "" : "s"}`;
  const enabledCount = CAPABILITIES.filter((cap) => member[cap]).length;
  return `Member · ${clientsPart} · ${enabledCount}/${CAPABILITIES.length} permissions`;
}

function accessRatio(member: MemberRow): number {
  if (member.isAdmin) return 1;
  return CAPABILITIES.filter((cap) => member[cap]).length / CAPABILITIES.length;
}

function hhmmInTz(date: Date, timeZone: string): string {
  return date.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
}

/**
 * Next.js hands a repeated query key (e.g. a bad/doubled-up link with
 * `?tz=UTC&tz=America/New_York`) to a Server Component as a string[], not a
 * string — even though our own prop types below narrow it to `string`. Left
 * unguarded, that array flows straight into Intl.DateTimeFormat's timeZone
 * option (via zonedDateTime/formatTimeInTz) and throws, crashing the whole
 * page for whoever clicked that link (caught via a real Sentry report).
 * Every raw query value is run through this before use.
 */
function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function TeamPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // A login that no longer counts (see the app layout) reads nothing.
  if (!(await loadPermissions())) notFound();
  const session = await auth();
  const rawParams = await searchParams;
  const params = {
    tab: firstParam(rawParams.tab),
    date: firstParam(rawParams.date),
    through: firstParam(rawParams.through),
    from: firstParam(rawParams.from),
    to: firstParam(rawParams.to),
    tz: firstParam(rawParams.tz),
    members: firstParam(rawParams.members),
  };
  const admin = await isAdmin();
  const tab = admin && params.tab === "availability" ? "availability" : admin ? "members" : "availability";

  if (tab === "members" && !admin) notFound();

  return (
    <div>
      <div className="flex items-center justify-between">
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          Team
          <InfoTip>
            {admin
              ? "Manage who can log in and what they can access, or check who's free right now."
              : "See when your teammates are free — connect your own Google Calendar to be included."}
          </InfoTip>
        </h1>
      </div>

      {admin ? (
        <div className="mt-4 flex gap-1 border-b">
          <Link
            href="/team?tab=members"
            className={`border-b-2 px-3 py-2 text-sm font-medium ${
              tab === "members" ? "border-primary text-foreground" : "border-transparent text-muted-foreground"
            }`}
          >
            Members
          </Link>
          <Link
            href="/team?tab=availability"
            className={`border-b-2 px-3 py-2 text-sm font-medium ${
              tab === "availability" ? "border-primary text-foreground" : "border-transparent text-muted-foreground"
            }`}
          >
            Availability
          </Link>
        </div>
      ) : null}

      {tab === "members" ? <MembersTab /> : <AvailabilityTab params={params} currentUserId={session?.user?.id ?? null} />}
    </div>
  );
}

async function MembersTab() {
  const [members, clients] = await Promise.all([
    prisma.teamMember.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        slackUserId: true,
        ghlUserId: true,
        createdAt: true,
        isAdmin: true,
        allClientsAccess: true,
        clientAccess: { select: { clientId: true } },
        canCreateClients: true,
        canEditClients: true,
        canDeleteClients: true,
        canCreateTasks: true,
        canEditTasks: true,
        canDeleteTasks: true,
        canCommentOnTasks: true,
        canManageTaskLinks: true,
        canCreateClientNotes: true,
        canEditClientNotes: true,
        canDeleteClientNotes: true,
        canCreateMeetingNotes: true,
        canDeleteMeetingNotes: true,
        canManageClientLinks: true,
        canViewCredentials: true,
        canManageCredentials: true,
        canRevealCredentials: true,
        canViewConversations: true,
        canManageHighLevel: true,
        canViewActivity: true,
        canViewArchive: true,
        canRestoreArchive: true,
        canViewAssets: true,
        canUploadAssets: true,
        canCommentOnAssets: true,
        canDecideOnAssets: true,
        canManageAssetReviewers: true,
        canShareAssetsExternally: true,
        canDeleteAssets: true,
        canManageClientUsers: true,
        canViewDirectMail: true,
        canManageDirectMail: true,
        canViewWorkflows: true,
        canManageWorkflows: true,
        canViewPlanning: true,
        canManagePlanning: true,
        canViewOrders: true,
        canManageOrders: true,
        canUseLeadership: true,
        canUseMarketing: true,
        canUseSales: true,
        salesSeesAllDeals: true,
      },
      orderBy: { name: "asc" },
    }),
    prisma.client.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);

  return (
    <div>
      <div className="mt-4 flex items-center justify-between">
        <p className="text-muted-foreground">Add, edit, and manage team member accounts and access.</p>
        <LazyTeamMemberFormDialog
          mode="create"
          clients={clients}
          trigger={
            <Button>
              <Plus className="size-4" />
              New team member
            </Button>
          }
        />
      </div>

      <div className="mt-4 rounded-lg border divide-y">
        {members.length === 0 ? (
          <EmptyState icon={Users} title="No team members yet." />
        ) : (
          members.map((member, i) => {
            const defaultCaps = Object.fromEntries(CAPABILITIES.map((cap) => [cap, member[cap]])) as Record<
              Capability,
              boolean
            >;
            return (
              <div
                key={member.id}
                style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}
                className="flex animate-in items-center justify-between fade-in slide-in-from-bottom-1 px-4 py-3 duration-300"
              >
                <div className="flex items-center gap-3">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">
                    {initialsOf(member.name)}
                  </div>
                  <div>
                    <p className="font-medium">{member.name}</p>
                    <p className="text-sm text-muted-foreground">{member.email}</p>
                    <div className="mt-1 flex items-center gap-2">
                      <p className="text-xs text-muted-foreground">{accessSummary(member)}</p>
                      <div className="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary"
                          style={{ width: `${accessRatio(member) * 100}%` }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <LazyTeamMemberFormDialog
                    mode="edit"
                    clients={clients}
                    memberId={member.id}
                    defaultName={member.name}
                    defaultEmail={member.email}
                    defaultSlackUserId={member.slackUserId}
                    defaultGhlUserId={member.ghlUserId}
                    defaultIsAdmin={member.isAdmin}
                    defaultAllClientsAccess={member.allClientsAccess}
                    defaultSalesSeesAllDeals={member.salesSeesAllDeals}
                    defaultCaps={defaultCaps}
                    defaultClientIds={member.clientAccess.map((c) => c.clientId)}
                    trigger={
                      <Button variant="ghost" size="icon" aria-label={`Edit ${member.name}`}>
                        <Pencil className="size-4" />
                      </Button>
                    }
                  />
                  <DeleteTeamMemberButton memberId={member.id} memberName={member.name} />
                </div>
              </div>
            );
          })
        )}
      </div>

      <p className="mt-6 text-sm">
        <Link href="/archive" className="text-primary underline-offset-4 hover:underline">
          View deleted tasks in the archive
        </Link>
      </p>
    </div>
  );
}

/** How many days a picked range can span before we cap it (see datesBetween). */
const MAX_RANGE_DAYS = 14;

async function AvailabilityTab({
  params,
  currentUserId,
}: {
  params: { date?: string; through?: string; from?: string; to?: string; tz?: string; members?: string };
  currentUserId: string | null;
}) {
  const members = await prisma.teamMember.findMany({
    select: { id: true, name: true, calendarConnection: { select: { connectedAt: true, lastSyncAt: true } } },
    orderBy: { name: "asc" },
  });

  // Sync-on-view, throttled — whoever opens this tab triggers a refresh for
  // any connection that hasn't synced in the last minute, so the data stays
  // current without hammering Google on every render. The daily cron in
  // src/app/api/cron/calendar-sync/route.ts is the belt-and-suspenders sweep
  // for connections nobody happens to view.
  const SYNC_THROTTLE_MS = 60_000;
  // eslint-disable-next-line react-hooks/purity -- this is a Server Component; Date.now() here is a one-time-per-request snapshot, not a client render-purity concern (no hydration involved)
  const now = Date.now();
  const staleMemberIds = members
    .filter((m) => m.calendarConnection && (!m.calendarConnection.lastSyncAt || now - m.calendarConnection.lastSyncAt.getTime() > SYNC_THROTTLE_MS))
    .map((m) => m.id);
  if (staleMemberIds.length > 0) {
    await Promise.all(staleMemberIds.map((id) => syncTeamMemberCalendar(id)));
  }

  const hasDate = !!params.date;
  const tz = params.tz || "America/New_York";
  const fromStr = params.from || "09:00";
  const toStr = params.to || "17:00";
  const selectedIds = params.members ? new Set(params.members.split(",")) : null;

  // A "through" date turns this into the range view (below) instead of the
  // original single-day "who's free at this exact window" view — the two
  // are mutually exclusive so the original flow's behavior/params are
  // untouched when "through" is left blank.
  const isRange = hasDate && !!params.through && params.through !== params.date;

  let day: Interval | null = null;
  let searchStart: Date | null = null;
  let searchEnd: Date | null = null;
  const blocksByMember = new Map<string, Interval[]>();
  let freeSlots: Interval[] = [];

  if (hasDate && !isRange) {
    day = dayBoundsInTz(params.date!, tz);
    searchStart = zonedDateTime(params.date!, fromStr, tz);
    searchEnd = zonedDateTime(params.date!, toStr, tz);

    const dayBlocks = await prisma.teamMemberBusyBlock.findMany({
      where: { teamMemberId: { in: members.map((m) => m.id) }, startTime: { lt: day.end }, endTime: { gt: day.start } },
      select: { teamMemberId: true, startTime: true, endTime: true },
    });
    for (const block of dayBlocks) {
      const list = blocksByMember.get(block.teamMemberId) ?? [];
      list.push({ start: block.startTime, end: block.endTime });
      blocksByMember.set(block.teamMemberId, list);
    }

    const consideredBusy = members
      .filter((m) => !!m.calendarConnection && (selectedIds ? selectedIds.has(m.id) : true))
      .flatMap((m) => blocksByMember.get(m.id) ?? []);
    freeSlots = computeFreeSlots(searchStart, searchEnd, consideredBusy, 30).slice(0, 6);
  }

  // Range view: for every day in the range, every connected member's own
  // free slots within the from/to window that day — the "show me all their
  // open times" answer, instead of the single-day flow's one busy/available
  // pill for a slot you'd already have to guess and pick first.
  let rangeDates: string[] = [];
  let rangeTruncated = false;
  const rangeSlotsByMember = new Map<string, { dateStr: string; slots: Interval[] }[]>();

  if (isRange) {
    const { dates, truncated } = datesBetween(params.date!, params.through!, MAX_RANGE_DAYS);
    rangeDates = dates;
    rangeTruncated = truncated;

    const rangeStart = dayBoundsInTz(dates[0], tz).start;
    const rangeEnd = dayBoundsInTz(dates[dates.length - 1], tz).end;
    const rangeBlocks = await prisma.teamMemberBusyBlock.findMany({
      where: { teamMemberId: { in: members.map((m) => m.id) }, startTime: { lt: rangeEnd }, endTime: { gt: rangeStart } },
      select: { teamMemberId: true, startTime: true, endTime: true },
    });
    const rangeBlocksByMember = new Map<string, Interval[]>();
    for (const block of rangeBlocks) {
      const list = rangeBlocksByMember.get(block.teamMemberId) ?? [];
      list.push({ start: block.startTime, end: block.endTime });
      rangeBlocksByMember.set(block.teamMemberId, list);
    }

    for (const member of members) {
      if (!member.calendarConnection) continue;
      if (selectedIds && !selectedIds.has(member.id)) continue;
      const theirBlocks = rangeBlocksByMember.get(member.id) ?? [];
      const perDay = dates.map((dateStr) => {
        const dayWindowStart = zonedDateTime(dateStr, fromStr, tz);
        const dayWindowEnd = zonedDateTime(dateStr, toStr, tz);
        const dayBounds = dayBoundsInTz(dateStr, tz);
        const blocksThatDay = theirBlocks.filter((b) => b.start < dayBounds.end && b.end > dayBounds.start);
        return { dateStr, slots: computeFreeSlots(dayWindowStart, dayWindowEnd, blocksThatDay, 30) };
      });
      rangeSlotsByMember.set(member.id, perDay);
    }
  }

  const consideredConnectedCount = members.filter(
    (m) => !!m.calendarConnection && (selectedIds ? selectedIds.has(m.id) : true),
  ).length;

  return (
    <div className="mt-4 max-w-2xl">
      <p className="text-muted-foreground">
        Pick a date to see suggested times everyone&apos;s free, or add a &quot;through&quot; date to browse
        everyone&apos;s open slots across a range without picking a time first.
      </p>

      <div className="mt-4 space-y-3">
        <AvailabilityFilters />
        <MemberFilter members={members} />
      </div>

      {isRange ? (
        <Card className="mt-4">
          <CardContent>
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <CalendarRange className="size-4" />
              Open slots, {rangeDates[0]} to {rangeDates[rangeDates.length - 1]}
            </p>
            {rangeTruncated ? (
              <p className="mt-1 text-xs text-muted-foreground">
                Showing the first {MAX_RANGE_DAYS} days — pick a shorter range to see the rest.
              </p>
            ) : null}

            {consideredConnectedCount === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">
                None of the selected people have connected their Google Calendar yet.
              </p>
            ) : (
              <div className="mt-3 divide-y">
                {members
                  .filter((m) => !selectedIds || selectedIds.has(m.id))
                  .map((member) => {
                    const connected = !!member.calendarConnection;
                    const isMe = member.id === currentUserId;
                    const perDay = rangeSlotsByMember.get(member.id) ?? [];

                    return (
                      <div key={member.id} className="py-3 first:pt-0 last:pb-0">
                        <div className="flex items-center gap-3">
                          <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">
                            {initialsOf(member.name)}
                          </div>
                          <p className="font-medium">
                            {member.name}
                            {isMe ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">(you)</span> : null}
                          </p>
                          {!connected ? (
                            <span className="text-xs text-muted-foreground">
                              Not connected
                              {isMe ? (
                                <>
                                  {" · "}
                                  <Link href="/settings/calendar" className="text-primary underline-offset-4 hover:underline">
                                    Connect
                                  </Link>
                                </>
                              ) : null}
                            </span>
                          ) : null}
                        </div>

                        {connected ? (
                          <div className="mt-2 space-y-1.5 pl-12">
                            {perDay.map(({ dateStr, slots }) => (
                              <div key={dateStr} className="flex flex-wrap items-center gap-1.5">
                                <span className="w-24 shrink-0 text-xs text-muted-foreground">
                                  {new Date(`${dateStr}T00:00:00Z`).toLocaleDateString("en-US", {
                                    timeZone: "UTC",
                                    weekday: "short",
                                    month: "short",
                                    day: "numeric",
                                  })}
                                </span>
                                {slots.length === 0 ? (
                                  <span className="text-xs text-muted-foreground">No open slots</span>
                                ) : (
                                  slots.map((slot, i) => (
                                    <span
                                      key={i}
                                      className="rounded-full border border-status-success-foreground/30 bg-status-success/20 px-2 py-0.5 text-xs font-medium text-status-success-foreground"
                                    >
                                      {formatTimeInTz(slot.start, tz)} – {formatTimeInTz(slot.end, tz)}
                                    </span>
                                  ))
                                )}
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
              </div>
            )}
          </CardContent>
        </Card>
      ) : (
        <>
          {hasDate && searchStart && searchEnd ? (
            <Card className="mt-4">
            <CardContent>
              <p className="flex items-center gap-1.5 text-sm font-medium">
                <CalendarClock className="size-4" />
                Suggested times everyone&apos;s free
              </p>
              {consideredConnectedCount === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  None of the selected people have connected their Google Calendar yet.
                </p>
              ) : freeSlots.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  No common free slot found between {fromStr} and {toStr} for the selected people.
                </p>
              ) : (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {freeSlots.map((slot, i) => (
                    <Link
                      key={i}
                      href={`/team?${new URLSearchParams({
                        tab: "availability",
                        date: params.date!,
                        tz,
                        ...(params.members ? { members: params.members } : {}),
                        from: hhmmInTz(slot.start, tz),
                        to: hhmmInTz(slot.end, tz),
                      }).toString()}`}
                      className="rounded-full border border-status-success-foreground/30 bg-status-success/20 px-2.5 py-1 text-xs font-medium text-status-success-foreground hover:bg-status-success/30"
                    >
                      {formatTimeInTz(slot.start, tz)} – {formatTimeInTz(slot.end, tz)}
                    </Link>
                  ))}
                </div>
              )}
            </CardContent>
            </Card>
          ) : null}

          <div className="mt-4 divide-y rounded-lg border">
            {members.length === 0 ? (
              <EmptyState icon={Users} title="No team members yet." />
            ) : (
              members.map((member, i) => {
                const connected = !!member.calendarConnection;
                const theirBlocks = blocksByMember.get(member.id) ?? [];
                const busyInWindow = hasDate && connected && theirBlocks.some((b) => b.start < searchEnd! && b.end > searchStart!);
                const isMe = member.id === currentUserId;

                let pill: { tone: "success" | "danger" | "neutral"; label: string };
                if (!hasDate) pill = { tone: "neutral", label: connected ? "Connected" : "Not connected" };
                else if (!connected) pill = { tone: "neutral", label: "Not connected" };
                else if (busyInWindow) pill = { tone: "danger", label: "Busy" };
                else pill = { tone: "success", label: "Available" };

                const row = (
                  <div
                    style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}
                    className="flex animate-in items-center justify-between gap-3 fade-in slide-in-from-bottom-1 px-4 py-3 duration-300"
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">
                        {initialsOf(member.name)}
                      </div>
                      <p className="font-medium">
                        {member.name}
                        {isMe ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">(you)</span> : null}
                      </p>
                    </div>
                    <div className="flex items-center gap-3">
                      {isMe && !connected ? (
                        <Link
                          href="/settings/calendar"
                          className="text-xs text-primary underline-offset-4 hover:underline"
                        >
                          Connect
                        </Link>
                      ) : null}
                      <StatusPillBase tone={pill.tone} label={pill.label} />
                    </div>
                  </div>
                );

                if (!hasDate || !connected || !day) {
                  return <div key={member.id}>{row}</div>;
                }

                return (
                  <details key={member.id} className="group">
                    <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">{row}</summary>
                    <div className="px-4 pb-3">
                      <AvailabilityDayTimeline day={day} busyBlocks={theirBlocks} />
                    </div>
                  </details>
                );
              })
            )}
          </div>

          {!hasDate ? <p className="mt-4 text-sm text-muted-foreground">Pick a date above to see who&apos;s free.</p> : null}
        </>
      )}
    </div>
  );
}
