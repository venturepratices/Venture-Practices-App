import { absoluteUrlFor } from "@/lib/notification-links";
import { notifyChannel } from "@/lib/notify";
import { prisma } from "@/lib/prisma";
import { postSlackCard, resolveSlackUserId } from "@/lib/slack";
import { buildSlackCard, TIER_COLOR } from "@/lib/slack-card";

/**
 * Tells the admins that something is wrong with the backups. This is
 * the only file in src/lib/drive that uses the app's own modules (the `@/`
 * imports): it runs inside the app, never in the restore CLI.
 */

const BACKUPS_PAGE = "/ops/backups";
/** The in-app row's text: the title and the lines on one line, kept short. */
const MAX_IN_APP_MESSAGE = 500;

/**
 * DMs every admin who has a Slack account one card (kicker "Backup", the title
 * as the headline, the lines as bullets, a button to the Backups page). A DM
 * counts as delivered only when Slack really took it (postSlackCard answers
 * true); when none was delivered, posts one summary to the team channel
 * instead. ALSO writes one in-app notification per admin, whatever Slack did,
 * so a trace is left in the app even when Slack is down.
 *
 * Never throws: an alert that broke the backup it reports on would be worse
 * than none. Logs a fixed message only, because the lines can hold counts and
 * reasons that do not belong in logs.
 */
export async function alertAdmins(message: { title: string; lines: string[] }): Promise<void> {
  try {
    const admins = await prisma.teamMember.findMany({
      where: { isAdmin: true },
      select: { id: true, email: true, slackUserId: true },
    });

    // Slack rejects a button whose link is not absolute (the web address may be unset), and that would lose the whole alert.
    const url = absoluteUrlFor(BACKUPS_PAGE);
    const hasLink = /^https?:\/\//.test(url);
    const card = buildSlackCard({
      kicker: "Backup",
      headline: message.title,
      bullets: message.lines,
      color: TIER_COLOR.CRITICAL,
      buttonLabel: hasLink ? "Open Backups" : null,
      buttonUrl: hasLink ? url : null,
    });

    let delivered = 0;
    for (const admin of admins) {
      try {
        const slackUserId = await resolveSlackUserId(admin);
        if (!slackUserId) continue;
        // postSlackCard never throws and answers false when Slack refused or could not be reached.
        if ((await postSlackCard(slackUserId, card)) === true) delivered += 1;
      } catch {
        console.warn("alertAdmins: could not DM one admin, carrying on");
      }
    }

    await writeInAppTrace(admins, message);

    if (delivered === 0) {
      await notifyChannel({ title: message.title, lines: message.lines, linkPath: BACKUPS_PAGE });
    }
  } catch {
    console.warn("alertAdmins failed, continuing without it");
  }
}

/**
 * One in-app notification per admin (the same kind of row the sales bot alerts write for admins), so
 * the alert is still in the app when Slack was down. Written directly rather than through notify():
 * notify() skips anyone who muted the notification category, and this trace must not depend on that.
 * A failed write is logged with a fixed message and never fails the backup.
 */
async function writeInAppTrace(admins: { id: string }[], message: { title: string; lines: string[] }): Promise<void> {
  if (admins.length === 0) return;
  try {
    const details = message.lines.join(" ");
    const text = (details ? `${message.title}: ${details}` : message.title).slice(0, MAX_IN_APP_MESSAGE);
    await prisma.notification.createMany({
      data: admins.map((admin) => ({
        recipientId: admin.id,
        type: "BOT_ALERT" as const,
        entityType: "BackupVault",
        entityId: "google-drive",
        entityLabel: "Google Drive backup",
        message: text,
        linkPath: BACKUPS_PAGE,
      })),
    });
  } catch {
    console.warn("alertAdmins: could not write the in-app notifications, carrying on");
  }
}
