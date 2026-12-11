/**
 * Errors every part of the Drive vault shares, so the Google store, the backup
 * run and the cron route all throw and catch the SAME classes (two copies of a
 * class make `instanceof` quietly false).
 */

/** Plain-English advice shown to DJ when Drive refuses to store the backup. */
export const HINT_SHARED_DRIVE =
  "This looks like a normal My Drive folder. Google service accounts cannot own files there. Put the backup folder in a Shared Drive and add the service account as Contributor or higher.";
export const HINT_CONTRIBUTOR =
  "The service account needs Contributor or higher on the Shared Drive, and the backup folder must be inside it.";

/** Drive refused for a permission or storage-quota reason; `hint` says what to change. */
export class DriveAccessError extends Error {
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.name = "DriveAccessError";
    this.hint = hint;
  }
}

/** Drive stored different bytes than were sent. */
export class DriveIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriveIntegrityError";
  }
}
