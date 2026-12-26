import Link from "next/link";
import { Suspense } from "react";
import { notFound } from "next/navigation";
import { Archive, GitBranch, StickyNote, Users } from "lucide-react";

import { Prisma } from "@/generated/prisma/client";
import { canSeeArchivedTask } from "@/lib/archived-task-snapshot";
import { campaignLabel } from "@/lib/campaign-stage";
import { canUseCapability, getPermissions, type Permissions } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { formatDateTime, endOfDay, startOfDay } from "@/lib/utils";
import { ArchiveFilters } from "@/components/archive/archive-filters";
import { ArchivedTaskDetailPanel } from "@/components/archive/archived-task-detail-panel";
import { ArchivedTaskRow } from "@/components/archive/archived-task-row";
import { RestoreArchivedEntityButton } from "@/components/archive/restore-archived-entity-button";
import { InfoTip } from "@/components/info-tip";
import { EmptyState } from "@/components/ui/empty-state";

type SearchParams = {
  tab?: string;
  q?: string;
  status?: string;
  clientName?: string;
  deletedById?: string;
  deletedFrom?: string;
  deletedTo?: string;
};

// Archived work in the clients this viewer can access, plus internal
// (no-client) work, which every staff member can see while it is live. Admins
// and all-clients staff are not limited. The archive's detail and restore
// routes apply the same rule, so every row listed here can be opened.
function archivedClientScope(viewer: Permissions) {
  if (viewer.isAdmin || viewer.allClientsAccess) return {};
  return { OR: [{ clientId: null }, { clientId: { in: [...viewer.clientIds] } }] };
}

// The archive's task privacy rule (canSeeArchivedTask) as a query, so other
// people's private tasks never take up the page's 100 rows: a snapshot with no
// privacy record (an old one, public), a public one, or one this viewer
// created. Privacy sits inside the assignees JSON. Prisma turns the first
// branch into "IS NULL" on that JSON path, which also matches an old plain
// array or a null column; testing "isPrivate is not true" instead would drop
// those rows, because SQL treats a comparison with NULL as unknown.
function archivedTaskVisibleTo(viewerId: string): Prisma.ArchivedTaskWhereInput {
  return {
    OR: [
      { assignees: { path: ["isPrivate"], equals: Prisma.DbNull } },
      { assignees: { path: ["isPrivate"], equals: false } },
      { assignees: { path: ["createdById"], equals: viewerId } },
    ],
  };
}

export default async function ArchivePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const viewer = await getPermissions();
  if (!viewer || !(await canUseCapability("canViewArchive"))) notFound();

  const params = await searchParams;
  const tab =
    params.tab === "campaigns" || params.tab === "projects" || params.tab === "notes" || params.tab === "meetings"
      ? params.tab
      : "tasks";

  return (
    <div>
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          Archive
          <InfoTip>
            Deleted tasks, Direct Mail campaigns, and projects are never truly gone — they land here with their final
            details, recoverable with one click.
          </InfoTip>
        </h1>
        <p className="mt-1 text-muted-foreground">Nothing here is ever truly lost.</p>
      </div>

      <div className="mt-4 flex gap-1 border-b">
        <Link
          href="/archive?tab=tasks"
          className={`border-b-2 px-3 py-2 text-sm font-medium ${
            tab === "tasks" ? "border-primary text-foreground" : "border-transparent text-muted-foreground"
          }`}
        >
          Tasks
        </Link>
        <Link
          href="/archive?tab=campaigns"
          className={`border-b-2 px-3 py-2 text-sm font-medium ${
            tab === "campaigns" ? "border-primary text-foreground" : "border-transparent text-muted-foreground"
          }`}
        >
          Direct Mail
        </Link>
        <Link
          href="/archive?tab=projects"
          className={`border-b-2 px-3 py-2 text-sm font-medium ${
            tab === "projects" ? "border-primary text-foreground" : "border-transparent text-muted-foreground"
          }`}
        >
          Projects
        </Link>
        <Link
          href="/archive?tab=notes"
          className={`border-b-2 px-3 py-2 text-sm font-medium ${
            tab === "notes" ? "border-primary text-foreground" : "border-transparent text-muted-foreground"
          }`}
        >
          Notes
        </Link>
        <Link
          href="/archive?tab=meetings"
          className={`border-b-2 px-3 py-2 text-sm font-medium ${
            tab === "meetings" ? "border-primary text-foreground" : "border-transparent text-muted-foreground"
          }`}
        >
          Meeting Notes
        </Link>
      </div>

      {tab === "tasks" ? (
        <TasksTab params={params} viewer={viewer} />
      ) : tab === "campaigns" ? (
        <CampaignsTab viewer={viewer} />
      ) : tab === "projects" ? (
        <ProjectsTab viewer={viewer} />
      ) : tab === "notes" ? (
        <ClientNotesTab viewer={viewer} />
      ) : (
        <MeetingNotesTab viewer={viewer} />
      )}
    </div>
  );
}

async function TasksTab({ params, viewer }: { params: SearchParams; viewer: Permissions }) {
  const scope = archivedClientScope(viewer);
  const visible = { ...scope, AND: [archivedTaskVisibleTo(viewer.userId)] };
  const where: Prisma.ArchivedTaskWhereInput = { ...visible };
  if (params.q) where.title = { contains: params.q, mode: "insensitive" };
  // The label the row shows, not the old ArchivedTask.status column, which no
  // longer follows a task's real status.
  if (params.status) where.statusLabel = params.status;
  if (params.clientName === "INTERNAL") where.clientName = null;
  else if (params.clientName) where.clientName = params.clientName;
  if (params.deletedById) where.deletedById = params.deletedById;
  if (params.deletedFrom || params.deletedTo) {
    where.deletedAt = {
      ...(params.deletedFrom ? { gte: startOfDay(params.deletedFrom) } : {}),
      ...(params.deletedTo ? { lte: endOfDay(params.deletedTo) } : {}),
    };
  }

  const [recentTasks, clientNameRows, statusLabelRows, teamMembers] = await Promise.all([
    prisma.archivedTask.findMany({
      where,
      orderBy: { deletedAt: "desc" },
      take: 100,
      include: { deletedBy: { select: { name: true } } },
    }),
    prisma.archivedTask.findMany({
      where: { ...visible, clientName: { not: null } },
      distinct: ["clientName"],
      select: { clientName: true },
      orderBy: { clientName: "asc" },
    }),
    prisma.archivedTask.findMany({
      where: { ...visible, statusLabel: { not: null } },
      distinct: ["statusLabel"],
      select: { statusLabel: true },
      orderBy: { statusLabel: "asc" },
    }),
    prisma.teamMember.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  // The query already leaves out other people's private tasks; this applies
  // the exact rule the detail and restore routes use, so every row opens.
  const archivedTasks = recentTasks.filter((task) => canSeeArchivedTask(task, viewer.userId));

  const clientNames = clientNameRows.map((row) => row.clientName).filter((name): name is string => Boolean(name));
  const statusLabels = statusLabelRows.map((row) => row.statusLabel).filter((label): label is string => Boolean(label));
  const hasFilters = Boolean(
    params.q || params.status || params.clientName || params.deletedById || params.deletedFrom || params.deletedTo
  );

  return (
    <div>
      <div className="mt-4">
        <ArchiveFilters statusLabels={statusLabels} clientNames={clientNames} teamMembers={teamMembers} />
      </div>

      <div className="mt-4 rounded-lg border divide-y">
        {archivedTasks.length === 0 ? (
          <EmptyState
            icon={Archive}
            title={hasFilters ? "No archived tasks match these filters." : "No deleted tasks to show."}
          />
        ) : (
          archivedTasks.map((task, i) => (
            <ArchivedTaskRow key={task.id} task={task} delayMs={Math.min(i * 40, 400)} />
          ))
        )}
      </div>

      <Suspense fallback={null}>
        <ArchivedTaskDetailPanel />
      </Suspense>
    </div>
  );
}

async function CampaignsTab({ viewer }: { viewer: Permissions }) {
  const archivedCampaigns = await prisma.archivedCampaign.findMany({
    where: archivedClientScope(viewer),
    orderBy: { deletedAt: "desc" },
    take: 100,
    include: { deletedBy: { select: { name: true } } },
  });

  return (
    <div className="mt-4 rounded-lg border divide-y">
      {archivedCampaigns.length === 0 ? (
        <EmptyState icon={Archive} title="No deleted Direct Mail campaigns." />
      ) : (
        archivedCampaigns.map((campaign, i) => (
          <div
            key={campaign.id}
            style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}
            className="flex animate-in items-center justify-between gap-3 fade-in slide-in-from-bottom-1 px-4 py-3 duration-300"
          >
            <div>
              <p className="font-medium">{campaignLabel(campaign)}</p>
              <p className="text-sm text-muted-foreground">{campaign.clientName ?? "Unknown client"}</p>
              <p className="text-xs text-muted-foreground">
                Deleted {formatDateTime(campaign.deletedAt)}
                {campaign.deletedBy ? ` by ${campaign.deletedBy.name}` : ""}
              </p>
            </div>
            <RestoreArchivedEntityButton
              restoreUrl={`/api/archived-campaigns/${campaign.id}/restore`}
              confirmMessage={`Restore "${campaignLabel(campaign)}" back to ${campaign.clientName ?? "its client"}?`}
            />
          </div>
        ))
      )}
    </div>
  );
}

async function ProjectsTab({ viewer }: { viewer: Permissions }) {
  const archivedInstances = await prisma.archivedWorkflowInstance.findMany({
    where: archivedClientScope(viewer),
    orderBy: { deletedAt: "desc" },
    take: 100,
    include: { deletedBy: { select: { name: true } } },
  });

  return (
    <div className="mt-4 rounded-lg border divide-y">
      {archivedInstances.length === 0 ? (
        <EmptyState icon={GitBranch} title="No deleted projects." />
      ) : (
        archivedInstances.map((instance, i) => (
          <div
            key={instance.id}
            style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}
            className="flex animate-in items-center justify-between gap-3 fade-in slide-in-from-bottom-1 px-4 py-3 duration-300"
          >
            <div>
              <p className="font-medium">{instance.name}</p>
              <p className="text-sm text-muted-foreground">
                {instance.clientName ?? "Internal"}
                {instance.archivedTaskCount > 0
                  ? ` — ${instance.archivedTaskCount} task${instance.archivedTaskCount === 1 ? "" : "s"} archived alongside it`
                  : ""}
              </p>
              <p className="text-xs text-muted-foreground">
                Deleted {formatDateTime(instance.deletedAt)}
                {instance.deletedBy ? ` by ${instance.deletedBy.name}` : ""}
              </p>
            </div>
            <RestoreArchivedEntityButton
              restoreUrl={`/api/archived-workflow-instances/${instance.id}/restore`}
              confirmMessage={`Restore "${instance.name}"? Its archived tasks (if any) are restored separately from the Tasks tab.`}
            />
          </div>
        ))
      )}
    </div>
  );
}

async function ClientNotesTab({ viewer }: { viewer: Permissions }) {
  const archivedNotes = await prisma.archivedClientNote.findMany({
    where: archivedClientScope(viewer),
    orderBy: { deletedAt: "desc" },
    take: 100,
    include: { deletedBy: { select: { name: true } } },
  });

  return (
    <div className="mt-4 rounded-lg border divide-y">
      {archivedNotes.length === 0 ? (
        <EmptyState icon={StickyNote} title="No deleted notes." />
      ) : (
        archivedNotes.map((note, i) => (
          <div
            key={note.id}
            style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}
            className="flex animate-in items-center justify-between gap-3 fade-in slide-in-from-bottom-1 px-4 py-3 duration-300"
          >
            <div className="min-w-0">
              <p className="line-clamp-2 text-sm">{note.body}</p>
              <p className="text-sm text-muted-foreground">{note.clientName ?? "Unknown client"}</p>
              <p className="text-xs text-muted-foreground">
                Deleted {formatDateTime(note.deletedAt)}
                {note.deletedBy ? ` by ${note.deletedBy.name}` : ""}
              </p>
            </div>
            <RestoreArchivedEntityButton
              restoreUrl={`/api/archived-client-notes/${note.id}/restore`}
              confirmMessage={`Restore this note back to ${note.clientName ?? "its client"}?`}
            />
          </div>
        ))
      )}
    </div>
  );
}

async function MeetingNotesTab({ viewer }: { viewer: Permissions }) {
  const archivedMeetingNotes = await prisma.archivedMeetingNote.findMany({
    where: archivedClientScope(viewer),
    orderBy: { deletedAt: "desc" },
    take: 100,
    include: { deletedBy: { select: { name: true } } },
  });

  return (
    <div className="mt-4 rounded-lg border divide-y">
      {archivedMeetingNotes.length === 0 ? (
        <EmptyState icon={Users} title="No deleted meeting notes." />
      ) : (
        archivedMeetingNotes.map((note, i) => (
          <div
            key={note.id}
            style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}
            className="flex animate-in items-center justify-between gap-3 fade-in slide-in-from-bottom-1 px-4 py-3 duration-300"
          >
            <div className="min-w-0">
              <p className="font-medium">{note.title}</p>
              <p className="text-sm text-muted-foreground">{note.clientName ?? "Unknown client"}</p>
              <p className="text-xs text-muted-foreground">
                Deleted {formatDateTime(note.deletedAt)}
                {note.deletedBy ? ` by ${note.deletedBy.name}` : ""}
              </p>
            </div>
            <RestoreArchivedEntityButton
              restoreUrl={`/api/archived-meeting-notes/${note.id}/restore`}
              confirmMessage={`Restore "${note.title}" back to ${note.clientName ?? "its client"}?`}
            />
          </div>
        ))
      )}
    </div>
  );
}
