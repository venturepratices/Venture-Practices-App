"use server";

import bcrypt from "bcryptjs";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";

import { auth, signOut, updateSession } from "@/lib/auth";
import { logActivity } from "@/lib/activity-log";
import { recheckPassword } from "@/lib/password-recheck";
import { passwordStamp } from "@/lib/password-stamp";
import { prisma } from "@/lib/prisma";

export type ChangePasswordState = { error: string | null };

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password"),
  newPassword: z.string().min(8, "New password must be at least 8 characters"),
});

/**
 * The way out of /change-password for someone who can't finish it (no temporary
 * password, or the account is gone). The proxy sends every other page back
 * here, so signing out has to work from this one.
 */
export async function signOutAction(): Promise<void> {
  await signOut({ redirectTo: "/login" });
}

export async function changePasswordAction(
  _prevState: ChangePasswordState,
  formData: FormData
): Promise<ChangePasswordState> {
  const session = await auth();
  if (!session?.user?.id) {
    return { error: "You need to be signed in." };
  }

  const parsed = changePasswordSchema.safeParse({
    currentPassword: formData.get("currentPassword"),
    newPassword: formData.get("newPassword"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Invalid input." };
  }

  const requestHeaders = await headers();

  if (session.user.isClientUser) {
    const clientUser = await prisma.clientUser.findUnique({ where: { id: session.user.id } });
    if (!clientUser) return { error: "Account not found." };

    const check = await recheckPassword(clientUser.id, parsed.data.currentPassword, clientUser.passwordHash, requestHeaders);
    if (!check.ok) return { error: check.lockedMessage ?? "Your current password isn't right." };

    const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
    await prisma.clientUser.update({
      where: { id: clientUser.id },
      data: { passwordHash, mustChangePassword: false },
    });
    await logActivity({
      actorId: null,
      actorName: clientUser.name,
      entityType: "ClientUser",
      entityId: clientUser.id,
      entityLabel: clientUser.name,
      clientId: clientUser.clientId,
      action: "password_changed",
      description: `${clientUser.name} changed their password`,
    });
    await updateSession({ user: { passwordStamp: passwordStamp(passwordHash) } });
    redirect("/portal");
  }

  const member = await prisma.teamMember.findUnique({ where: { id: session.user.id } });
  if (!member) {
    return { error: "Account not found." };
  }

  const check = await recheckPassword(member.id, parsed.data.currentPassword, member.passwordHash, requestHeaders);
  if (!check.ok) {
    return { error: check.lockedMessage ?? "Your current password isn't right." };
  }

  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  await prisma.teamMember.update({
    where: { id: member.id },
    data: { passwordHash, mustChangePassword: false },
  });

  await logActivity({
    actorId: member.id,
    actorName: member.name,
    entityType: "TeamMember",
    entityId: member.id,
    entityLabel: member.name,
    clientId: null,
    action: "password_changed",
    description: `${member.name} changed their password`,
  });

  // Keeps this browser signed in: the new password ends every other session
  // (see src/lib/password-stamp.ts). The jwt callback re-reads the rest.
  await updateSession({ user: { passwordStamp: passwordStamp(passwordHash) } });

  redirect("/dashboard");
}
