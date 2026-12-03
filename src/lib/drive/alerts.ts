import { absoluteUrlFor } from "@/lib/notification-links";
import { notifyChannel } from "@/lib/notify";
import { prisma } from "@/lib/prisma";
import { postSlackCard, resolveSlackUserId } from "@/lib/slack";
import { buildSlackCard, TIER_COLOR } from "@/lib/slack-card";

/**
 * Tells the admins on Slack that something is wrong with the backups. This is
 * the only file in src/lib/drive that uses the app's own modules (the `@/`
 * imports): it runs inside the app, never in the restore CLI.
 */

const BACKUPS_PAGE = "/ops/backups";

/**
 * DMs every admin who has a Slack account one card (kicker "Backup", the title
 * as the headline, the lines as bullets, a button to the Backups page). When
 * nobody could be reached, posts one summary to the team channel instead.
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
        await postSlackCard(slackUserId, card);
        delivered += 1;
      } catch {
        console.warn("alertAdmins: could not DM one admin, carrying on");
      }
    }

    if (delivered === 0) {
      await notifyChannel({ title: message.title, lines: message.lines, linkPath: BACKUPS_PAGE });
    }
  } catch {
    console.warn("alertAdmins failed, continuing without it");
  }
}
