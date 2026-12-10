import { agoText, daysBetween, formatRunDate, plural } from "@/components/ops/backups/format";
import type { BackupDashboard, BackupDashboardData } from "@/lib/drive/dashboard-types";

/**
 * The words of the health banner at the top of the page: one of Safe, Needs a look, Not safe (from `health`), or
 * the two states with no health to report (not set up, could not load). Plain sentences for a person who is not
 * technical. The only text copied from the data is `health.reasons` (full sentences the loader wrote) and the
 * loader's fixed error sentence.
 */

export type BannerTone = "ok" | "warn" | "bad" | "info";

export type BannerCopy = {
  tone: BannerTone;
  icon: "shield-check" | "triangle-alert" | "shield-alert" | "plug";
  eyebrow: string;
  title: string;
  body: string;
  /** A short heading and bullet lines under the body, or an empty list. */
  listTitle: string;
  list: string[];
  /** Extra lines under the list. */
  hints: string[];
  /** Offer a link down to "How your data is protected". */
  linkToProtection: boolean;
};

const MISSING_JSON = "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON";
const MISSING_FOLDER = "GOOGLE_DRIVE_BACKUP_FOLDER_ID";

export function notSetUpCopy(missing: string[]): BannerCopy {
  const which =
    missing.includes(MISSING_JSON) && missing.includes(MISSING_FOLDER)
      ? "Two settings are missing, so the app cannot sign in to Google or find the Drive folder."
      : missing.includes(MISSING_FOLDER)
        ? "One setting is missing, so the app does not know which Drive folder to use."
        : missing.includes(MISSING_JSON)
          ? "One setting is missing, so the app cannot sign in to Google."
          : "A setting is missing, so the app cannot reach the Drive folder.";
  return {
    tone: "info",
    icon: "plug",
    eyebrow: "Not set up yet",
    title: "Backups cannot start yet",
    body: `${which} Finish the steps below, then press Back up now.`,
    listTitle: "",
    list: [],
    hints: [],
    linkToProtection: false,
  };
}

export function loadErrorCopy(sentence: string): BannerCopy {
  return {
    tone: "warn",
    icon: "triangle-alert",
    eyebrow: "Could not load",
    title: "The backups could not be loaded",
    body: sentence,
    listTitle: "",
    list: [],
    hints: ["Your backups are not affected. Press Refresh to try again."],
    linkToProtection: false,
  };
}

/** How many protections the page lists as not in place. */
function layersNeedingALook(data: BackupDashboardData): number {
  return data.layers.filter((layer) => layer.state === "off").length;
}

export function healthCopy(data: BackupDashboardData): BannerCopy {
  const { health, generatedAt } = data;
  const newest = data.rows.find((row) => row.runId === health.lastCompleteRunId) ?? null;

  if (health.status === "ok") {
    return {
      tone: "ok",
      icon: "shield-check",
      eyebrow: "Safe",
      title: data.lastCompleteAt ? `Last backup ${agoText(data.lastCompleteAt, generatedAt)}` : health.lastCompleteRunId ? `Last backup on ${formatRunDate(health.lastCompleteRunId)}` : "Backups are running",
      body: "Everything was copied and double-checked.",
      listTitle: "",
      list: [],
      hints: [],
      linkToProtection: false,
    };
  }

  if (health.status === "warning") {
    const partial = newest?.status === "partial";
    const left = newest?.skippedFiles ?? 0;
    const hints: string[] = [];
    if (partial) {
      hints.push("A file over 200 MB is never copied. Other files that could not be read are tried again by the next nightly backup. The page shows how many were left out, not which ones.");
    }
    const off = layersNeedingALook(data);
    if (off > 0) hints.push(`${plural(off, "protection")} also ${off === 1 ? "needs" : "need"} a look.`);
    return {
      tone: "warn",
      icon: "triangle-alert",
      eyebrow: "Needs a look",
      title: partial ? "The latest backup is partial" : "Your backups need a look",
      body: partial
        ? `All your records were saved, but ${left > 0 ? plural(left, "file") : "some files"} could not be copied.`
        : "Backups are still running, but something needs your attention.",
      listTitle: "What needs a look",
      list: health.reasons,
      hints,
      linkToProtection: off > 0,
    };
  }

  const days = health.lastCompleteRunId ? daysBetween(health.lastCompleteRunId, generatedAt) : null;
  const email = data.where.serviceAccountEmail;
  const retry = email
    ? `Press Back up now to try again. If it fails again, check that the Drive is still shared with ${email}.`
    : "Press Back up now to try again. If it fails again, check that the Drive is still shared with the backup account.";
  if (health.lastCompleteRunId === null) {
    return {
      tone: "bad",
      icon: "shield-alert",
      eyebrow: "Not safe",
      title: "No complete backup yet",
      body: "Nothing has been saved to Google Drive yet, so the app's data is not protected by a backup.",
      listTitle: "What we know",
      list: health.reasons,
      hints: [retry],
      linkToProtection: false,
    };
  }
  if (days !== null && days >= 2) {
    return {
      tone: "bad",
      icon: "shield-alert",
      eyebrow: "Not safe",
      title: `No complete backup for ${plural(days, "day")}`,
      body: `The last complete backup was on ${formatRunDate(health.lastCompleteRunId)}. Anything new since then is not protected yet.`,
      listTitle: "What we know",
      list: health.reasons,
      hints: [retry],
      linkToProtection: false,
    };
  }
  return {
    tone: "bad",
    icon: "shield-alert",
    eyebrow: "Not safe",
    title: "The backup vault has a problem",
    body: "A recent backup exists, but something is wrong with the vault. Read the lines below.",
    listTitle: "What we know",
    list: health.reasons,
    hints: [retry],
    linkToProtection: false,
  };
}

export function bannerCopy(dashboard: BackupDashboard): BannerCopy {
  if (!dashboard.configured) return notSetUpCopy(dashboard.missing);
  if (dashboard.loadError !== null) return loadErrorCopy(dashboard.loadError);
  return healthCopy(dashboard);
}
