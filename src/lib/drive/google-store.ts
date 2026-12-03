import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { drive_v3 } from "googleapis";

import type { DriveConfig } from "./config";
import { DriveAccessError, DriveIntegrityError, HINT_CONTRIBUTOR, HINT_SHARED_DRIVE } from "./errors";
import type { DriveCapabilities, DriveEntry, DriveStore, UploadOptions } from "./types";

// The classes live in ./errors so every part of the vault throws and catches the same ones.
export { DriveAccessError, DriveIntegrityError } from "./errors";

/**
 * The DriveStore for Google Drive, written for this app's situation: the app's
 * service account is a CONTRIBUTOR on a Shared Drive. It can add and edit files
 * but cannot trash or delete them, so:
 *
 * - `upload` of an existing name edits that file in place (`files.update`),
 *   never delete-then-create;
 * - `trash` (only retention uses it, and only when `capabilities().canTrash`)
 *   sets `trashed: true`; `files.delete` is never called;
 * - `copy` onto a different same-name file trashes it first only when the role
 *   can, else it throws a DriveAccessError that says what to change.
 *
 * Every Drive call passes `supportsAllDrives: true`.
 *
 * Retry: HTTP 429, 500, 502, 503, 504 and 403 rateLimitExceeded or
 * userRateLimitExceeded are tried up to 3 times in total, waiting 500 ms and
 * then 1000 ms. googleapis's own retry (on for GET requests) is switched off so
 * this is the only retry policy and the wait is predictable. Network errors
 * with no HTTP status are not retried; callers resume at file level.
 *
 * Every write is checked: the md5 Drive reports must equal the md5 of the bytes
 * that were sent.
 *
 * googleapis (v174) cannot make resumable uploads: its create and update always
 * send `uploadType=media` or `multipart`. A body over 5 MB, and every stream,
 * therefore goes through Google's resumable protocol by hand over the same
 * authorised client (see uploadResumable).
 */

/** Raw HTTP, used only for resumable uploads (googleapis has no call for them). */
export type DriveRawRequest = {
  method: "POST" | "PATCH" | "PUT";
  url: string;
  params?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  body?: Buffer | string;
  /** Give up on this request after this many milliseconds. A timeout counts as a retryable failure. */
  timeoutMs?: number;
};
/** `data` is the parsed JSON body when there is one, else the text ("" for an empty body). */
export type DriveRawResponse = { status: number; headers: Headers; data: unknown };

export type GoogleDriveStoreDeps = {
  /** A ready Drive client. Tests pass a fake; production builds one from the credentials. */
  drive?: drive_v3.Drive;
  /** Authorised raw HTTP for resumable uploads. Defaults to the service account's own client. */
  request?: (req: DriveRawRequest) => Promise<DriveRawResponse>;
  /** Waits `ms` milliseconds (the retry backoff). Tests pass an instant one. */
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Every way a raw (resumable upload) request can fail, and the ONLY error such a
 * request ever throws. It carries a status (0 when Drive never answered), Drive's
 * reason and a short error code, and nothing else: the library's own error holds
 * the request's URL, which for a resumable upload is the session address, and
 * whoever has that address can finish the upload. No cause, no config, no URL.
 */
class DriveHttpError extends Error {
  readonly status: number;
  readonly reason: string | undefined;
  readonly code: string | undefined;
  constructor(status: number, reason: string | undefined, code?: string) {
    super(status > 0 ? `Google Drive answered HTTP ${status}${reason ? ` (${reason})` : ""}.` : `Google Drive could not be reached${code ? ` (${code})` : ""}.`);
    this.name = "DriveHttpError";
    this.status = status;
    this.reason = reason;
    this.code = code;
  }
}

type DriveFile = drive_v3.Schema$File;
type JwtClient = InstanceType<(typeof import("googleapis"))["google"]["auth"]["JWT"]>;

const KIB = 1024;
const MIB = 1024 * KIB;

const FOLDER_MIME = "application/vnd.google-apps.folder";
const ENTRY_FIELDS = "id,name,mimeType,size,md5Checksum,modifiedTime,appProperties";
const PROBE_NAME = ".write-probe";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

/** A Buffer up to this size goes up in one request; anything bigger, and any stream, is resumable. */
const SMALL_UPLOAD_LIMIT = 5 * MIB;
/** Bytes per resumable chunk. Google needs every chunk but the last to be a multiple of 256 KiB. */
const CHUNK_SIZE = 8 * MIB;

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 500;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);
/** Error codes that mean a request ran out of time: the library's own "TimeoutError" and the socket's "ETIMEDOUT". */
const TIMEOUT_CODES = new Set(["TimeoutError", "ETIMEDOUT"]);
/** Error codes of a dropped or refused connection: worth one more try (a retried write looks its name up first, so it cannot duplicate). */
const RETRY_CODES = new Set(["ECONNRESET", "EPIPE", "EAI_AGAIN", "ECONNREFUSED", "ENOTFOUND"]);

/** How long a request may take before it is given up on (and retried), and how long a download may wait for its headers. */
const API_TIMEOUT_MS = 30_000;
/** A chunk (up to 8 MiB) and a server-side copy of a big file carry or do far more than an API call, so they get longer. */
const TRANSFER_TIMEOUT_MS = 120_000;

/** Passed to every googleapis call: this file's retry is the only one, and no call may hang. */
const API_OPTIONS = { retry: false, timeout: API_TIMEOUT_MS } as const;

const CANNOT_REPLACE_HINT =
  "A file with this name is already in the destination with different content, and this role can add files but not trash them. Remove or rename the old file by hand, or give the service account the Content manager role.";

const escapeQuery = (value: string): string => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const md5Hex = (bytes: Buffer): string => createHash("md5").update(bytes).digest("hex");

export function createGoogleDriveStore(config: DriveConfig, deps: GoogleDriveStoreDeps = {}): DriveStore {
  return new GoogleDriveStore(config, deps);
}

class GoogleDriveStore implements DriveStore {
  readonly rootId: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private clients: Promise<{ auth: JwtClient; drive: drive_v3.Drive }> | undefined;

  constructor(
    private readonly config: DriveConfig,
    private readonly deps: GoogleDriveStoreDeps
  ) {
    this.rootId = config.folderId;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // ---- DriveStore ----------------------------------------------------------

  async ensureFolder(parentId: string, name: string): Promise<string> {
    const folder = await this.call(async () => {
      const existing = await this.findByName(parentId, name, true);
      if (existing) return existing;
      const drive = await this.api();
      const created = await drive.files.create(
        { requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] }, fields: "id", supportsAllDrives: true },
        API_OPTIONS
      );
      return created.data;
    });
    return folder.id!;
  }

  async list(folderId: string): Promise<DriveEntry[]> {
    const entries: DriveEntry[] = [];
    let pageToken: string | undefined;
    do {
      const token = pageToken;
      const page = await this.call(async () => {
        const drive = await this.api();
        return drive.files.list(
          {
            q: `'${escapeQuery(folderId)}' in parents and trashed = false`,
            fields: `files(${ENTRY_FIELDS}),nextPageToken`,
            pageSize: 1000,
            pageToken: token,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
          },
          API_OPTIONS
        );
      });
      for (const file of page.data.files ?? []) entries.push(toEntry(file));
      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken);
    return entries;
  }

  async upload(
    folderId: string,
    name: string,
    body: Buffer | Readable,
    opts?: UploadOptions
  ): Promise<DriveEntry> {
    let sent: { file: DriveFile; md5: string };
    if (Buffer.isBuffer(body) && body.length <= SMALL_UPLOAD_LIMIT) {
      sent = { file: await this.uploadInOneRequest(folderId, name, body, opts), md5: md5Hex(body) };
    } else {
      sent = await this.uploadResumable(folderId, name, body, opts);
    }
    await this.verify(sent.file, name, sent.md5);
    return toEntry(sent.file);
  }

  async download(fileId: string): Promise<Buffer> {
    const stream = await this.openStream(fileId);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  }

  /**
   * The download is bounded by the time to HEADERS (30 s), not by the whole transfer: gaxios's `timeout` also cuts
   * the body read, so it would truncate a big file on a slow link. A timer aborts the call and is cleared the moment
   * the headers arrive; reading the body then has no total cap. A header timeout is a timeout error, and is retried
   * like any other (nothing has been consumed yet).
   */
  async openStream(fileId: string): Promise<Readable> {
    const response = await this.call(async () => {
      const drive = await this.api();
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, API_TIMEOUT_MS);
      try {
        return await drive.files.get({ fileId, alt: "media", supportsAllDrives: true }, { retry: false, responseType: "stream", signal: controller.signal });
      } catch (error) {
        // Whatever the library throws for an aborted call, it was OUR timer, so it is a timeout.
        throw timedOut ? timeoutError() : error;
      } finally {
        clearTimeout(timer);
      }
    });
    return response.data as unknown as Readable;
  }

  async copy(fileId: string, folderId: string, name: string): Promise<DriveEntry> {
    const source = await this.call(async () => {
      const drive = await this.api();
      return (await drive.files.get({ fileId, fields: ENTRY_FIELDS, supportsAllDrives: true }, API_OPTIONS)).data;
    });
    const file = await this.call(async () => {
      // Looked up again on every attempt, so a copy that Drive finished but whose answer was lost (or that timed out
      // on our side) is found by the same-md5 rule instead of repeated. One gap remains: if the first copy only lands
      // AFTER this lookup, a second identical file can appear; later lookups take the oldest, so it does no harm.
      const existing = await this.findByName(folderId, name, false);
      if (existing?.id) {
        if (existing.md5Checksum && existing.md5Checksum === source.md5Checksum) return existing;
        if (!(await this.readCapabilities()).canTrash) throw new DriveAccessError("Google Drive cannot replace the existing file.", CANNOT_REPLACE_HINT);
        await this.trashFile(existing.id);
      }
      const drive = await this.api();
      const response = await drive.files.copy(
        { fileId, requestBody: { name, parents: [folderId], appProperties: source.appProperties ?? {} }, fields: ENTRY_FIELDS, supportsAllDrives: true },
        // A server-side copy of a big file can take longer than an ordinary call.
        { ...API_OPTIONS, timeout: TRANSFER_TIMEOUT_MS }
      );
      return response.data;
    });
    if (source.md5Checksum) await this.verify(file, name, source.md5Checksum);
    return toEntry(file);
  }

  async trash(id: string): Promise<void> {
    await this.call(() => this.trashFile(id));
  }

  async checkWritable(): Promise<void> {
    await this.atRoot(async () => {
      const probe = await this.upload(this.rootId, PROBE_NAME, Buffer.from("1"));
      // A Contributor cannot trash: its probe stays, and the next probe updates it in place.
      if ((await this.capabilities()).canTrash) await this.trash(probe.id);
    });
  }

  async capabilities(): Promise<DriveCapabilities> {
    return this.atRoot(() => this.call(() => this.readCapabilities()));
  }

  // ---- uploads -------------------------------------------------------------

  /** Up to 5 MB: one googleapis call (multipart), so each attempt can send a fresh stream of the same Buffer. */
  private async uploadInOneRequest(
    folderId: string,
    name: string,
    body: Buffer,
    opts?: UploadOptions
  ): Promise<DriveFile> {
    const mimeType = opts?.mimeType;
    let firstAttempt = true;
    return this.call(async () => {
      // Looked up again on every attempt (only a first attempt with knownNew skips it): a create whose answer was lost must be found, not repeated.
      const skipLookup = opts?.knownNew === true && firstAttempt;
      firstAttempt = false;
      const existing = skipLookup ? null : await this.findByName(folderId, name, false);
      const drive = await this.api();
      // googleapis pipes the body, so it must be a stream.
      const media = { mimeType, body: Readable.from([body]) };
      if (existing?.id) {
        const response = await drive.files.update(
          {
            fileId: existing.id,
            requestBody: { appProperties: replacementProperties(existing, opts?.appProperties) as Record<string, string>, ...(mimeType ? { mimeType } : {}) },
            media,
            fields: ENTRY_FIELDS,
            supportsAllDrives: true,
          },
          API_OPTIONS
        );
        return response.data;
      }
      const response = await drive.files.create(
        {
          requestBody: { name, parents: [folderId], ...(mimeType ? { mimeType } : {}), ...(opts?.appProperties ? { appProperties: opts.appProperties } : {}) },
          media,
          fields: ENTRY_FIELDS,
          supportsAllDrives: true,
        },
        API_OPTIONS
      );
      return response.data;
    });
  }

  /**
   * Google's resumable protocol: one request opens a session, then the bytes go
   * up in 8 MiB chunks, each stating its place in the file (`Content-Range`).
   *
   * Retry rule for streams, kept simple: a stream can be read only once, so it
   * is never replayed. Opening the session is retried (nothing has been read
   * yet). Each chunk is held in memory while it is sent, so a failed chunk is
   * retried alone: ask Drive how many bytes it has, then send the rest of that
   * chunk. Any other failure, including the stream's own, is thrown, and the
   * caller starts the file again.
   */
  private async uploadResumable(
    folderId: string,
    name: string,
    body: Buffer | Readable,
    opts?: UploadOptions
  ): Promise<{ file: DriveFile; md5: string }> {
    const size = Buffer.isBuffer(body) ? body.length : undefined;
    let firstAttempt = true;
    const session = await this.call(async () => {
      // As in uploadInOneRequest: only the first attempt of a knownNew upload skips the lookup.
      const skipLookup = opts?.knownNew === true && firstAttempt;
      firstAttempt = false;
      const existing = skipLookup ? null : await this.findByName(folderId, name, false);
      return this.openSession(existing, folderId, name, size, opts);
    });

    const hash = createHash("md5");
    const blocks = chunksOf(body)[Symbol.asyncIterator]();
    let file: DriveFile | null = null;
    let offset = 0;
    try {
      let current = await blocks.next();
      if (current.done) file = await this.sendChunk(session, name, Buffer.alloc(0), 0, 0);
      while (!current.done) {
        const block = current.value;
        hash.update(block);
        // Reading one block ahead is how the last chunk is known, and it is the only chunk that states the total.
        const next = await blocks.next();
        file = await this.sendChunk(session, name, block, offset, next.done ? offset + block.length : null);
        offset += block.length;
        current = next;
      }
    } catch (error) {
      // Chunk failures get the same plain-English explanation as every other Drive call (a stream's own error passes through).
      throw explainAccess(error);
    }
    if (!file) throw new Error(`Google Drive did not confirm the upload of "${name}".`);
    return { file, md5: hash.digest("hex") };
  }

  /** Asks Drive for an upload address for this file (a new one, or an edit of `existing`). `size` is the body's length when known. */
  private async openSession(
    existing: DriveFile | null,
    folderId: string,
    name: string,
    size: number | undefined,
    opts?: UploadOptions
  ): Promise<string> {
    const mimeType = opts?.mimeType;
    const headers = {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mimeType ?? "application/octet-stream",
      ...(size !== undefined ? { "X-Upload-Content-Length": String(size) } : {}),
    };
    const params = { uploadType: "resumable", supportsAllDrives: true, fields: ENTRY_FIELDS };
    const response = existing?.id
      ? await this.raw({
          method: "PATCH",
          url: `${UPLOAD_URL}/${encodeURIComponent(existing.id)}`,
          params,
          headers,
          body: JSON.stringify({ appProperties: replacementProperties(existing, opts?.appProperties), ...(mimeType ? { mimeType } : {}) }),
          timeoutMs: API_TIMEOUT_MS,
        })
      : await this.raw({
          method: "POST",
          url: UPLOAD_URL,
          params,
          headers,
          body: JSON.stringify({ name, parents: [folderId], ...(mimeType ? { mimeType } : {}), ...(opts?.appProperties ? { appProperties: opts.appProperties } : {}) }),
          timeoutMs: API_TIMEOUT_MS,
        });
    const location = response.headers.get("location");
    if (!location) throw new Error("Google Drive did not give an upload address.");
    return location;
  }

  /**
   * Sends one chunk (`offset` is where it starts in the file, `total` the file's
   * size when this is the last chunk). Returns the finished file when Drive says
   * the upload is complete, else null.
   */
  private async sendChunk(session: string, name: string, block: Buffer, offset: number, total: number | null): Promise<DriveFile | null> {
    const end = offset + block.length;
    let from = offset; // the first byte of this chunk that Drive does not have yet
    for (let attempt = 0; ; attempt++) {
      let answer: DriveRawResponse;
      try {
        const range = block.length === 0 ? `bytes */${total}` : `bytes ${from}-${end - 1}/${total ?? "*"}`;
        answer = await this.raw({ method: "PUT", url: session, headers: { "Content-Range": range }, body: block.subarray(from - offset), timeoutMs: TRANSFER_TIMEOUT_MS });
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS - 1 || !isRetryable(error)) throw error;
        await this.sleep(BASE_DELAY_MS * 2 ** attempt);
        // Did Drive keep any of it (or all of it)? A failure here is not retried: the upload fails and the caller starts over.
        answer = await this.raw({ method: "PUT", url: session, headers: { "Content-Range": `bytes */${total ?? "*"}` }, timeoutMs: API_TIMEOUT_MS });
      }
      if (answer.status === 200 || answer.status === 201) return answer.data as DriveFile;

      // 308: Drive has the file up to the byte named in the Range header.
      const kept = keptBytes(answer);
      if (kept < offset) throw new Error(`Google Drive lost part of "${name}" that it had already confirmed. Upload it again.`);
      if (kept >= end) return null;
      if (attempt >= MAX_ATTEMPTS - 1) throw new Error(`Google Drive keeps accepting only part of a chunk of "${name}".`);
      from = kept;
    }
  }

  // ---- single Drive calls (no retry of their own) --------------------------

  private async readCapabilities(): Promise<DriveCapabilities> {
    const drive = await this.api();
    const response = await drive.files.get(
      { fileId: this.rootId, fields: "capabilities(canAddChildren,canTrashChildren)", supportsAllDrives: true },
      API_OPTIONS
    );
    return { canAdd: response.data.capabilities?.canAddChildren === true, canTrash: response.data.capabilities?.canTrashChildren === true };
  }

  private async trashFile(id: string): Promise<void> {
    const drive = await this.api();
    await drive.files.update({ fileId: id, requestBody: { trashed: true }, fields: "id", supportsAllDrives: true }, API_OPTIONS);
  }

  /** The oldest live file (or folder) called exactly `name` in `parentId`, or null. */
  private async findByName(parentId: string, name: string, folder: boolean): Promise<DriveFile | null> {
    const drive = await this.api();
    const response = await drive.files.list(
      {
        q: `'${escapeQuery(parentId)}' in parents and trashed = false and name = '${escapeQuery(name)}' and mimeType ${folder ? "=" : "!="} '${FOLDER_MIME}'`,
        fields: `files(${ENTRY_FIELDS})`,
        orderBy: "createdTime",
        pageSize: 100,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      },
      API_OPTIONS
    );
    return (response.data.files ?? []).find((file) => file.name === name) ?? null;
  }

  // ---- clients -------------------------------------------------------------

  /** Builds the service account client (and the Drive client on it) on first use, so the library only loads when needed. */
  private signedIn(): Promise<{ auth: JwtClient; drive: drive_v3.Drive }> {
    this.clients ??= (async () => {
      const { google } = await import("googleapis");
      // The key is read by name: `credentials` hides private_key from enumeration, so it must not be spread or copied.
      const auth = new google.auth.JWT({
        email: this.config.credentials.client_email,
        key: this.config.credentials.private_key,
        scopes: [DRIVE_SCOPE],
        subject: this.config.impersonate ?? undefined,
      });
      return { auth, drive: google.drive({ version: "v3", auth }) };
    })();
    return this.clients;
  }

  private async api(): Promise<drive_v3.Drive> {
    return this.deps.drive ?? (await this.signedIn()).drive;
  }

  /**
   * The one place a raw HTTP request is made (session start, chunk, status question).
   * 4xx and 5xx become errors; 308 (resume incomplete) is an ordinary answer. The
   * ONLY error that leaves here is a fresh DriveHttpError holding a status, a
   * reason and a code: the library's error is never passed on, because it carries
   * the request URL (the upload session address) and request headers.
   */
  private async raw(req: DriveRawRequest): Promise<DriveRawResponse> {
    const send = this.deps.request ?? (await this.signedInSender());
    let response: DriveRawResponse;
    try {
      response = await send(req);
    } catch (error) {
      // Decide whether it was a timeout BEFORE the original error (and its cause) is thrown away.
      throw new DriveHttpError(statusOf(error) ?? 0, safeToken(reasonOf(error)), isTimeout(error) ? "TimeoutError" : safeToken(codeOf(error)));
    }
    if (response.status >= 400) throw new DriveHttpError(response.status, safeToken(reasonOf({ response: { data: response.data } })));
    return response;
  }

  /** Raw HTTP over the service account's own client (set up first, so a setup problem shows as itself). */
  private async signedInSender(): Promise<(req: DriveRawRequest) => Promise<DriveRawResponse>> {
    const { auth } = await this.signedIn();
    return async (req) => {
      const response = await auth.request<string>({
        url: req.url,
        method: req.method,
        params: req.params,
        headers: req.headers,
        data: req.body,
        timeout: req.timeoutMs,
        responseType: "text",
        // Status codes are read here, not thrown by the library: 308 is the normal answer to a chunk.
        validateStatus: () => true,
        retry: false,
      });
      return { status: response.status, headers: response.headers, data: parseJson(response.data) };
    };
  }

  // ---- retry, error translation, integrity ---------------------------------

  /** Runs `fn`, retrying the failures worth retrying, and explains the access problems a person can fix. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (error) {
          if (attempt >= MAX_ATTEMPTS - 1 || !isRetryable(error)) throw error;
          await this.sleep(BASE_DELAY_MS * 2 ** attempt);
        }
      }
    } catch (error) {
      throw explainAccess(error);
    }
  }

  /** For work on the root folder alone: a 404 there means it is missing or not shared with this account. */
  private async atRoot<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
      throw new DriveAccessError("Google Drive cannot find the backup folder.", `Folder not found, or not shared with ${this.config.credentials.client_email}.`);
    }
  }

  /**
   * Compares the checksum Drive reports with the one of the bytes that were sent.
   *
   * On a mismatch the file is trashed even when this upload edited an EXISTING
   * file in place: by then that file holds the bad bytes, so leaving it would
   * leave a corrupt file under a good name (the previous version is gone). This is
   * best effort and its failure is ignored: a Contributor cannot trash, so there
   * the bad file stays until the caller's retry edits it again. Either way the
   * caller gets the DriveIntegrityError, never a quiet success.
   */
  private async verify(file: DriveFile, name: string, expectedMd5: string): Promise<void> {
    if (file.md5Checksum === expectedMd5) return;
    if (file.id) await this.trash(file.id).catch(() => undefined);
    throw new DriveIntegrityError(
      `Google Drive stored "${name}" with checksum ${file.md5Checksum ?? "(none reported)"}, but the bytes sent have checksum ${expectedMd5}.`
    );
  }
}

/**
 * The body of an in-place replacement: Drive merges appProperties on update, so
 * keys that are no longer wanted are cleared with null, which makes the new set
 * replace the old one as a whole (like the other stores).
 */
function replacementProperties(existing: DriveFile, wanted: Record<string, string> | undefined): Record<string, string | null> {
  const cleared = Object.fromEntries(Object.keys(existing.appProperties ?? {}).map((key) => [key, null]));
  return { ...cleared, ...(wanted ?? {}) };
}

/** The body as blocks of CHUNK_SIZE bytes (the last one may be shorter, and an empty body gives none). */
async function* chunksOf(body: Buffer | Readable): AsyncGenerator<Buffer> {
  if (Buffer.isBuffer(body)) {
    for (let start = 0; start < body.length; start += CHUNK_SIZE) yield body.subarray(start, start + CHUNK_SIZE);
    return;
  }
  let pending: Buffer[] = [];
  let pendingLength = 0;
  for await (const piece of body) {
    let rest = Buffer.from(piece as Uint8Array);
    while (pendingLength + rest.length >= CHUNK_SIZE) {
      const take = CHUNK_SIZE - pendingLength;
      yield Buffer.concat([...pending, rest.subarray(0, take)]);
      pending = [];
      pendingLength = 0;
      rest = rest.subarray(take);
    }
    if (rest.length > 0) {
      pending.push(rest);
      pendingLength += rest.length;
    }
  }
  if (pendingLength > 0) yield Buffer.concat(pending);
}

/** How many bytes of the file Drive says it has, from the Range header of a 308 answer (no header: none). */
function keptBytes(response: DriveRawResponse): number {
  const match = /^bytes=0-(\d+)$/.exec(response.headers.get("range") ?? "");
  return match ? Number(match[1]) + 1 : 0;
}

function parseJson(text: string): unknown {
  if (typeof text !== "string" || text === "") return text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toEntry(file: DriveFile): DriveEntry {
  const isFolder = file.mimeType === FOLDER_MIME;
  return {
    id: file.id ?? "",
    name: file.name ?? "",
    isFolder,
    size: isFolder || file.size == null ? null : Number(file.size),
    md5: isFolder ? null : (file.md5Checksum ?? null),
    modifiedTime: file.modifiedTime ?? "",
    appProperties: file.appProperties ?? {},
  };
}

type ErrorShape = {
  status?: unknown;
  code?: unknown;
  reason?: unknown;
  response?: { status?: unknown; data?: { error?: { errors?: { reason?: unknown }[] } } };
  errors?: { reason?: unknown }[];
};

/** The HTTP status of a failed Drive call (googleapis puts it on `status` and on `response.status`), if it has one. */
function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const shape = error as ErrorShape;
  const status = shape.status ?? shape.response?.status;
  return typeof status === "number" ? status : undefined;
}

/** Drive's machine-readable reason for a failure ("rateLimitExceeded", "storageQuotaExceeded"), if it gave one. */
function reasonOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const shape = error as ErrorShape;
  const reason = shape.reason ?? shape.response?.data?.error?.errors?.[0]?.reason ?? shape.errors?.[0]?.reason;
  return typeof reason === "string" ? reason : undefined;
}

/** The short error code of a failed call ("TimeoutError", "ECONNRESET"), if it has one. */
function codeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as ErrorShape).code;
  return typeof code === "string" ? code : undefined;
}

/** A value that is safe to keep in an error we throw: a short plain word, never a URL or anything with punctuation. */
function safeToken(value: string | undefined): string | undefined {
  return value !== undefined && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : undefined;
}

/** The error a timed-out download raises: a plain TimeoutError with no URL or request in it. */
function timeoutError(): Error {
  return Object.assign(new Error("Google Drive did not start answering in time."), { code: "TimeoutError" });
}

/**
 * Whether a failed call ran out of time. gaxios 7 reports a timeout (checked on Node 24, against a server that never
 * answers) as an error with NO code and NO status, whose `cause` is a node-fetch AbortError (`name: "AbortError"`,
 * `type: "aborted"`): so, besides the codes, the name and type of the error and of its cause are read too.
 */
function isTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = codeOf(error);
  if (code !== undefined && TIMEOUT_CODES.has(code)) return true;
  const shape = error as { name?: unknown; type?: unknown; cause?: { name?: unknown; type?: unknown } | null };
  const named = (name: unknown): boolean => name === "AbortError" || name === "TimeoutError";
  return named(shape.name) || named(shape.cause?.name) || shape.type === "aborted" || shape.cause?.type === "aborted";
}

function isRetryable(error: unknown): boolean {
  if (isTimeout(error)) return true;
  const code = codeOf(error);
  if (code !== undefined && RETRY_CODES.has(code)) return true;
  const status = statusOf(error);
  if (status === undefined) return false;
  if (RETRY_STATUSES.has(status)) return true;
  const reason = reasonOf(error);
  return status === 403 && reason !== undefined && RATE_LIMIT_REASONS.has(reason);
}

/** Turns the 403s that mean "wrong kind of folder" or "wrong role" into a DriveAccessError with a fix. Anything else is returned as it came. */
function explainAccess(error: unknown): unknown {
  if (statusOf(error) !== 403) return error;
  switch (reasonOf(error)) {
    case "storageQuotaExceeded":
      return new DriveAccessError("Google Drive would not store the file.", HINT_SHARED_DRIVE);
    case "insufficientFilePermissions":
    case "forbidden":
      return new DriveAccessError("Google Drive says this account is not allowed to do that.", HINT_CONTRIBUTOR);
    default:
      return error;
  }
}
