import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { drive_v3 } from "googleapis";

import type { DriveRawRequest, DriveRawResponse } from "@/lib/drive/google-store";

/**
 * A hand-rolled in-memory stand-in for the part of Google Drive v3 that
 * src/lib/drive/google-store.ts uses, for tests. It is deliberately STRICT, so a
 * bug that only the real Drive would catch shows up here:
 *
 * - every call must pass `supportsAllDrives: true` (and `list` also
 *   `includeItemsFromAllDrives: true`), otherwise it answers 404 like Drive does
 *   for anything that lives in a Shared Drive;
 * - only the fields named in `fields` come back (Drive's default is just id,
 *   name and mimeType), so forgetting to ask for `md5Checksum` fails a test;
 * - `list` queries are parsed, and a query shape the store never generates is rejected;
 * - `files.create` never merges same-name files (Drive allows duplicates);
 * - a Contributor (`rights.canTrash === false`) cannot trash, and `files.delete`
 *   throws, because the store must never call it;
 * - the resumable endpoint (`request`) follows Google's chunked protocol: the
 *   chunks must arrive in order and every non-final chunk must be a multiple of 256 KiB.
 */

// The fake reads googleapis call parameters by name; they are JSON-like objects of mixed shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Params = Record<string, any>;

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const CHUNK_MULTIPLE = 256 * 1024;

type Node = {
  id: string;
  parentId: string | null;
  name: string;
  mimeType: string;
  bytes: Buffer | null;
  appProperties: Record<string, string>;
  modifiedTime: string;
  seq: number;
  trashed: boolean;
};

export type FakeApiError = Error & { code: number; status: number; response: { status: number; data: unknown } };

/** An error shaped like the one googleapis throws for an HTTP failure. */
export function driveError(status: number, reason: string, message = `fake Drive ${status} ${reason}`): FakeApiError {
  const error = new Error(message) as FakeApiError;
  error.code = status;
  error.status = status;
  error.response = { status, data: { error: { code: status, message, errors: [{ reason, message }] } } };
  return error;
}

export type FakeCall = { method: string; params: Params; options: Params | undefined };
export type RawFailure = { status: number; reason?: string; persistBytes?: number };

type Session = {
  id: string;
  fields: string | undefined;
  target: { kind: "create"; parentId: string; name: string; mimeType: string | undefined; appProperties: Record<string, string> } | { kind: "update"; fileId: string; appProperties: Record<string, string> };
  chunks: Buffer[];
  received: number;
  finished: Node | null;
};

type Mask = { [key: string]: Mask | true };

export type FakeDrive = ReturnType<typeof makeFakeDrive>;

export function makeFakeDrive(opts: { rootId?: string; maxPageSize?: number } = {}) {
  const rootId = opts.rootId ?? "fake-root-folder-id";
  const maxPageSize = opts.maxPageSize ?? 1000;
  const nodes = new Map<string, Node>();
  const rights = { canAdd: true, canTrash: true };
  const calls: FakeCall[] = [];
  const rawCalls: { kind: "init" | "put" | "status"; request: DriveRawRequest }[] = [];
  const failures = new Map<string, (Error | null)[]>();
  const afterFailures = new Map<string, Error[]>();
  const rawFailures: Record<"init" | "put" | "status", (RawFailure | null)[]> = { init: [], put: [], status: [] };
  const sessions = new Map<string, Session>();
  const state = { seq: 1, corruptNext: false, hideMd5: false };
  /** What the next streamed downloads do instead of answering at once. */
  const downloadPlans: ({ kind: "hold"; rejectWith: () => Error } | { kind: "slow"; delayMs: number })[] = [];

  nodes.set(rootId, { id: rootId, parentId: null, name: "", mimeType: FOLDER_MIME, bytes: null, appProperties: {}, modifiedTime: new Date().toISOString(), seq: 0, trashed: false });

  // ---- helpers -------------------------------------------------------------

  const isFolder = (node: Node): boolean => node.mimeType === FOLDER_MIME;

  function effectivelyTrashed(node: Node): boolean {
    for (let current: Node | undefined = node; current; current = current.parentId ? nodes.get(current.parentId) : undefined) {
      if (current.trashed) return true;
    }
    return false;
  }

  function pathOf(node: Node): string {
    const names: string[] = [];
    for (let current: Node | undefined = node; current && current.parentId !== null; current = nodes.get(current.parentId)) names.unshift(current.name);
    return names.join("/");
  }

  function md5Of(bytes: Buffer): string {
    return createHash("md5").update(bytes).digest("hex");
  }

  function addNode(parentId: string, name: string, mimeType: string, bytes: Buffer | null, appProperties: Record<string, string>): Node {
    const node: Node = { id: `fake-${state.seq}`, parentId, name, mimeType, bytes, appProperties: { ...appProperties }, modifiedTime: new Date(Date.UTC(2026, 11, 3, 6, 0, state.seq)).toISOString(), seq: state.seq, trashed: false };
    state.seq += 1;
    nodes.set(node.id, node);
    return node;
  }

  /** The Drive resource for a node: every field Drive could return. The `fields` mask then cuts it down. */
  function resource(node: Node): Record<string, unknown> {
    const folder = isFolder(node);
    const resourceBody: Record<string, unknown> = {
      id: node.id,
      name: node.name,
      mimeType: node.mimeType,
      modifiedTime: node.modifiedTime,
      appProperties: { ...node.appProperties },
      trashed: effectivelyTrashed(node),
      parents: node.parentId ? [node.parentId] : [],
      capabilities: { canAddChildren: rights.canAdd, canTrashChildren: rights.canTrash },
    };
    if (!folder) {
      const bytes = node.bytes ?? Buffer.alloc(0);
      resourceBody.size = String(bytes.length);
      if (!state.hideMd5) resourceBody.md5Checksum = md5Of(bytes);
    }
    return resourceBody;
  }

  function parseMask(text: string): Mask {
    let i = 0;
    const readList = (): Mask => {
      const mask: Mask = {};
      while (i < text.length && text[i] !== ")") {
        let name = "";
        while (i < text.length && !",()".includes(text[i])) name += text[i++];
        name = name.trim();
        if (text[i] === "(") {
          i += 1;
          mask[name] = readList();
          i += 1;
        } else if (name) {
          mask[name] = true;
        }
        if (text[i] === ",") i += 1;
      }
      return mask;
    };
    return readList();
  }

  function pick(value: unknown, mask: Mask): unknown {
    if (Array.isArray(value)) return value.map((item) => pick(item, mask));
    if (value === null || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(mask)) {
      const field = (value as Record<string, unknown>)[key];
      if (field === undefined) continue;
      out[key] = sub === true ? field : pick(field, sub);
    }
    return out;
  }

  const project = (node: Node, fields: string | undefined): unknown => pick(resource(node), parseMask(fields ?? "id,name,mimeType"));

  function requireAllDrives(method: string, params: Params): void {
    if (params.supportsAllDrives !== true) throw driveError(404, "notFound", `fake Drive: ${method} without supportsAllDrives cannot see Shared Drive items`);
    if (method === "files.list" && params.includeItemsFromAllDrives !== true) throw driveError(404, "notFound", "fake Drive: files.list without includeItemsFromAllDrives");
  }

  function enter(method: string, params: Params, options?: Params): void {
    calls.push({ method, params, options });
    requireAllDrives(method, params);
    const queue = failures.get(method);
    if (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (next) throw next;
    }
  }

  function liveNode(id: string): Node {
    const node = nodes.get(id);
    if (!node) throw driveError(404, "notFound", `File not found: ${id}.`);
    return node;
  }

  function liveFolder(id: string): Node {
    const node = liveNode(id);
    if (!isFolder(node)) throw driveError(404, "notFound", `Not a folder: ${id}.`);
    return node;
  }

  async function readAll(body: unknown): Promise<Buffer> {
    if (!(body instanceof Readable)) throw new Error("fake Drive: media.body must be a Readable stream, like the real googleapis multipart upload needs");
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  }

  function store(bytes: Buffer): Buffer {
    if (!state.corruptNext) return bytes;
    state.corruptNext = false;
    const damaged = Buffer.from(bytes.length > 0 ? bytes : Buffer.from([0]));
    damaged[0] = damaged[0] ^ 0xff;
    return damaged;
  }

  /** Applies a patch to appProperties the way Drive does: keys merge, a null value deletes the key. */
  function patchProperties(node: Node, patch: Record<string, string | null> | undefined): void {
    if (!patch) return;
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete node.appProperties[key];
      else node.appProperties[key] = value;
    }
  }

  function unquote(literal: string): string {
    return literal.slice(1, -1).replace(/\\(.)/g, "$1");
  }

  function runQuery(query: string): Node[] {
    const quoted = "'(?:[^'\\\\]|\\\\.)*'";
    const condition = new RegExp(`(${quoted})\\s+in\\s+parents|trashed\\s*=\\s*(true|false)|name\\s*=\\s*(${quoted})|mimeType\\s*(!?=)\\s*(${quoted})`, "g");
    let parentId: string | null = null;
    let trashed: boolean | null = null;
    let name: string | null = null;
    let mime: { equal: boolean; value: string } | null = null;
    let rest = query;
    for (const m of query.matchAll(condition)) {
      rest = rest.replace(m[0], "");
      if (m[1] !== undefined) parentId = unquote(m[1]);
      else if (m[2] !== undefined) trashed = m[2] === "true";
      else if (m[3] !== undefined) name = unquote(m[3]);
      else mime = { equal: m[4] === "=", value: unquote(m[5]) };
    }
    if (rest.replace(/\band\b/g, "").trim() !== "") throw new Error(`fake Drive does not understand the query: ${query}`);
    if (parentId === null) throw new Error(`fake Drive needs an "in parents" condition: ${query}`);
    liveFolder(parentId);
    return [...nodes.values()]
      .filter((n) => n.parentId === parentId)
      .filter((n) => trashed === null || effectivelyTrashed(n) === trashed)
      .filter((n) => name === null || n.name.toLowerCase() === name.toLowerCase())
      .filter((n) => mime === null || (n.mimeType === mime.value) === mime.equal)
      .sort((a, b) => a.seq - b.seq);
  }

  // ---- files API -----------------------------------------------------------

  /** Lets a queued "failure after the effect" fire once the write has really happened, like a response lost on the way back. */
  function afterEffect<A extends unknown[], R>(method: string, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return async (...args: A) => {
      const result = await fn(...args);
      const queue = afterFailures.get(method);
      if (queue && queue.length > 0) throw queue.shift()!;
      return result;
    };
  }

  const files = {
    list: async (params: Params, options?: Params) => {
      enter("files.list", params, options);
      if (params.orderBy !== undefined && params.orderBy !== "createdTime") throw new Error(`fake Drive does not support orderBy ${params.orderBy}`);
      // Drive promises no order unless asked: without orderBy, the fake hands out the newest first.
      const all = runQuery(String(params.q));
      if (params.orderBy !== "createdTime") all.reverse();
      const pageSize = Math.min(params.pageSize ?? 100, maxPageSize);
      const offset = params.pageToken ? Number(params.pageToken) : 0;
      const page = all.slice(offset, offset + pageSize);
      const next = offset + pageSize < all.length ? String(offset + pageSize) : undefined;
      const mask = parseMask(params.fields ?? "files(id,name,mimeType)");
      const data: Record<string, unknown> = {};
      if (mask.files) data.files = page.map((n) => pick(resource(n), mask.files as Mask));
      if (mask.nextPageToken && next) data.nextPageToken = next;
      return { data };
    },

    get: async (params: Params, options?: Params) => {
      enter("files.get", params, options);
      const node = liveNode(String(params.fileId));
      if (params.alt === "media") {
        if (isFolder(node)) throw driveError(403, "fileNotDownloadable", "Only files with binary content can be downloaded.");
        if (options?.responseType !== "stream") throw new Error("fake Drive: the store must ask for responseType stream when it downloads");
        const plan = downloadPlans.shift();
        if (plan?.kind === "hold") {
          // Drive never sends headers: the call stays open until the caller's AbortSignal fires, like a real fetch.
          await new Promise<never>((_, reject) => {
            const signal = options?.signal as AbortSignal | undefined;
            if (!signal) return;
            if (signal.aborted) reject(plan.rejectWith());
            else signal.addEventListener("abort", () => reject(plan.rejectWith()), { once: true });
          });
        }
        const bytes = Buffer.from(node.bytes ?? Buffer.alloc(0));
        if (plan?.kind === "slow") {
          // Headers arrive at once, then the body trickles in, three parts, `delayMs` apart.
          const third = Math.ceil(bytes.length / 3);
          const parts = [bytes.subarray(0, third), bytes.subarray(third, 2 * third), bytes.subarray(2 * third)];
          return {
            data: Readable.from(
              (async function* () {
                for (const part of parts) {
                  await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
                  yield part;
                }
              })()
            ),
          };
        }
        return { data: Readable.from([bytes]) };
      }
      return { data: project(node, params.fields) };
    },

    create: async (params: Params, options?: Params) => {
      enter("files.create", params, options);
      const body = params.requestBody ?? {};
      const parentId: string = body.parents?.[0];
      liveFolder(parentId);
      if (!rights.canAdd) throw driveError(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
      const bytes = params.media ? store(await readAll(params.media.body)) : null;
      const mimeType = body.mimeType ?? params.media?.mimeType ?? "application/octet-stream";
      const node = addNode(parentId, String(body.name), bytes === null ? (body.mimeType ?? FOLDER_MIME) : mimeType, bytes, body.appProperties ?? {});
      return { data: project(node, params.fields) };
    },

    update: async (params: Params, options?: Params) => {
      enter("files.update", params, options);
      const node = liveNode(String(params.fileId));
      const body = params.requestBody ?? {};
      if (body.trashed === true && !rights.canTrash) throw driveError(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
      if (params.media) {
        if (!rights.canAdd) throw driveError(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
        node.bytes = store(await readAll(params.media.body));
        if (body.mimeType) node.mimeType = body.mimeType;
        else if (params.media.mimeType) node.mimeType = params.media.mimeType;
      }
      patchProperties(node, body.appProperties);
      if (body.trashed !== undefined) node.trashed = body.trashed;
      node.modifiedTime = new Date(Date.UTC(2026, 11, 3, 7, 0, state.seq)).toISOString();
      state.seq += 1;
      return { data: project(node, params.fields) };
    },

    copy: async (params: Params, options?: Params) => {
      enter("files.copy", params, options);
      const source = liveNode(String(params.fileId));
      if (isFolder(source)) throw driveError(403, "cannotCopyFile", "Folders cannot be copied.");
      const body = params.requestBody ?? {};
      liveFolder(body.parents?.[0]);
      if (!rights.canAdd) throw driveError(403, "insufficientFilePermissions", "The user does not have sufficient permissions for this file.");
      const node = addNode(body.parents[0], String(body.name ?? source.name), source.mimeType, store(Buffer.from(source.bytes ?? Buffer.alloc(0))), body.appProperties ?? {});
      return { data: project(node, params.fields) };
    },

    delete: async (params: Params) => {
      calls.push({ method: "files.delete", params, options: undefined });
      throw new Error("files.delete must never be called: the app is a Contributor and trash is the only way to remove a file");
    },
  };

  files.create = afterEffect("files.create", files.create);
  files.update = afterEffect("files.update", files.update);
  files.copy = afterEffect("files.copy", files.copy);

  // ---- the resumable endpoint ----------------------------------------------

  const header = (req: DriveRawRequest, name: string): string | undefined => {
    for (const [key, value] of Object.entries(req.headers ?? {})) if (key.toLowerCase() === name.toLowerCase()) return value;
    return undefined;
  };

  const reply = (status: number, data: unknown = "", headers: Record<string, string> = {}): DriveRawResponse => ({ status, headers: new Headers(headers), data });
  const failure = (f: RawFailure): DriveRawResponse => reply(f.status, { error: { code: f.status, message: `fake raw ${f.status}`, errors: f.reason ? [{ reason: f.reason, message: f.reason }] : [] } });

  function finishSession(session: Session): Node {
    if (session.finished) return session.finished;
    const bytes = store(Buffer.concat(session.chunks));
    const target = session.target;
    if (target.kind === "create") {
      session.finished = addNode(target.parentId, target.name, target.mimeType ?? "application/octet-stream", bytes, target.appProperties);
    } else {
      const node = liveNode(target.fileId);
      node.bytes = bytes;
      patchProperties(node, target.appProperties);
      session.finished = node;
    }
    return session.finished;
  }

  const sessionStatus = (session: Session): DriveRawResponse => (session.received > 0 ? reply(308, "", { range: `bytes=0-${session.received - 1}` }) : reply(308));

  const request = async (req: DriveRawRequest): Promise<DriveRawResponse> => {
    const params = req.params ?? {};
    if (params.uploadType === "resumable") {
      rawCalls.push({ kind: "init", request: req });
      requireAllDrives("resumable.init", params);
      const failed = rawFailures.init.shift();
      if (failed) return failure(failed);
      const body = JSON.parse(String(req.body ?? "{}")) as Params;
      let target: Session["target"];
      if (req.method === "POST" && req.url === "https://www.googleapis.com/upload/drive/v3/files") {
        liveFolder(body.parents?.[0]);
        if (!rights.canAdd) return failure({ status: 403, reason: "insufficientFilePermissions" });
        target = { kind: "create", parentId: body.parents[0], name: String(body.name), mimeType: body.mimeType, appProperties: body.appProperties ?? {} };
      } else if (req.method === "PATCH" && req.url.startsWith("https://www.googleapis.com/upload/drive/v3/files/")) {
        const fileId = req.url.slice("https://www.googleapis.com/upload/drive/v3/files/".length);
        liveNode(fileId);
        if (!rights.canAdd) return failure({ status: 403, reason: "insufficientFilePermissions" });
        target = { kind: "update", fileId, appProperties: body.appProperties ?? {} };
      } else {
        throw new Error(`fake Drive does not understand the resumable request ${req.method} ${req.url}`);
      }
      const id = `session-${sessions.size + 1}`;
      sessions.set(id, { id, fields: typeof params.fields === "string" ? params.fields : undefined, target, chunks: [], received: 0, finished: null });
      return reply(200, "", { location: `https://fake-upload.example/${id}` });
    }

    const session = sessions.get(req.url.replace("https://fake-upload.example/", ""));
    if (req.method !== "PUT" || !session) throw new Error(`fake Drive does not understand the request ${req.method} ${req.url}`);
    const range = header(req, "Content-Range") ?? "";
    // "bytes */0" is how an empty file is uploaded; any other "bytes */..." is a question about how much Drive has.
    if (range === "bytes */0") {
      rawCalls.push({ kind: "put", request: req });
      const failed = rawFailures.put.shift();
      if (failed) return failure(failed);
      return reply(200, project(finishSession(session), session.fields));
    }
    if (/^bytes \*\/(\d+|\*)$/.test(range)) {
      rawCalls.push({ kind: "status", request: req });
      const failed = rawFailures.status.shift();
      if (failed) return failure(failed);
      return session.finished ? reply(200, project(session.finished, session.fields)) : sessionStatus(session);
    }

    rawCalls.push({ kind: "put", request: req });
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(range);
    if (!match) return reply(400, { error: { code: 400, message: `bad Content-Range ${range}` } });
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = match[3] === "*" ? null : Number(match[3]);
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ""));
    if (data.length !== end - start + 1) return reply(400, { error: { code: 400, message: "the body does not match Content-Range" } });
    if (total === null && data.length % CHUNK_MULTIPLE !== 0) return reply(400, { error: { code: 400, message: "a chunk that is not the last must be a multiple of 256 KiB" } });
    if (session.finished) return reply(200, project(session.finished, session.fields));
    if (start !== session.received) return reply(400, { error: { code: 400, message: `chunk starts at ${start} but Drive has ${session.received} bytes` } });

    const failed = rawFailures.put.shift();
    const accepted = failed ? Math.min(failed.persistBytes ?? 0, data.length) : data.length;
    if (accepted > 0) {
      session.chunks.push(Buffer.from(data.subarray(0, accepted)));
      session.received += accepted;
    }
    if (total !== null && session.received === total) finishSession(session);
    if (failed) return failure(failed);
    if (session.finished) return reply(200, project(session.finished, session.fields));
    return sessionStatus(session);
  };

  // ---- test helpers --------------------------------------------------------

  return {
    rootId,
    /** The part of drive_v3.Drive the store uses. */
    drive: { files } as unknown as drive_v3.Drive,
    /** The raw HTTP transport the store uses for resumable uploads. */
    request,
    /** What the app's role is allowed to do. Mutate it: `fake.rights.canTrash = false` makes a Contributor. */
    rights,
    calls,
    rawCalls,
    /** The next calls of `method` (for example "files.create") fail with these errors, in order. A null entry lets that call through. */
    failNext(method: string, ...errors: (Error | null)[]): void {
      failures.set(method, [...(failures.get(method) ?? []), ...errors]);
    },
    /**
     * The next resumable HTTP requests of this kind answer with these failures (a null lets that request through).
     * `persistBytes` keeps part of the chunk, like a connection cut midway.
     */
    failNextRaw(kind: "init" | "put" | "status", ...errors: (RawFailure | null)[]): void {
      rawFailures[kind].push(...errors);
    },
    /** The next calls of `method` do their work and THEN fail, like a response lost on the way back. */
    failNextAfterEffect(method: "files.create" | "files.update" | "files.copy", ...errors: Error[]): void {
      afterFailures.set(method, [...(afterFailures.get(method) ?? []), ...errors]);
    },
    /** The next stored file keeps different bytes than were sent. */
    corruptNextStoredFile(): void {
      state.corruptNext = true;
    },
    /**
     * The next streamed download never gets its headers: it stays open until the AbortSignal the store passed fires, then
     * rejects with `rejectWith()` (by default an AbortError like a real fetch's).
     */
    holdNextDownloadHeaders(rejectWith: () => Error = () => new DOMException("This operation was aborted", "AbortError")): void {
      downloadPlans.push({ kind: "hold", rejectWith });
    },
    /** The next streamed download answers at once, then delivers its body in three parts, `delayMs` apart. */
    slowNextDownloadBody(delayMs: number): void {
      downloadPlans.push({ kind: "slow", delayMs });
    },
    /** From now on Drive leaves md5Checksum out of every file. */
    hideMd5(): void {
      state.hideMd5 = true;
    },
    callsTo(method: string): FakeCall[] {
      return calls.filter((c) => c.method === method);
    },
    /** Puts a file straight into the fake, bypassing the API (for seeding odd situations such as duplicates). */
    addFile(parentId: string, name: string, bytes: Buffer, appProperties: Record<string, string> = {}): string {
      return addNode(parentId, name, "application/octet-stream", bytes, appProperties).id;
    },
    addFolder(parentId: string, name: string): string {
      return addNode(parentId, name, FOLDER_MIME, null, {}).id;
    },
    /** Every live file, by path. */
    liveFiles(): { path: string; id: string; bytes: Buffer; mimeType: string; appProperties: Record<string, string> }[] {
      return [...nodes.values()]
        .filter((n) => !isFolder(n) && !effectivelyTrashed(n))
        .map((n) => ({ path: pathOf(n), id: n.id, bytes: Buffer.from(n.bytes ?? Buffer.alloc(0)), mimeType: n.mimeType, appProperties: { ...n.appProperties } }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
    },
    isTrashed(id: string): boolean {
      return effectivelyTrashed(liveNode(id));
    },
  };
}
