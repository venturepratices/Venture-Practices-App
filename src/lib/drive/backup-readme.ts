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
                  shared by every night that uses it. Locked ones end in .enc
                  or .enc.e followed by 16 letters and digits, and have
                  meaningless names, so the names show nothing about the
                  files. The locked file list of each night says which is
                  which, and the restore script reads it for you.
  vault-key.json  The lock on this backup. Safe to keep here: it is useless
                  without the secret key below.

A file that is too big to copy, or that could not be read that night, is not
copied. It is listed under "skipped" in that night's manifest.json instead. In
a locked backup it is listed as "hidden:" and a code instead of its name.

WHICH FILES ARE LOCKED

Once a secret key called BACKUP_ENCRYPTION_KEY is set, the app locks what it
writes here before it leaves the app: each night's database tables and list of
uploaded files, and every uploaded file it copies from then on (those end in
.enc). The key is kept OUTSIDE Drive (in the app's settings on Vercel and in the
password manager). vault-key.json is useless without it.

Not everything here is locked. Nights backed up before the key was set, and
uploaded files copied before the key was set (their names do not end in .enc),
stay readable to anyone who can open this Drive until a new vault is started.
Google Drive also keeps an older version of a replaced file for about 30 days,
so a night whose tables were locked after a readable attempt can still be read
from Drive's version history until then. The same goes for that night's list of
uploaded files when the key was set on the same day as a readable attempt.

Without the key, the locked files cannot be opened by anyone, the app and the
restore script included. If the key is lost, the locked part of this backup is
lost with it. Keep a safe copy of it.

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
