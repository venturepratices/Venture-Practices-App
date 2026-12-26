import { cache } from "react";
import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import type { Prisma } from "@/generated/prisma/client";
import { canSeeArchivedTask } from "@/lib/archived-task-snapshot";
import { passwordStampFits } from "@/lib/password-stamp";
import { CAPABILITIES, type Capability } from "@/lib/permission-catalog";
import { prisma } from "@/lib/prisma";

export { CAPABILITIES, type Capability };

/**
 * Central access-control helper. Two roles: Admin (bypasses everything,
 * including granting other people admin/permissions) and Member, gated by
 * ~22 granular per-feature capabilities + the ClientAccess join (WHICH
 * clients — a separate axis from WHAT actions). See the "Access management /
 * permissions" plan.
 *
 * Deliberately NOT auto-granted: every capability defaults false and stays
 * false until an admin explicitly checks it for that person, every time —
 * there's no "grandfathering" when a new capability is introduced.
 *
 * Authoritative permission data is read FRESH from the DB on every request
 * (wrapped in React cache() so it's a single query per request), deliberately
 * NOT threaded through the JWT — a JWT claim only refreshes at login, which
 * would let a revoked permission linger. Reading fresh means revoking access
 * (a client grant or a capability) takes effect on the user's very next action.
 */

export type Permissions = {
  userId: string;
  isAdmin: boolean;
  allClientsAccess: boolean;
  caps: Record<Capability, boolean>;
  clientIds: Set<string>;
  /** Still on a password an admin set for them: requireUser refuses until they pick their own. */
  mustChangePassword: boolean;
};

/** Thrown by the require* helpers; carries the HTTP status a route should return. */
export class PermissionError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "PermissionError";
    this.status = status;
  }
}

/**
 * Loads the current user's permissions fresh from the DB (deduped per
 * request). Null means signed out: no session, an account that has been
 * removed, or a session made with a password that has since been changed.
 */
export const loadPermissions = cache(async (): Promise<Permissions | null> => {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return null;

  const member = await prisma.teamMember.findUnique({
    where: { id: userId },
    select: {
      id: true,
      passwordHash: true, // only to check the session's stamp below, never returned
      mustChangePassword: true,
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
    },
  });
  if (!member || !passwordStampFits(session.user.passwordStamp, member.passwordHash)) return null;

  const caps = Object.fromEntries(CAPABILITIES.map((cap) => [cap, member[cap]])) as Record<Capability, boolean>;

  return {
    userId: member.id,
    isAdmin: member.isAdmin,
    allClientsAccess: member.allClientsAccess,
    caps,
    clientIds: new Set(member.clientAccess.map((c) => c.clientId)),
    mustChangePassword: member.mustChangePassword,
  };
});

function hasCapability(p: Permissions, cap: Capability): boolean {
  return p.isAdmin || p.caps[cap];
}

function hasClientAccess(p: Permissions, clientId: string): boolean {
  return p.isAdmin || p.allClientsAccess || p.clientIds.has(clientId);
}

// A private Task is visible ONLY to its creator — never in a shared list for
// anyone else, regardless of admin/allClientsAccess/capabilities (privacy
// here is about who created it, not what someone is otherwise allowed to
// see). AND this into every task-list query's existing `where` clause; the
// caller supplies the current viewer's id (null = no session, matches
// nothing private).
export function taskVisibilityFilter(viewerId: string | null): Prisma.TaskWhereInput {
  return viewerId
    ? { OR: [{ isPrivate: false }, { isPrivate: true, createdById: viewerId }] }
    : { isPrivate: false };
}

// ActivityLog rows are polymorphic (entityType/entityId, no FK to Task), so a
// private task's activity can't be hidden with a join the way taskVisibilityFilter
// hides the task itself — this returns the ids to exclude by hand instead.
// Every caller that reads ActivityLog (or the agent's equivalent) must apply
// this, or another person's private task title/edits leak into a general feed.
//
// Archived private tasks count too: archiving deletes the Task row but keeps
// its log entries. So do private tasks whose creator has left (createdById
// null), which a plain "not this viewer" filter skips in SQL.
export async function hiddenPrivateTaskIds(viewerId: string | null): Promise<string[]> {
  const [live, archived] = await Promise.all([
    prisma.task.findMany({
      where: viewerId
        ? { isPrivate: true, OR: [{ createdById: null }, { createdById: { not: viewerId } }] }
        : { isPrivate: true },
      select: { id: true },
    }),
    prisma.archivedTask.findMany({
      where: { assignees: { path: ["isPrivate"], equals: true } },
      select: { originalTaskId: true, assignees: true },
    }),
  ]);
  return [
    ...live.map((r) => r.id),
    ...archived.filter((r) => !viewerId || !canSeeArchivedTask(r, viewerId)).map((r) => r.originalTaskId),
  ];
}

// --- Boolean variants: for server components / conditional UI. ---

export async function getPermissions(): Promise<Permissions | null> {
  return loadPermissions();
}

export async function isAdmin(): Promise<boolean> {
  const p = await loadPermissions();
  return !!p?.isAdmin;
}

export async function canAccessClient(clientId: string): Promise<boolean> {
  const p = await loadPermissions();
  return p ? hasClientAccess(p, clientId) : false;
}

export async function canUseCapability(cap: Capability): Promise<boolean> {
  const p = await loadPermissions();
  return p ? hasCapability(p, cap) : false;
}

// --- Throwing variants: for API routes and server actions. ---

export async function requireUser(): Promise<Permissions> {
  const p = await loadPermissions();
  if (!p) throw new PermissionError(401, "You need to be signed in.");
  // proxy.ts sends these people to /change-password, but it doesn't cover
  // /api. That page and its action don't come through here.
  if (p.mustChangePassword) {
    throw new PermissionError(403, "You're using a temporary password. Change your password first, then try again.");
  }
  return p;
}

export async function requireAdmin(): Promise<Permissions> {
  const p = await requireUser();
  if (!p.isAdmin) throw new PermissionError(403, "This action is for admins only.");
  return p;
}

export async function requireCapability(cap: Capability): Promise<Permissions> {
  const p = await requireUser();
  if (!hasCapability(p, cap)) throw new PermissionError(403, "You don't have access to this.");
  return p;
}

export async function requireClientAccess(clientId: string): Promise<Permissions> {
  const p = await requireUser();
  if (!hasClientAccess(p, clientId)) {
    throw new PermissionError(403, "You don't have access to this client.");
  }
  return p;
}

/**
 * Prisma `where` fragment to scope a list query to the caller's accessible
 * clients. `field` is the column holding the client id on the queried model
 * ("id" for Client itself, "clientId" for related models). Returns `{}` for
 * admins / all-access (unscoped), and an impossible filter if not signed in.
 */
export async function accessibleClientFilter(
  field: "id" | "clientId" = "id"
): Promise<Record<string, unknown>> {
  const p = await loadPermissions();
  if (!p) return { [field]: { in: [] as string[] } };
  if (p.isAdmin || p.allClientsAccess) return {};
  return { [field]: { in: [...p.clientIds] } };
}

/** Map a thrown PermissionError to a JSON response; rethrow anything else. */
export function toErrorResponse(error: unknown): NextResponse {
  if (error instanceof PermissionError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  throw error;
}

// --- Client-portal sessions (Slice 4b) ---
//
// A ClientUser is a real, authenticated Auth.js session — but a structurally
// different kind of user from TeamMember, deliberately kept out of the
// capability catalog above. Its entire access model is one rule: their own
// clientId, nothing else. Callers that need to accept EITHER a TeamMember or
// a ClientUser (the asset comment/decision routes) check both explicitly
// rather than through a shared helper, so each branch's authorization logic
// stays easy to audit in place.

export type ClientUserSession = { id: string; clientId: string; name: string | null };

/**
 * Read fresh from the DB like loadPermissions, and null for the same reasons:
 * a removed login, or one whose password has changed, stops working at once.
 */
export const getClientUserSession = cache(async (): Promise<ClientUserSession | null> => {
  const session = await auth();
  if (!session?.user?.isClientUser) return null;

  const clientUser = await prisma.clientUser.findUnique({
    where: { id: session.user.id },
    select: { id: true, name: true, clientId: true, passwordHash: true },
  });
  if (!clientUser || !passwordStampFits(session.user.passwordStamp, clientUser.passwordHash)) return null;
  return { id: clientUser.id, clientId: clientUser.clientId, name: clientUser.name };
});

export async function requireClientUserSession(): Promise<ClientUserSession> {
  const s = await getClientUserSession();
  if (!s) throw new PermissionError(401, "You need to be signed in as a client to view this.");
  return s;
}

export type AssetActor = {
  /** Prisma `where` fragment identifying this actor's own AssetReviewer row — lazily created if it doesn't exist yet. */
  reviewerWhere: { teamMemberId: string } | { clientUserId: string };
  /** For ActivityLog.actorId, which has an FK to TeamMember — null for a ClientUser actor, never their id. */
  actorId: string | null;
  actorName: string | null;
};

/**
 * The single choke point the asset comment/decision routes use to accept
 * EITHER a TeamMember session (gated by the usual capability catalog) OR a
 * ClientUser session (gated by exactly one rule: their own clientId, and the
 * asset must not be DRAFT). Kept as one small function rather than woven
 * into requireCapability/requireClientAccess themselves, so each call site
 * stays easy to audit — a reviewer of this code sees both branches at once.
 */
export async function resolveAssetActor(
  asset: { clientId: string; status: string },
  capability: Capability
): Promise<AssetActor> {
  const session = await auth();
  if (!session?.user) throw new PermissionError(401, "Unauthorized");

  if (session.user.isClientUser) {
    const clientUser = await requireClientUserSession();
    if (clientUser.clientId !== asset.clientId || asset.status === "DRAFT") {
      throw new PermissionError(403, "You don't have access to this asset.");
    }
    return { reviewerWhere: { clientUserId: clientUser.id }, actorId: null, actorName: clientUser.name };
  }

  await requireClientAccess(asset.clientId);
  await requireCapability(capability);
  return { reviewerWhere: { teamMemberId: session.user.id }, actorId: session.user.id, actorName: session.user.name ?? null };
}
