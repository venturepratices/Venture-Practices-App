import { notFound } from "next/navigation";

import { BackupsView } from "@/components/ops/backups/backups-view";
import { loadBackupDashboard } from "@/lib/drive/dashboard";
import type { BackupDashboard } from "@/lib/drive/dashboard-types";
import { isAdmin } from "@/lib/permissions";

// Reading the vault asks Google Drive a couple of hundred questions, and the three actions on this page (Back up
// now, the check, the practice restore) run inside this same limit. 60 seconds is the most the plan allows here.
export const maxDuration = 60;

/** Shown when the loader itself throws (it is written never to). A fixed sentence: the error is never shown. */
const LOAD_FAILED = "The backup page could not load just now. Try again in a minute.";

/**
 * The Backups page: the Google Drive backup vault at a glance. Admins only; anyone else gets the not-found page
 * and nothing is read. See src/components/ops/backups for what is drawn and src/lib/drive/dashboard.ts for the data.
 */
export default async function BackupsPage() {
  if (!(await isAdmin())) notFound();

  let dashboard: BackupDashboard;
  try {
    dashboard = await loadBackupDashboard();
  } catch {
    dashboard = { configured: true, loadError: LOAD_FAILED };
  }
  return <BackupsView dashboard={dashboard} />;
}
