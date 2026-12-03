# Google Drive Backup Vault Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every day, copy every database row and every Vercel Blob file into a Google Drive vault DJ owns, protected in layers (locked before it leaves the app, add-only for the app, a second copy in a different Google account, read-back checks, an independent watcher), keep 30 daily and 12 monthly copies, and prove with a tested restore that a brand-new app and a brand-new Postgres can be rebuilt from the vault alone.

**Architecture:** One `DriveStore` interface (list, upload, download, copy, trash, capabilities) with three implementations: Google Drive (production), in-memory (unit tests), local folder (offline restore from a downloaded copy). A resumable "tick" does the work in time-boxed slices (database, then files, then a manifest written last), driven by a daily Vercel cron plus an `after()` self-trigger. Everything written to Drive is encrypted on our side (AES-256-GCM, a vault data key wrapped by a master key that never lives in Drive). The app's Drive identity can add files but not delete them; deletion rights sit with a guardian script in DJ's own Google account, which is also an independent dead-man's-switch watcher. An optional mirror copies each finished run to a second vault in a different Google account. The restore is a library plus a CLI that verifies checksums and authentication tags, restores into a target Postgres, and compares every table to the manifest.

**Tech Stack:** Next.js 16 route handlers + `after()`, Prisma 7, `googleapis` (already installed), `@vercel/blob`, Node `zlib`/`crypto`, vitest. Dev-only: `@prisma/adapter-pg`, `pg`, `@types/pg` (already added in commit 431002a) so a replacement operator and CI can restore into any plain Postgres.

**Spec:** The task brief from the session that started this one (DJ's words: "a vault in there for all of our information in the app so that it can have a safety back up if ever the app got unexpectedly destroyed or gone"), DJ's follow-up on 2026-12-03 ("secured like it has several back ups before the main one... research online for best practices then do it and apply it"), and `docs/safety-and-backup-audit-2026-11-14.md` weak points 1 to 5. Standing rules: `feedback_bulletproof_app`, `feedback_dj_handles_all_secrets`, `feedback_prototype_before_building_ui`, `feedback_always_mobile_optimized`.

## Research behind the layers

| Best practice found | Source | What we apply |
|---|---|---|
| 3-2-1-1-0: three copies, two storage types, one off-site, one copy out of an attacker's reach (immutable or offline), zero errors (verified recovery, not "the job finished") | [Datto](https://www.datto.com/blog/3-2-1-1-0-backup-rule/), [ManageEngine](https://www.manageengine.com/ad-recovery-manager/blog/32110-backup-rule-strengthening-data-protection-against-ransomware.html), [AvePoint](https://www.avepoint.com/blog/backup/what-is-the-3-2-1-backup-rule) | Layers below; add-only app identity; read-back verification; quarterly cold copy to a disk |
| Encrypt backups; limit access to backups separately from production; grant delete and restore rights only to roles that need them | [AWS Well-Architected REL09-BP02](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel_backing_up_data_secured_backups_data.html) | Client-side AES-256-GCM; Contributor-only app identity; deletion only by the guardian |
| Envelope encryption: data key wrapped by a master key the owner controls; never store keys beside the encrypted data | [Rubrik](https://www.rubrik.com/blog/technology/26/8/your-backups-encrypted-before-they-ever-leave-for-the-cloud?utm_eb=corp), [OneUptime](https://oneuptime.com/blog/post/2026-01-30-encryption-key-management-details/view) | Wrapped vault data key; master key in Vercel AND DJ's password manager, never in Drive |
| Shared Drive roles: Contributor can add and edit but cannot move or delete; Content manager can trash; Trash empties after 30 days | [Google Workspace help](https://support.google.com/a/users/answer/12380484?hl=en) | App identity = Contributor; guardian = DJ (Manager) |
| Dead-man's switch: the job pings on success and the monitor alerts when pings stop, because a job that never runs raises no error; also verify usability, not just presence | [cloudonaut](https://cloudonaut.io/dead-mans-switch-with-cloudwatch/), [OneUptime](https://oneuptime.com/blog/post/2026-01-25-backup-monitoring-alerting/view) | Guardian script in DJ's Google account emails DJ when no complete backup exists for 2 days |

## The layers (what a failure has to get through)

1. **Neon's own history** (managed by Neon; DJ confirms the plan's restore window, not built here).
2. **Daily JSON in Vercel Blob** (exists, unchanged). Different storage, same vendor as the app.
3. **Drive vault, encrypted** (this PR). Different company, different login.
4. **Second vault in a different Google account** (this PR, optional, off until `GOOGLE_DRIVE_MIRROR_FOLDER_ID` is set). Different administrative domain, so one compromised or closed account cannot take both.
5. **Out of the app's reach:** the app can only add files; the guardian in DJ's Google account does the deleting, with a mass-deletion guard; Drive keeps file versions and a 30 day Trash.
6. **Cold copy** (runbook drill, quarterly): DJ downloads the newest monthly folder to a disk; the CLI restores from it with `--from-folder`.
7. **Zero errors:** md5 check on every upload, sha256 and authentication-tag checks on every read-back, a daily read-back verification of the newest run, and a monthly scratch restore drill.

## Global Constraints

- No em dashes or en dashes anywhere in new code, comments, docs, commit messages or PR text.
- TDD: write the failing test, watch it fail, then implement.
- DJ handles ALL secrets. Code reads `process.env` only. Env var NAMES appear in docs; no values anywhere, no value ever typed back to chat. `BACKUP_ENCRYPTION_KEY` is a secret: never logged, never in an error message, never in Drive. Once a vault has a `vault-key.json`, a run with the key missing or wrong FAILS (never silently writes plaintext).
- Touch only: `src/lib/drive/`, `src/lib/restore-snapshot.ts` (new), `src/app/api/cron/backup-to-drive/`, `src/app/(app)/ops/backups/`, `src/components/ops/backups/`, `scripts/restore-from-drive-backup.ts`, `docs/`, `tests/lib/drive/`, `tests/api/`, `tests/app/`, `tests/components/`, `tests/integration/`, plus small wiring edits: `vercel.json`, `.env.example`, `.github/workflows/ci.yml`, `package.json`, `scripts/restore-from-backup.ts` (becomes a thin wrapper), `src/components/layout/sidebar.tsx` (one admin-only link), `docs/credentials.md` (key register rows). No sales module file is touched. `npm run check:sales-secrecy` must still pass.
- Vercel Hobby: crons at most once a day per entry; every function has `export const maxDuration = 60`; a tick spends at most 40 seconds.
- The existing daily Blob backup (`/api/cron/backup`) stays exactly as it is.
- Cron route must call `checkBearer(request, process.env.CRON_SECRET)` and use the answer (enforced by `tests/lib/api-route-auth-guard.test.ts`). Never compare secrets with `===`.
- What is in the backup comes from the existing `createDatabaseSnapshot()`; no second list of tables.
- Retention: 30 daily + 12 monthly. Deletion means Drive trash, never permanent delete. One retention pass never trashes more than 2 daily runs, 1 monthly run and 200 pool files, and never the newest 7 complete daily runs; a plan above those limits is refused and alerts (mass-deletion guard).
- UI: approved mockup first (inside the real sidebar, top bar and app tokens), then code. Verify at 375px and desktop. Click every control before calling it verified.
- Read `node_modules/next/dist/docs/` for anything Next-specific (done for `after` and `maxDuration`: `after` runs inside the route's `maxDuration`, so longer work needs a new invocation).
- Task 1 conventions every later task follows: `partFileName` returns a bare name (files live under `tables/`); `PartEntry.file` is relative to `tables/`; `blobs.index.file` is relative to the run folder; `gunzipJson(b)` for table parts (no reviver: rows keep their ISO text and Prisma parses DateTime strings itself, because a text column or JSON value that looks like a timestamp must be restored as written); `poolFileName` throws on an unusable etag (catch per item and record a skip); `copy` replaces a same-name file; `LocalFolderStore` has `md5: null`, `rootId === ""`, refuses all writes (find folders with `list`); `listRuns` mixes daily and monthly (filter `kind`); the contract suite is `describeDriveStoreContract(name, makeStore)` where `makeStore` returns a harness `{ store, writable, seed, cleanup? }`; fault injection is `failNth(op, n, error)`.

## Decisions

| # | Question | Decision | Why |
|---|---|---|---|
| 1 | What exists | `createDatabaseSnapshot()` reads all 79 tables into one object; `/api/cron/backup` writes it to Vercel Blob daily; `restore-from-backup.ts` wipes and refills a DB. | Reuse the snapshot so the table list has one owner. |
| 2 | Format | One folder per run. `tables/<table>.part-0001.json.gz` (gzip JSON array, 20,000 rows per part), `blobs-index.json.gz`, `db-index.json` (internal resume marker) and `manifest.json` (plain, written LAST). Manifest: `formatVersion`, `snapshotVersion`, `runId`, `startedAt`, `completedAt`, `status`, `commitSha`, `encryption`, `omittedTables`, per-table `rows` + `parts[{file,rows,bytes,sha256,crypt?}]`, blob totals, `totalBytes`. A run without `manifest.json` is incomplete by definition. | No database flag needed for "complete". `commitSha` tells the restorer which schema to migrate to. |
| 3 | Blob files | Bytes are COPIED into Drive. Shared pool `blobs/main/` and `blobs/assets/`, name `<pathname with / as __>__<etag first 8 alphanumerics>`, uploaded once. Each run's `blobs-index.json.gz` lists them. Pool files no retained manifest references are cleaned up by retention. Stores: main and assets; skip the `backups/` prefix. | A URL list is useless once the Vercel account is gone; a shared pool avoids 30x storage. Deviation from "one self-contained folder per run". |
| 4 | Auth and roles | Service account. Primary mode: a **Shared Drive** "Venture Practices App Backup" with the app's service account as **Contributor** (adds and edits, cannot delete or move; files owned by the drive, no quota problem). DJ is Manager. Fallback mode: domain-wide delegation impersonating DJ (`GOOGLE_DRIVE_IMPERSONATE_EMAIL`). Scope `drive`, all calls `supportsAllDrives: true`. A Content manager app identity also works (the app then does its own retention, protected by the mass-deletion guard). | Service accounts cannot own files in My Drive (`storageQuotaExceeded`). Contributor means a compromised app cannot erase the vault. Shared Drives need Business Standard or above; DJ confirms. |
| 5 | Layout | `<root>/README-HOW-TO-READ-THIS-BACKUP.txt`, `<root>/vault-key.json` (wrapped data key, safe to store), `<root>/daily/YYYY-MM-DD/`, `<root>/monthly/YYYY-MM/`, `<root>/blobs/{main,assets}/`. | As briefed, plus the pool and the wrapped key. |
| 6 | Retention | Newest 30 complete `daily/` folders and 12 `monthly/` folders survive. The first complete run of each month is copied server-side into `monthly/YYYY-MM/` (`manifest.json` copied LAST). The app trashes only when its Drive role allows it (`capabilities().canTrash`); otherwise the guardian script does the same plan. Strict names only; never the newest complete run; never an unfinished run younger than 3 days; mass-deletion guard (Global Constraints). | Retention is where a bug or a thief can destroy backups, so it is pure, tested, capped and duplicated nowhere except the guardian (with a parity test). |
| 7 | Verified restore | Library `restore.ts` + CLI. `--verify-only`: checks every stored file's sha256 and size against the manifest WITHOUT the key; with `BACKUP_ENCRYPTION_KEY` also checks every authentication tag, gunzips, compares row counts, and samples pool files. `--dry-run`: restore into `RESTORE_DATABASE_URL` (a scratch database; if it already holds data the CLI refuses unless `--allow-wipe` is also given, in dry-run mode too, and prints the target host and database name before it wipes anything) then compare every table to the manifest. Plain run: restore into an EMPTY database (refuses otherwise unless `--allow-wipe`), `--blobs` to put files into a new Blob store and rewrite `AssetVersion.blobUrl`. Target variable is `RESTORE_DATABASE_URL`, never `DATABASE_URL`, and it refuses when equal. `--from-folder <path>` reads a downloaded copy. | A backup nobody has restored is not a backup. |
| 8 | Encryption | AES-256-GCM, random 96-bit nonce per file, AAD binds each file to its run and name (a swapped file fails). One vault data key, generated on the first encrypted run, wrapped by the master key (`BACKUP_ENCRYPTION_KEY`, 32 bytes base64) and stored in `vault-key.json` AND in every manifest. Master key rotation re-wraps one small file. Without the master key a run is written plaintext with a standing amber warning, UNTIL a vault key exists, after which a missing or wrong key fails the run. `sessions` and `verificationTokens` are left out of the copy (login state, worthless after a restore). | Research row 2 and 3. Ciphertext length equals plaintext length, so streaming works for big files. Fail closed so a missing variable cannot quietly downgrade protection. |
| 9 | Second vault | `mirrorTick` copies each finished run (all run files, the whole pool, `vault-key.json`) to a second store, `manifest.json` LAST, in time-boxed resumable slices. Different Google account recommended (a free dedicated Gmail is enough because the files are encrypted). Mirror failure never fails the main backup; it alerts separately. | 3-2-1: separate administrative domain. |
| 10 | Monitoring | In-app: Slack DM to every admin (`resolveSlackUserId`, falling back to `notifyChannel`) on failure, partial run, not encrypted, mirror behind, no complete run in 2 days, failed verification. The 09:30 pass also verifies the newest run by reading it back and writes `verified.json` into the run folder. Independent: `docs/backup-guardian.gs` in DJ's Google account emails DJ when no complete backup exists for 2 days (works if the whole app is gone) and does the janitor job. No new Prisma enum value, so no migration. | Research row 5. |

**Deliberate deviations from the brief, for DJ's yes at review:**
1. The admin page's "Restore from this backup" dialog offers "Check this backup is intact" and "Test restore into the practice database" (only when `BACKUP_SCRATCH_DATABASE_URL` is set). Replacing live data is NOT a browser button: a 60 second function cannot finish it and one wrong click would wipe production. The dialog shows the exact command and links the runbook.
2. Blob files go in a shared pool, not copied into each run folder.
3. Encryption is on as soon as DJ sets `BACKUP_ENCRYPTION_KEY`. **Loud runbook warning:** that key and `CREDENTIALS_ENCRYPTION_KEY` must also live in DJ's password manager (and a printed sealed copy), not only in Vercel, or the vault cannot be read after a disaster.

## Review Focus

Failure modes the brief implies but does not spell out, most likely first. Each has a pinning test in the owning task.

1. **Service account has no quota or the wrong role.** First upload fails with `storageQuotaExceeded` or 403. Expect a plain-English error ("use a Shared Drive, add the account as Contributor or higher"). (Task 3)
2. **A run is killed mid-way.** The folder has files but no `manifest.json`. Expect: the next pass resumes without duplicating files, retention never counts it as a backup, `--run latest` skips it. (Tasks 4, 5, 6)
3. **One big or unreadable file.** A file over 500 MB or a Blob read that keeps failing must not wedge the run. Expect: database parts complete and are restorable, run is `partial`, health warns, admins are told. (Tasks 4, 5)
4. **Restore pointed at the live database.** `RESTORE_DATABASE_URL` equals `DATABASE_URL`, or the target already has team members. Expect a refusal before any delete. (Task 7)
5. **Key missing or wrong, or a file swapped or flipped.** Expect: run fails closed with an alert; restore says "wrong key" not "corrupt"; a flipped byte or a file moved to another name fails the tag check. (Tasks 2, 4, 7, 9)

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/drive/types.ts` | `DriveStore`, `DriveEntry`, `BlobSource`, `BlobItem`, `Manifest`, `RunSummary`, `CryptInfo`, `EncryptionInfo` |
| `src/lib/drive/format.ts` | Part naming, chunking, gzip, sha256, manifest parse, run ids, pool names |
| `src/lib/drive/crypto.ts` | Master key parsing, vault data key wrap/unwrap, buffer and stream AES-256-GCM, AAD helpers |
| `src/lib/drive/config.ts` | `getDriveConfig()` for the primary and mirror vault |
| `src/lib/drive/memory-store.ts`, `local-folder-store.ts` | Test store, offline store |
| `src/lib/drive/runs.ts` | `listRuns()`, `readManifest()` |
| `src/lib/drive/google-store.ts` | `DriveStore` over `googleapis` |
| `src/lib/drive/blob-source.ts` | `BlobSource` over `@vercel/blob` |
| `src/lib/drive/backup-run.ts` | `runBackupTick()` database, files, manifest; vault key bootstrap |
| `src/lib/drive/retention.ts` | `planRetention()`, `applyRetention()`, `promoteMonthly()`, pool sweep, mass-deletion guard |
| `src/lib/drive/health.ts`, `alerts.ts` | `assessHealth()`, `alertAdmins()` |
| `src/lib/drive/mirror.ts` | `mirrorTick()` |
| `src/lib/drive/restore.ts`, `src/lib/restore-snapshot.ts` | Verify, load, restore; extracted table wipe and insert |
| `scripts/restore-from-drive-backup.ts` | The CLI |
| `src/lib/drive/advance.ts`, `src/app/api/cron/backup-to-drive/route.ts` | Orchestration and cron entry |
| `src/app/(app)/ops/backups/`, `src/components/ops/backups/` | Admin page |
| `docs/backup-restore-runbook.md`, `docs/backup-guardian.gs` | Emergency procedure, guardian script |

---

### Task 1: Foundation (types, format, test stores, config, runs)

DONE and reviewed (commit f42077d plus a fix round). Text kept so later tasks can cite it.

**Files:**
- Create: `src/lib/drive/types.ts`, `format.ts`, `config.ts`, `memory-store.ts`, `local-folder-store.ts`, `runs.ts`
- Test: `tests/lib/drive/format.test.ts`, `memory-store.test.ts`, `local-folder-store.test.ts`, `config.test.ts`, `runs.test.ts`, shared `store-contract.ts`

**Interfaces:**
- Produces (`types.ts`):
  - `DriveEntry = { id: string; name: string; isFolder: boolean; size: number | null; md5: string | null; modifiedTime: string; appProperties: Record<string, string> }`
  - `DriveStore = { rootId: string; ensureFolder(parentId, name): Promise<string>; list(folderId): Promise<DriveEntry[]>; upload(folderId, name, body: Buffer | Readable, opts?: { mimeType?: string; appProperties?: Record<string, string> }): Promise<DriveEntry>; download(fileId): Promise<Buffer>; openStream(fileId): Promise<Readable>; copy(fileId, folderId, name): Promise<DriveEntry>; trash(id): Promise<void>; checkWritable(): Promise<void> }`. `upload` and `copy` REPLACE a same-name file in that folder. `list` never returns trashed entries.
  - `BlobItem`, `BlobSource`, `Manifest`, `TableEntry`, `PartEntry`, `BlobIndexEntry`, `DbIndex`, `RunSummary`.
- Produces (`format.ts`): `FORMAT_VERSION`, `PART_ROWS = 20000`, `OMITTED_TABLES`, `dateKey`, `monthKey`, `isRunId`, `isMonthId`, `splitParts`, `partFileName`, `gzipJson`, `gunzipJson`, `sha256Hex`, `poolFileName`, `parseManifest`, `ManifestError`.
- Produces (`config.ts`): `getDriveConfig(env)`, `DriveConfigError`.
- Produces (stores): `MemoryDriveStore` (`files()`, `failNth`), `LocalFolderStore`.
- Produces (`runs.ts`): `readManifest(store, folderId)`, `listRuns(store, now)`.

(Steps were executed; see `.superpowers/sdd/.../task-1-report.md`.)

---

### Task 1b: Security foundation (encryption, capabilities)

Sequential, before the parallel wave. Changes shared types, so nothing else runs while it does.

**Files:**
- Create: `src/lib/drive/crypto.ts`
- Modify: `src/lib/drive/types.ts`, `format.ts`, `memory-store.ts`, `local-folder-store.ts`, `tests/lib/drive/store-contract.ts`
- Test: `tests/lib/drive/crypto.test.ts`, plus updates to `format.test.ts`, `memory-store.test.ts`, `local-folder-store.test.ts`

**Interfaces:**
- Produces (`types.ts` additions):
  - `CryptInfo = { nonce: string; tag: string }` (base64 of the 12 byte nonce and 16 byte tag).
  - `EncryptionInfo = { alg: "aes-256-gcm"; keyId: string; wrappedDataKey: string; wrapNonce: string; wrapTag: string }` (all base64; `keyId` is the first 8 hex characters of sha256 of the master key).
  - `PartEntry` gains `crypt?: CryptInfo`; `BlobIndexEntry` gains `crypt?: CryptInfo` (its `sha256` stays the PLAINTEXT hash, `size` the plaintext size, equal to the stored size); `Manifest.encryption` becomes `"none" | EncryptionInfo`; `Manifest.blobs.index` gains `crypt?: CryptInfo`. For parts, `bytes` and `sha256` describe the STORED bytes (ciphertext when encrypted), so integrity is checkable without the key.
  - `VaultKeyFile = { formatVersion: 1; encryption: EncryptionInfo }`.
  - `DriveCapabilities = { canAdd: boolean; canTrash: boolean }`; `DriveStore` gains `capabilities(): Promise<DriveCapabilities>`.
- Produces (`crypto.ts`): `VAULT_KEY_FILE = "vault-key.json"`; `parseMasterKey(raw: string | undefined): Buffer | null` (undefined or empty gives `null`; not base64 of exactly 32 bytes throws `CryptoConfigError` naming `BACKUP_ENCRYPTION_KEY` and never echoing the value); `keyIdOf(masterKey: Buffer): string`; `createVaultKey(masterKey: Buffer): { dataKey: Buffer; encryption: EncryptionInfo }`; `openVaultKey(masterKey: Buffer, encryption: EncryptionInfo): Buffer` (throws `WrongKeyError` on a `keyId` mismatch or failed unwrap); `encryptBuffer(dataKey: Buffer, plain: Buffer, aad: string): { data: Buffer; crypt: CryptInfo }`; `decryptBuffer(dataKey: Buffer, data: Buffer, crypt: CryptInfo, aad: string): Buffer` (throws `TamperedError`); `createEncryptStream(dataKey: Buffer, aad: string): { stream: Transform; crypt(): CryptInfo }` (`crypt()` valid once the stream has ended); `createDecryptStream(dataKey: Buffer, crypt: CryptInfo, aad: string): Transform` (errors with `TamperedError` at the end when the tag does not match); `aadPart(runId: string, file: string): string`, `aadBlobIndex(runId: string): string`, `aadPoolFile(store: "main" | "assets", driveFileName: string): string`.
- `MemoryDriveStore` takes `{ canTrash?: boolean }` (default true; when false `trash` throws and `capabilities()` says so); `LocalFolderStore.capabilities()` returns `{ canAdd: false, canTrash: false }`.

- [ ] **Step 1: Write the failing tests.** `crypto.test.ts`: `parseMasterKey("")` and `undefined` give `null`; a 31 byte key throws `CryptoConfigError` whose message contains `BACKUP_ENCRYPTION_KEY` and not the key text; encrypting the same plaintext twice gives different nonces and ciphertexts; `decryptBuffer(encryptBuffer(x))` equals `x` for empty, 1 byte and 5 MB buffers; flipping one ciphertext byte, flipping one tag bit, or decrypting with a different AAD (`aadPart("2026-12-03","a.json.gz")` versus `aadPart("2026-12-03","b.json.gz")`) throws `TamperedError`; `openVaultKey` with another master key throws `WrongKeyError` (not `TamperedError`); stream encrypt then stream decrypt of 10 MB in 64 KB chunks equals the input, with `crypt()` matching what `decryptBuffer` accepts for the same bytes; a tampered stream emits `TamperedError` and no earlier "success". `format.test.ts`: `parseManifest` accepts `encryption: "none"` and a valid `EncryptionInfo`, rejects `encryption: "rot13"`, accepts `crypt` on a part. Contract suite: `capabilities()` returns `{ canAdd: true, canTrash: true }` for the writable harnesses and `{ canAdd: false, canTrash: false }` for the local one; a `canTrash: false` Memory store rejects `trash`.
- [ ] **Step 2: Run** `npx vitest run tests/lib/drive` and confirm the new tests fail.
- [ ] **Step 3: Implement.** Use Node `crypto` only (`aes-256-gcm`, `randomBytes`). Wrapping the data key is `encryptBuffer(masterKey, dataKey, "vault-key")` style with its own nonce and tag. Never log or throw key bytes.
- [ ] **Step 4: Run** `npx vitest run tests/lib/drive` and `npx tsc --noEmit`. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): AES-256-GCM vault encryption and store capabilities`.

---

### Task 2: Google Drive store

**Files:** Create `src/lib/drive/google-store.ts`. Test: `tests/lib/drive/google-store.test.ts`, `tests/integration/drive-live.test.ts` (skipped unless `GOOGLE_DRIVE_TEST_FOLDER_ID` and the key are set).

**Interfaces:**
- Consumes: `DriveStore`, `DriveEntry`, `DriveCapabilities` (Tasks 1, 1b), `getDriveConfig`.
- Produces: `createGoogleDriveStore(config: DriveConfig, deps?: { drive?: drive_v3.Drive; sleep?: (ms: number) => Promise<void> }): DriveStore`; `class DriveAccessError extends Error` with a `hint: string`.

- [ ] **Step 1: Write failing tests** against a hand-rolled fake `drive_v3.Drive`, reusing `describeDriveStoreContract(name, makeStore)` from Task 1: every call passes `supportsAllDrives: true`; a 429 then 200 retries with exponential backoff (injected `sleep`), 3 attempts then throws; a 403 with reason `storageQuotaExceeded` makes `checkWritable()` throw `DriveAccessError` whose hint contains "Shared Drive"; a 403 `insufficientFilePermissions` hint says "Contributor or higher"; `capabilities()` maps the root folder's `canAddChildren` and `canTrashChildren` to `{ canAdd, canTrash }`; a stream over 5 MB uses a resumable upload; `trash` sets `trashed: true` and never calls `files.delete`; the md5 Drive returns is compared with the md5 of the bytes sent and a mismatch throws (per-file integrity check); `upload` of an existing name uses `files.update`, so a Contributor can replace a same-day file but the code never needs delete; `list` pages through `nextPageToken`.
- [ ] **Step 2: Run** the test file, confirm failure.
- [ ] **Step 3: Implement** with `google.auth.JWT({ email, key, scopes: ["https://www.googleapis.com/auth/drive"], subject: impersonate ?? undefined })`. `checkWritable()` uploads a 1 byte `.write-probe` and, only when `capabilities().canTrash`, trashes it (a Contributor leaves the probe in place, which is fine and documented).
- [ ] **Step 4: Run** tests and typecheck. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): Google Drive store with retry, capabilities and write probe`.

---

### Task 3: Backup run (database, files, manifest, encryption)

**Files:** Create `src/lib/drive/backup-run.ts`, `blob-source.ts`. Test: `tests/lib/drive/backup-run.test.ts`, `blob-source.test.ts`.

**Interfaces:**
- Consumes: `DriveStore`, `BlobSource`, format helpers, crypto helpers (Tasks 1, 1b); `createDatabaseSnapshot`, `BACKUP_VERSION` from `src/lib/backup.ts`.
- Produces: `runBackupTick(deps: { store: DriveStore; snapshot: () => Promise<DatabaseSnapshot>; blobs: BlobSource; commitSha: string | null; now: () => Date; masterKey: Buffer | null }, opts?: { budgetMs?: number }): Promise<TickResult>` where `TickResult = { runId: string; status: "in-progress" | "complete" | "partial"; uploaded: number; remaining: number; skipped: { pathname: string; reason: string }[]; encrypted: boolean }`; error classes `EncryptionKeyMissingError`, re-export of `WrongKeyError`. `createBlobSource(env?: NodeJS.ProcessEnv): BlobSource` (main and assets stores, paged `list`, skips `backups/`, `open` streams).

Tick algorithm: (0) vault key: read `vault-key.json` in the root. File present and `masterKey` present: `openVaultKey` (wrong key throws `WrongKeyError`, run fails). File present and `masterKey` null: throw `EncryptionKeyMissingError` (fail closed). File absent and `masterKey` present: `createVaultKey`, upload `vault-key.json`. File absent and no key: plaintext run. (1) `runId = dateKey(now)`, `ensureFolder(daily/runId)`; if `manifest.json` exists return `complete`. (2) Database phase unless `db-index.json` exists: snapshot once, drop `OMITTED_TABLES`, split into parts, gzip, encrypt when keyed (AAD `aadPart(runId, file)`), upload each with md5 check, upload `db-index.json` last. (3) File phase: list both stores, list the pool, upload each missing item by stream (encrypt when keyed with `aadPoolFile`, compute plaintext sha256 and ciphertext md5 on the way, store `sha256`, `etag`, `nonce`, `tag` in `appProperties`) until `budgetMs` is spent; files over 500 MB, `poolFileName` throwing, or two failed attempts go to `skipped`. (4) If nothing is missing, or the tick uploaded nothing, write `pool-refs.json` (`POOL_REFS_FILE` from `format.ts`; PLAIN JSON array of `"<store>/<driveFileName>"` strings, one per pool file this run references; plain on purpose so retention and the guardian script can work out which pool files are still in use WITHOUT the key, and it reveals nothing the pool folder listing does not), then `blobs-index.json.gz` (encrypted when keyed, AAD `aadBlobIndex(runId)`), then `manifest.json` LAST. The folder contents are the state, so no database table.

- [ ] **Step 1: Write failing tests** with `MemoryDriveStore`, a fake snapshot, a fake `BlobSource`: complete run produces `manifest.json` whose per-table rows equal the snapshot counts and whose part sha256 match the stored bytes; `sessions` and `verificationTokens` are absent and listed in `omittedTables`; using the REAL `createDatabaseSnapshot()` with `@/lib/prisma` mocked by a Proxy whose every `findMany` returns `[]`, the manifest holds exactly the snapshot's table keys minus `OMITTED_TABLES`, and the snapshot has `BACKUP_MODEL_KEYS.length` tables (snapshot keys are plural, model keys singular: compare counts); a 45,000 row table makes 3 parts; budget 0 returns `in-progress` and a second call finishes without uploading a file twice; `failNth("upload", 3, err)` leaves no `manifest.json` and the next tick completes; two ticks on the same date leave one run folder and one copy of each file; an `open()` that always throws gives `partial` with that pathname in `skipped` and a restorable database part; a 600 MB item is skipped unopened. Encryption: with a key, every stored part and pool file differs from the plaintext, decrypts back with `aadPart` / `aadPoolFile`, and the manifest has an `EncryptionInfo` whose `keyId` equals `keyIdOf(masterKey)`; the first keyed run creates `vault-key.json`, the second reuses it; a vault with `vault-key.json` and a null key throws `EncryptionKeyMissingError` and writes nothing; a wrong key throws `WrongKeyError` and writes nothing; no key and no vault key file gives `encryption: "none"` and `encrypted: false`; a pool file moved to another name fails to decrypt (AAD).
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement** as described. Also upload `README-HOW-TO-READ-THIS-BACKUP.txt` to the root (plain English: what each folder is, how to open a `.json.gz`, that files are locked with a key kept outside Drive, where the runbook is).
- [ ] **Step 4: Run** tests, typecheck, and `npx vitest run tests/lib/backup-coverage.test.ts`. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): resumable encrypted backup run to Drive`.

---

### Task 4: Retention, health, alerts

**Files:** Create `src/lib/drive/retention.ts`, `health.ts`, `alerts.ts`. Test: `tests/lib/drive/retention.test.ts`, `health.test.ts`, `alerts.test.ts`.

**Interfaces:**
- Consumes: `DriveStore`, `RunSummary`, `isRunId`, `isMonthId`, `parseManifest`, `listRuns`, `readManifest` (Task 1), `DriveCapabilities` (Task 1b).
- Produces: `planRetention(input: { daily: { id: string; complete: boolean; ageDays: number }[]; monthly: string[]; keepDaily?: number; keepMonthly?: number }): { deleteDaily: string[]; deleteMonthly: string[] }`; `applyRetention(store: DriveStore, now: Date): Promise<{ trashedDaily: string[]; trashedMonthly: string[]; trashedPool: number; skipped: "no-permission" | "pool-unreadable" | "guard-tripped" | null }>`; `promoteMonthly(store: DriveStore, runId: string): Promise<boolean>`; `assessHealth(runs: RunSummary[], now: Date, extra?: { lastVerifiedAt?: string | null; mirror?: { configured: boolean; latestCompleteRunId: string | null } }): { status: "ok" | "warning" | "failing"; lastCompleteRunId: string | null; reasons: string[] }`; `alertAdmins(message: { title: string; lines: string[] }): Promise<void>` (never throws).

- [ ] **Step 1: Write failing tests.** `planRetention`: 31 complete dailies keeps newest 30; 13 monthlies keeps 12; names not matching `YYYY-MM-DD` or `YYYY-MM` never appear; an incomplete run younger than 3 days is kept and not counted toward the 30; older than 3 days is deleted; never the newest complete run even with `keepDaily: 0`; never the newest 7 complete dailies; month boundary: `2026-01-31` and `2026-02-01` both kept and `promoteMonthly("2026-02-01")` creates `monthly/2026-02` with all files copied and `manifest.json` copied LAST (a failure before the last copy leaves the month incomplete, not complete), no-op when the month exists. `applyRetention`: `canTrash: false` store returns `skipped: "no-permission"` and trashes nothing; a plan with 3 daily, 2 monthly or 201 pool deletions returns `skipped: "guard-tripped"` and trashes nothing; a pool file listed in the `pool-refs.json` (`POOL_REFS_FILE`) of any retained complete run, daily or monthly, survives; an unreferenced one is trashed; a retained complete run whose `pool-refs.json` is missing or unparseable gives `skipped: "pool-unreadable"` and no pool trashing (never read `blobs-index.json.gz`: it is encrypted and the app side must not need the key here). `assessHealth`: newest complete 3 days old is `failing` with a reason mentioning "2 days"; newest complete is partial is `warning`; no runs is `failing`; fresh complete is `ok`; newest manifest `encryption: "none"` adds a reason "not locked" and `warning`; `lastVerifiedAt` older than 8 days or null with a complete run adds `warning`; a configured mirror whose latest complete run lags by 2 or more days adds `warning`; more than 40 complete dailies while the app cannot trash adds a "guardian script is not cleaning up" reason. `alertAdmins`: DMs each admin with a resolvable Slack id, falls back to `notifyChannel`, swallows Slack errors.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement.** `alertAdmins` uses `prisma.teamMember.findMany({ where: { isAdmin: true } })`, `resolveSlackUserId`, `postSlackCard` from `src/lib/slack.ts`.
- [ ] **Step 4: Run** tests and typecheck. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): retention with mass-deletion guard, health and admin alerts`.

---

### Task 4b: Second vault mirror

**Files:** Create `src/lib/drive/mirror.ts`. Test: `tests/lib/drive/mirror.test.ts`.

**Interfaces:**
- Consumes: `DriveStore`, `listRuns`, `readManifest`, format constants (Task 1).
- Produces: `mirrorTick(deps: { primary: DriveStore; secondary: DriveStore; now: () => Date }, opts?: { budgetMs?: number }): Promise<{ runId: string | null; status: "nothing-to-do" | "in-progress" | "complete"; copied: number; remaining: number }>`.

Algorithm: newest complete primary daily run that is not complete in the secondary (no `manifest.json` there). Copy by streaming (`primary.openStream` into `secondary.upload`, never decrypting): `README`, `vault-key.json`, every file under the run folder including `tables/`, and every file of the whole pool (`blobs/main`, `blobs/assets`) missing by name and size in the secondary; compare the source md5 (when not null) with the md5 the secondary returns; `manifest.json` LAST; stop at `budgetMs`. The mirror takes the files byte for byte, so the ciphertext and wrapped key are identical.

- [ ] **Step 1: Write failing tests** (two `MemoryDriveStore`s): a complete primary run appears complete in the secondary with byte-identical files and pool; budget 0 returns `in-progress` and the next call finishes without recopying; a primary run without `manifest.json` is never mirrored; an upload that throws once leaves no `manifest.json` in the secondary; a corrupted secondary md5 (fault injection) throws; nothing newer than the secondary's latest returns `nothing-to-do`; a secondary whose `capabilities().canAdd` is false is rejected before copying; a secondary with `canTrash: false` (a Contributor-only mirror, the recommended setup) works normally.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** tests and typecheck. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): mirror each finished run to a second vault`.

---

### Task 5: Restore library and CLI

**Files:** Create `src/lib/restore-snapshot.ts`, `src/lib/drive/restore.ts`, `scripts/restore-from-drive-backup.ts`. Modify `scripts/restore-from-backup.ts` (thin wrapper). Test: `tests/lib/drive/restore.test.ts`, `tests/lib/restore-snapshot.test.ts` (pure parts), `tests/lib/drive/restore-cli-guards.test.ts`.

**Interfaces:**
- Consumes: `DriveStore`, `parseManifest`, `gunzipJson`, `sha256Hex`, `listRuns`, `readManifest` (Task 1), crypto helpers (Task 1b); `topologicalBatches`, `restoredBotToken`, `missingV3Tables` from `src/lib/restore-helpers.ts` (not `reviveDates`: rows keep ISO text and Prisma parses DateTime strings itself, because a text column or JSON value that looks like a timestamp must be restored as written).
- Produces (`restore-snapshot.ts`): `restoreSnapshot(prisma: PrismaClient, snapshot: RestorableSnapshot): Promise<{ restored: Record<string, number>; mismatches: [string, number, number][]; warnings: string[] }>` (existing wipe and insert order moved, not rewritten); `countTables(prisma): Promise<Record<string, number>>`. `scripts/restore-from-backup.ts` calls it and prints what it printed before.
- Produces (`restore.ts`): `resolveRun(store, ref: "latest" | string)` (`latest` is the newest COMPLETE daily); `verifyRun(store, ref, opts: { masterKey: Buffer | null; sampleBlobs?: number }): Promise<VerifyReport>` (`VerifyReport = { ok: boolean; keyChecked: boolean; checked: number; problems: string[] }`; without a key only sha256 and size of stored bytes are checked and `keyChecked` is false; with the key also tags, gunzip, row counts, and a sample of pool files decrypted and matched to plaintext sha256); `loadSnapshot(store, run, opts: { masterKey: Buffer | null }): Promise<{ snapshot: RestorableSnapshot; report: VerifyReport }>` (throws `BackupIntegrityError` listing every problem, `WrongKeyError` for a wrong key, `EncryptionKeyMissingError` for an encrypted run with no key); `restoreBlobs(store, run, targets, opts): Promise<{ put: number; rewritten: number }>`; `assertSafeTarget(restoreUrl: string, liveUrl: string | undefined, teamMemberCount: number, allowWipe: boolean): void`.
- CLI flags: `--run <latest|YYYY-MM-DD|YYYY-MM>`, `--from-folder <path>`, `--verify-only`, `--dry-run`, `--allow-wipe`, `--blobs`, `--key-file <path>` (reads the master key from a file so it never sits in shell history). Env: `RESTORE_DATABASE_URL`, `BACKUP_ENCRYPTION_KEY`, `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON`, `GOOGLE_DRIVE_BACKUP_FOLDER_ID`, and for `--blobs` `RESTORE_BLOB_READ_WRITE_TOKEN`, `RESTORE_ASSETS_READ_WRITE_TOKEN`. The client uses `PrismaNeon` for `*.neon.tech` hosts and `PrismaPg` otherwise.

- [ ] **Step 1: Write failing tests.** `restore.test.ts` (MemoryDriveStore, hand-built encrypted and plaintext runs): `latest` skips a newer folder without a manifest; flipping one byte in a part throws `BackupIntegrityError` naming the file (sha256 check, no key needed); deleting a part names it; a manifest row count that disagrees with the part throws; `loadSnapshot` revives ISO strings to `Date` for table parts only; encrypted run with a null key throws `EncryptionKeyMissingError`; with a wrong key throws `WrongKeyError`; a part renamed inside the folder fails with `TamperedError` surfaced in the report; `verifyRun` without a key returns `keyChecked: false` and still catches a flipped byte. `restore-cli-guards.test.ts`: `assertSafeTarget` throws when the URLs are equal, throws when `teamMemberCount > 0` without `allowWipe`, passes for an empty target; `--verify-only` makes zero database calls (spy). The existing `restore-helpers.test.ts` still passes untouched.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Move** the body of `main()` in `scripts/restore-from-backup.ts` into `restoreSnapshot` without changing any delete or insert line; then write `restore.ts` and the CLI. `--dry-run` prints `SCRATCH RESTORE VERIFIED` or `SCRATCH RESTORE FAILED` plus the mismatch table and sets the exit code.
- [ ] **Step 4: Run** `npx vitest run tests/lib` and typecheck. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): verified restore library and CLI`.

---

### Task 6: Cron route and wiring

Needs Tasks 2, 3, 4, 4b, 5.

**Files:** Create `src/app/api/cron/backup-to-drive/route.ts`, `src/lib/drive/advance.ts`. Modify `src/lib/drive/config.ts` (prefix parameter), `vercel.json`, `.env.example`. Test: `tests/api/backup-to-drive-route.test.ts`, `tests/lib/drive/advance.test.ts`.

**Interfaces:**
- Consumes: everything above plus `checkBearer`, `parseMasterKey`.
- Produces: `GET(request: Request)`; exports `runtime = "nodejs"`, `dynamic = "force-dynamic"`, `maxDuration = 60`. `getDriveConfig(env, prefix = "GOOGLE_DRIVE")`: for the mirror use prefix `GOOGLE_DRIVE_MIRROR`, credentials fall back to the primary key when `GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON` is unset. `advanceBackup(options: { chain: number; verify: boolean }): Promise<AdvanceResult | { skipped: "drive-not-configured" }>` shared with the admin "Back up now" action.

Behavior (all rulings from the Task 2 to 5 reviews are binding here):
- 401 without the bearer. Drive not configured: 200 `{ ok: false, skipped: "drive-not-configured" }` plus a console warning.
- **Tick lease (mandatory, no database):** ticks of one vault must never overlap (two first keyed ticks could mint different vault keys; two snapshots would write the same part names). Before a tick, read `daily/<runId>/_tick-lock.json` (`{ startedAt, holder }`) in the primary; if its `startedAt` is less than 90 seconds old, return 200 `{ ok: true, skipped: "tick-in-progress" }` and do nothing; otherwise write a new lock, run the tick, and overwrite the lock with `{ startedAt: epoch, holder, releasedAt }` in a `finally`. Same lease for the mirror under `daily/<runId>` of the secondary is NOT needed (mirror is idempotent), but the mirror runs inside the same lease as the primary tick.
- Otherwise `checkWritable()`, then one `runBackupTick` (pass `masterKey: parseMasterKey(process.env.BACKUP_ENCRYPTION_KEY)`, `commitSha: process.env.VERCEL_GIT_COMMIT_SHA ?? null`, `now: () => new Date()`, and `opts.runId` from `?run=` on a chained call so a chain crossing 00:00 UTC continues the same run; the route validates `?run=` with `isRunId`).
- `in-progress` and `chain < 20`: `after()` fires one fire-and-forget request to this route (`?chain=n+1&run=<runId>`, bearer `CRON_SECRET`, 5 second abort swallowed).
- On `complete` or `partial`, still inside the lease and AFTER the backup (never before it, because retention can trash a pool file that a starting backup would reuse): `promoteMonthly`; `applyRetention` on the primary (skips itself without permission) and alert admins on `skipped: "guard-tripped"`, `skipped: "pool-unreadable"` and on a non-empty `keptUnreadable`; catch store failures from `applyRetention` (alert, do not fail the response); then the mirror when configured: `mirrorTick({ primary, secondary, now: () => new Date() })` (never fails the response, alerts once on failure), `promoteMonthly(secondary, runId)` after it completes, `applyRetention(secondary)` when the secondary can trash, with the same alerts; then `assessHealth` (passing `{ lastVerifiedAt, mirror }`: `lastVerifiedAt` is the newest `verified.json` `verifiedAt` in the newest complete run folder or `null` (pass null, not undefined, when absent), mirror info only when configured) and an alert on anything but `ok`.
- The 09:30 pass (`verify=true`, decided by UTC hour 9) also runs `verifyRun(store, "latest", { masterKey, sampleBlobs: 5 })`, uploads `verified.json` (`{ verifiedAt, ok, keyChecked, problems }`, problems are file names only) into the run folder, and alerts on failure or on `keyChecked: false` when a key is configured.
- A thrown error (including `WrongKeyError`, `EncryptionKeyMissingError`, `VaultKeyMissingError`, `DriveAccessError`): log a fixed warning, alert admins (for `DriveAccessError` include its `hint`; never the raw error text or any key), respond 500 with a fixed message, never the error text. The lease is always released.
- `config.ts`: add `getDriveConfig(env, prefix = "GOOGLE_DRIVE")` (Task 1's file; keep every existing behavior and test); mirror uses prefix `GOOGLE_DRIVE_MIRROR`; mirror credentials fall back to the primary key JSON when `GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON` is unset and MUST keep `private_key` non-enumerable (never spread credentials).
- `vercel.json` gets two entries: `30 3 * * *` and `30 9 * * *`. `.env.example` gets documented blocks for every name in the table below plus the emergency CLI names (`RESTORE_DATABASE_URL`, `RESTORE_BLOB_READ_WRITE_TOKEN`, `RESTORE_ASSETS_READ_WRITE_TOKEN`) with comments only (no values).

- [ ] **Step 1: Write failing tests** (mock the drive modules): no header 401; wrong secret 401; unconfigured 200 skipped; `complete` calls promote, retention, mirror, secondary promote and retention, health in that order, all after the tick and inside the lease; a fresh lease (under 90 s old) skips the tick with no writes, a stale one is taken over, and the lease is released when the tick throws; `?run=` is validated and passed to the tick; retention `guard-tripped`, `pool-unreadable` and `keptUnreadable` each alert; mirror throwing does not fail the response and alerts once; `lastVerifiedAt` is passed as `null` (not undefined) when no `verified.json` exists; `in-progress` schedules exactly one `after` callback and none at `chain=20`; a throw calls `alertAdmins` once and returns 500 with no error text; `WrongKeyError` message never reaches the response; `failing` health alerts, `ok` does not; the verify pass writes `verified.json` and alerts on a failed report. `tests/lib/api-route-auth-guard.test.ts` passes unchanged.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement** route, `advance.ts`, `config.ts` prefix, `vercel.json`, and `.env.example` blocks for every name in the table below.
- [ ] **Step 4: Run** `npx vitest run`, `npx tsc --noEmit`, `npm run lint`. Expected: pass.
- [ ] **Step 5: Commit** `feat(drive): daily Drive backup cron with resume, verify and mirror`.

---

### Task 7: Round-trip integration test and CI job

Needs Tasks 3, 4b, 5.

**Files:** Create `tests/integration/drive-roundtrip.test.ts`, `tests/integration/helpers/scratch-db.ts`. Modify `.github/workflows/ci.yml`. (Dev deps already added in commit 431002a.)

**Interfaces:**
- Consumes: `runBackupTick`, `MemoryDriveStore`, `LocalFolderStore`, `mirrorTick`, `loadSnapshot`, `verifyRun`, `restoreSnapshot`, `countTables`, `createVaultKey`.
- Produces: `createScratchDatabase(adminUrl: string): Promise<{ url: string; drop(): Promise<void> }>` (a uniquely named database or schema, with `prisma migrate deploy` run against it so the real migrations, including the Sales audit-log trigger, are applied).

Gate: `describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)`. CI gets a second job `restore-roundtrip` with a `postgres:16` service, running only this file. Locally a throwaway server is enough: `npx prisma dev --detach --name vault-roundtrip --db-port <free port>` starts a local Postgres-compatible server (PGlite via Prisma, already installed; `npx prisma dev ls` shows its URL; stop and remove it with `npx prisma dev rm vault-roundtrip` afterwards). PGlite serves one database per server, so give `createScratchDatabase` either schemas (`?schema=` with `@prisma/adapter-pg`'s `schema` option and `prisma migrate deploy` run with that URL) or two servers; the CI Postgres service uses real `CREATE DATABASE`. No secret is ever read from `.env`.

- [ ] **Step 1: Write the failing test.** Seed a source database through Prisma with a row in every model that can be created cheaply, including awkward values: unicode and emoji, a 1 MB string, null and populated JSON, dates at the epoch and far future. Run `runBackupTick` with a master key into a `MemoryDriveStore` with a fake `BlobSource` of three files (0 bytes, 1 byte, 3 MB random). Assert 1: manifest rows equal live counts, and no stored part contains a readable table value (grep a known email in the raw bytes finds nothing). Assert 2: create a second scratch database, `loadSnapshot` then `restoreSnapshot`; for EVERY table in the manifest the rows from source and target are deeply equal after JSON normalization (two expected differences asserted explicitly: bot tokens return `enabled: false, mustRotate: true`; omitted tables are empty). Assert 3: `restoreBlobs` yields byte-identical files (sha256 equal). Assert 4 (kill test): a store that throws on the 10th upload leaves no manifest, `resolveRun("latest")` refuses it, resume completes, restore succeeds. Assert 5: the run copied to a temp directory and read through `LocalFolderStore` restores identically. Assert 6 (mirror): `mirrorTick` into a second store, then restore from the SECOND store alone, identical rows. Assert 7 (tamper): flip a byte in one stored part, `verifyRun` without a key reports it (sha256), and with the key a re-hashed tampered part still fails the tag check; the wrong key gives "wrong key". Assert 8 (guards): `RESTORE_DATABASE_URL` equal to the live URL is refused before any delete; a populated target without `allowWipe` is refused in normal and dry-run mode. Assert 9 (key added later): run a plaintext backup, then a keyed backup of the same data into the same store: pool files are re-uploaded under `.<dataKeyId>.enc` names, the plaintext run STILL restores byte-identical blobs, the keyed run restores identical rows and blobs, and no stored file of the keyed run is readable plaintext. Assert 10 (fail closed): deleting `vault-key.json` while `.enc` pool files exist makes the next tick throw `VaultKeyMissingError` and write nothing; a wrong master key throws `WrongKeyError` and writes nothing. Assert 11 (retention safety): `applyRetention` on a store with 40 complete runs trashes exactly the oldest 10 only when called in batches that respect the guard (2 per pass), never touches the newest 7, never touches a run with a present-but-invalid manifest, and the pool files referenced by retained runs still restore.
- [ ] **Step 2: Run** `INTEGRATION_DATABASE_URL=... npx vitest run tests/integration/drive-roundtrip.test.ts`, confirm it fails first for the expected reason, then that any real mismatch is reported per table and column.
- [ ] **Step 3: Implement** the helpers; fix any real restore defect the test finds in `restore-snapshot.ts` or the format (never weaken an assertion).
- [ ] **Step 4: Run** the file until green, then `npx vitest run` (integration skipped without the variable) and push to confirm the CI job is green.
- [ ] **Step 5: Commit** `test(drive): real-Postgres encrypted backup, mirror and restore round trip`.

---

### Task 8: Admin page mockup (UI gate, runs in parallel from the start)

DJ's standing rule: no UI code before an approved mockup. (Dispatched; extended with the protection card.)

**Files:** `mockups/drive-backups.html` and screenshots in the shared notes folder, outside the repo.

- [ ] **Step 1:** Read the real layout, sidebar, top bar and card style, and the app tokens.
- [ ] **Step 2:** Build the mockup inside the real chrome: health banner and four preview states, "Back up now", "Where it lives" card, "How your data is protected" card (locked, second copy, add-only, read-back check, outside watcher, tidy-up), 30 run table (date, status, size, records, files, locked, checked, second copy) turning into cards on a phone, monthly chips, and the Restore dialog with its three choices.
- [ ] **Step 3:** Screenshot at 1280px and 375px and send the lead session ONE short message with the paths asking DJ to approve or change it. Do not start Task 9 until the answer arrives.

---

### Task 9: Admin page `/ops/backups`

Needs Tasks 5, 6 and the approved mockup.

**Files:** Create `src/app/(app)/ops/backups/page.tsx`, `actions.ts`, `src/components/ops/backups/*.tsx`. Modify `src/components/layout/sidebar.tsx` (one admin-only link). Test: `tests/app/ops-backups-actions.test.ts`, `tests/components/ops-backups-dialog.test.ts`.

**Interfaces:**
- Consumes: `listRuns`, `assessHealth`, `advanceBackup`, `verifyRun`, `loadSnapshot`, `restoreSnapshot`, `requireAdmin`, `isAdmin`, `getDriveConfig`.
- Produces (server actions, each starts with `await requireAdmin()`): `runBackupNowAction(): Promise<{ ok: boolean; message: string }>` (schedules `advanceBackup` in `after()`); `verifyBackupAction(runId: string): Promise<{ ok: boolean; keyChecked: boolean; problems: string[] }>`; `scratchRestoreAction(runId: string): Promise<{ ok: boolean; mismatches: [string, number, number][] }>` which refuses unless `BACKUP_SCRATCH_DATABASE_URL` is set and differs from `DATABASE_URL`; page `maxDuration = 60`. A `loadBackupDashboard()` helper returns the protection-layer states (locked, second copy, add-only, last verified, guardian cleanup) for the page.

- [ ] **Step 1: Write failing tests:** every action rejects a non-admin; `scratchRestoreAction` refuses when the scratch URL is unset or equals `DATABASE_URL`; `verifyBackupAction` returns the problem list for a corrupted fake run and never touches the database; the page answers `notFound()` for non-admins; the dialog's "replace live data" choice renders the command text and has no submit that calls any action; no component or action ever renders the master key, the service account private key, or an error text containing them.
- [ ] **Step 2: Run** and confirm failure.
- [ ] **Step 3: Implement** to match the approved mockup. Empty and unconfigured states say exactly which variable is missing and show the service account email (from the key JSON's `client_email`, never the key).
- [ ] **Step 4: Verify in the browser** with `preview_start`: load the page, click Back up now, open the dialog, click each choice, check console and network, resize to 375px and back. Run tests, typecheck, lint, `npm run check:sales-secrecy`.
- [ ] **Step 5: Commit** `feat(ops): backups page with protection layers, verify and scratch restore`.

---

### Task 10: Runbook, guardian script, key register, PR

Last. Needs Task 4 (for the parity test) and Task 9.

**Files:** Create `docs/backup-restore-runbook.md`, `docs/backup-guardian.gs`, `tests/lib/drive/guardian-script.test.ts`, screenshots under `docs/images/backup/`. Modify `docs/credentials.md` (key register rows), `README.md` (one link), `ARCHITECTURE.md` (a short "Drive backup" paragraph), `docs/safety-and-backup-audit-2026-11-14.md` (mark weak points 1 to 5 addressed once the first real run is verified).

- [ ] **Step 1: Write the failing parity test.** `guardian-script.test.ts` loads `docs/backup-guardian.gs` in a `node:vm` context with Apps Script stubs and runs its pure `planRetention(input)` against the same fixtures as `planRetention` in `src/lib/drive/retention.ts` (31 dailies, 13 monthlies, incomplete young and old runs, the newest-7 floor, the mass-deletion guard): results must be identical. It also asserts the watchdog function returns an alert when the newest complete run is 3 days old and none when it is 1 day old.
- [ ] **Step 2: Write `backup-guardian.gs`** (time-driven daily, runs as DJ who is Manager of the vault): watchdog emails DJ when no complete backup (folder with `manifest.json`) exists for 2 days or none at all; janitor trashes (never deletes) per the same plan and the same mass-deletion guard; emails DJ only on a problem or a tripped guard. Include a three step install note at the top of the file.
- [ ] **Step 3: Write the runbook** in DJ's plain-English style: (A) one-time setup: create the Shared Drive, create the service account and key in Google Cloud, add the account to the drive as **Contributor**, set Shared Drive settings (members only, no outside sharing, viewers and commenters cannot download or copy), generate `BACKUP_ENCRYPTION_KEY` yourself (`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`), paste variables into Vercel, install the guardian script, redeploy, press Back up now, check the Drive folder and the admin page; optional second vault in a different Google account. (B) The emergency procedure, numbered and short: get the code at the manifest's `commitSha`, `npm ci`, create an empty Neon database, `npx prisma migrate deploy` against it, run the CLI `--verify-only`, then `--dry-run`, then the real restore with `--blobs`, point a new Vercel project at it. (C) Keys that must live in DJ's password manager and a sealed printed copy: `BACKUP_ENCRYPTION_KEY`, `CREDENTIALS_ENCRYPTION_KEY`, the service account key, `AUTH_SECRET`; what happens if each is lost. (D) The monthly drill (`--dry-run`, record the date) and the quarterly cold-copy drill (download the newest monthly folder to a disk, restore from it with `--from-folder`). (E) What each alert means. (F) The seven layers and which failure each one covers. Screenshots: the admin page (from Task 9) and a Drive folder layout diagram; Google Cloud console screenshots need DJ's login, so those slots are marked.
- [ ] **Step 4: Update the key register** in `docs/credentials.md` with one row per new name (what it can do, where stored, owner, rotate by, how to cancel), and the Log line for the day the first backup ran.
- [ ] **Step 5: Full verification:** `npx vitest run`, `npx tsc --noEmit`, `npm run lint`, `npm run build:ci`, `npm run check:sales-secrecy`, and the integration file against a real Postgres. Put the real output counts in the PR.
- [ ] **Step 6: Open one PR against master** with: env var NAMES for Vercel (table below), how to share the Drive, how to run the first backup (admin button, or the cron URL with DJ's own `CRON_SECRET`), how to run a verified restore, the deviations, the research behind the layers, and what was not verified (the live Google Drive upload and the Preview-deploy self-trigger, unless DJ supplied a test folder).
- [ ] **Step 7: Reply to the lead** with the PR link, a 3-bullet plain-English summary, and the env var names.

---

## Environment variables DJ adds in Vercel (names only)

| Name | Required | What it is |
|---|---|---|
| `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON` | yes | The service account key file contents (raw JSON or base64). Production only, Sensitive. |
| `GOOGLE_DRIVE_BACKUP_FOLDER_ID` | yes | The id of the "Venture Practices App Backup" folder in the Shared Drive. Not secret. |
| `BACKUP_ENCRYPTION_KEY` | strongly recommended | 32 random bytes, base64, made by DJ. Production only, Sensitive. Also saved in DJ's password manager. Without it the vault is not locked and the page shows an amber warning. |
| `GOOGLE_DRIVE_MIRROR_FOLDER_ID` | optional | The folder id of the second vault in a different Google account. Turns the mirror on. |
| `GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON` | optional | Key for the second vault if it needs its own service account (otherwise the primary one is reused and must be a member there). |
| `GOOGLE_DRIVE_IMPERSONATE_EMAIL` | only for the fallback mode | DJ's Workspace email when using domain-wide delegation. |
| `BACKUP_SCRATCH_DATABASE_URL` | optional | A throwaway Neon branch so the admin page can run a "test restore". Never the production branch. |
| existing | already set | `CRON_SECRET`, `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN` or `BLOB_STORE_ID`, `ASSETS_READ_WRITE_TOKEN`, `SLACK_BOT_TOKEN`, `NEXT_PUBLIC_APP_URL` |

For the emergency CLI on a laptop: `RESTORE_DATABASE_URL`, `BACKUP_ENCRYPTION_KEY` (or `--key-file`), `RESTORE_BLOB_READ_WRITE_TOKEN`, `RESTORE_ASSETS_READ_WRITE_TOKEN`, and the two Google variables (or `--from-folder`).

## Execution order

1. Task 1 (done) and its fix round, then Task 1b alone.
2. In parallel, disjoint files: Tasks 2, 3, 4, 4b, 5 (and Task 8, already running).
3. Task 6, then Task 7.
4. Ask for mockup approval, then Task 9.
5. Task 10.

## Self-review

- **Coverage:** brief items 1 to 8 map to Decisions 1 to 7 and 10; DJ's security follow-up maps to Decisions 4, 6, 8, 9, 10 and Tasks 1b, 4b, 10; Phase 2 slices map to Tasks 2, 3, 4, 5, 6, 9; Phase 3 maps to Tasks 7 and 10; "restore actually works" is Task 7 assertions 2 to 8.
- **Type consistency:** `DriveStore`, `BlobSource`, `Manifest`, `RunSummary`, `CryptInfo`, `EncryptionInfo` are defined once (Tasks 1, 1b) and only consumed afterwards; `advanceBackup` is defined in Task 6 and consumed in Task 9; `restoreSnapshot` in Task 5, consumed in Tasks 7 and 9; `verifyRun` in Task 5, consumed in Tasks 6 and 9; `mirrorTick` in Task 4b, consumed in Task 6.
- **Proportion:** the plan holds signatures, test names, assertions and the two non-obvious algorithms (the tick, the mirror); no function bodies.
- **Known unknowns to verify on a Preview deploy:** the 5 second fire-and-forget self-trigger keeps the second invocation alive after the caller disconnects (the 09:30 pass is the safety net); real Blob volume; Hobby's real `maxDuration`; whether DJ's Workspace plan has Shared Drives.
- **Not in this PR:** a CSV exit export (audit item 5 is met by readable JSON plus the README), a pre-deploy automatic backup (the runbook says press Back up now before a risky deploy), `storage-check` reporting Drive usage, master key rotation tooling (re-wrapping one file is possible by design but there is no command yet).
