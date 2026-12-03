/** The plain-English guide uploaded to the vault root (README-HOW-TO-READ-THIS-BACKUP.txt). */
export const README_FILE = "README-HOW-TO-READ-THIS-BACKUP.txt";

export const README_TEXT = `HOW TO READ THIS BACKUP

This Drive holds a safety copy of the Venture Practices project management app.
Every night the app copies its whole database and the files people uploaded into
here. If the app is ever lost, this is enough to build it again.

WHAT IS IN HERE

  daily/          One folder per night, named by date (2026-12-03): the database
                  tables, a list of the uploaded files, and manifest.json, which
                  is always written LAST. A night with no manifest.json did not
                  finish, so do not rely on it.
  monthly/        A longer-lasting copy of the first finished night of each month.
  blobs/          The uploaded files (pictures, videos, PDFs), each kept once and
                  shared by every night that uses it. Locked ones end in .enc.
  vault-key.json  The lock on this backup. Safe to keep here: it is useless
                  without the secret key below.

A file that is too big to copy, or that could not be read that night, is not
copied. It is listed under "skipped" in that night's manifest.json instead.

THE FILES ARE LOCKED

Before anything leaves the app it is locked with a secret key called
BACKUP_ENCRYPTION_KEY. The key is kept OUTSIDE Drive (in the app's settings on
Vercel and in the password manager), so nobody who gets into this Drive can read
the backup. If vault-key.json is here, everything this vault holds is locked, and
it can only be opened with that key. Keep a safe copy of it.

HOW TO OPEN A .json.gz FILE

It is a text file squeezed to save room. Once unlocked, unzip it (7-Zip on
Windows, double-click on a Mac) and open the .json file inside in any text editor.
The restore script does the unlocking and unzipping for you.

Please do not rename, move or delete anything in here: the app and the restore
script find files by their exact names.

IF THE APP IS GONE

Follow docs/backup-restore-runbook.md in the app's code repository. It explains,
step by step, how to rebuild the app and its database from this backup.
`;
