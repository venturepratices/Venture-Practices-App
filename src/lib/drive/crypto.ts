import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Transform } from "node:stream";

import { z } from "zod";

import type { CryptInfo, EncryptionInfo, VaultKeyFile } from "./types";

/**
 * Client-side encryption for the Drive vault, so a file in Google Drive is
 * unreadable without a master key that never lives in Drive.
 *
 * Envelope scheme: one random 32 byte DATA key encrypts every file; the MASTER
 * key (`BACKUP_ENCRYPTION_KEY`, 32 bytes as base64, kept in Vercel and in DJ's
 * password manager) encrypts the data key; the wrapped data key is stored in
 * `vault-key.json` and in every manifest. Rotating the master key re-wraps one
 * small file instead of re-encrypting the vault.
 *
 * Everything is AES-256-GCM from Node's `crypto`:
 * - a fresh random 96 bit nonce for every single encryption, never reused;
 * - a 16 byte authentication tag, kept in a `CryptInfo` beside the file (not
 *   appended to it), so the ciphertext is exactly as long as the plaintext;
 * - additional authenticated data (AAD) naming the file's run and name, so a
 *   file swapped for another valid file of the same vault fails to decrypt.
 *
 * No error here ever carries key bytes, a nonce, a tag or plaintext.
 */

/** The wrapped data key, written to the vault root. */
export const VAULT_KEY_FILE = "vault-key.json";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** AAD for wrapping the data key under the master key. Never used for a data file. */
const WRAP_AAD = "vault-data-key";

/** BACKUP_ENCRYPTION_KEY is set but is not a usable key. The message never includes the value or its length. */
export class CryptoConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoConfigError";
  }
}

/** The master key does not open this vault (it is a different key than the one that locked it). */
export class WrongKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrongKeyError";
  }
}

/** A file failed its authentication check: it was changed, damaged, swapped for another file, or the key is wrong. */
export class TamperedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TamperedError";
  }
}

/** vault-key.json exists but is not a valid vault key file. `message` names every wrong field. */
export class VaultKeyFileError extends Error {
  readonly issues: { path: string; message: string }[];

  constructor(message: string, issues: { path: string; message: string }[] = []) {
    super(message);
    this.name = "VaultKeyFileError";
    this.issues = issues;
  }
}

const BAD_MASTER_KEY_MESSAGE =
  "BACKUP_ENCRYPTION_KEY is not a valid key. It must be exactly 32 random bytes written as standard base64. " +
  `Make one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`;

const TAMPERED_MESSAGE =
  "A backup file failed its authentication check: it was changed, damaged or swapped for another file, or it was locked with a different key.";

const WRONG_KEY_MESSAGE =
  "BACKUP_ENCRYPTION_KEY does not open this vault. Use the same key that locked it (the one saved in the password manager when encryption was first turned on).";
/** Same class (WrongKeyError, so every caller still fails closed), its own words: the key id matched but the unwrap failed. */
const DAMAGED_VAULT_KEY_MESSAGE =
  "BACKUP_ENCRYPTION_KEY looks like the key is the right one (its id matches), but the wrapped key in vault-key.json is damaged, so the vault cannot be opened with it. " +
  "Rebuild vault-key.json from the encryption block of any manifest.json in the vault, then run the backup again.";

/**
 * Reads BACKUP_ENCRYPTION_KEY. Gives `null` when it is not set (undefined, empty
 * or only whitespace), so the caller can tell "not configured" from "broken".
 * Anything else must be standard base64 of EXACTLY 32 bytes or this throws a
 * CryptoConfigError whose fixed message names the variable and says how to make
 * a key, and never includes the supplied value or its length.
 */
export function parseMasterKey(raw: string | undefined): Buffer | null {
  if (raw === undefined) return null;
  const text = raw.trim();
  if (text === "") return null;
  const key = Buffer.from(text, "base64");
  // Buffer's decoder is lenient (it skips stray characters and accepts the url-safe
  // alphabet), so require that the key writes back to exactly the text supplied.
  if (key.length !== KEY_BYTES || key.toString("base64") !== text) throw new CryptoConfigError(BAD_MASTER_KEY_MESSAGE);
  return key;
}

/** A short public fingerprint of a master key: the first 8 hex characters of its sha256. */
export function keyIdOf(masterKey: Buffer): string {
  return createHash("sha256").update(masterKey).digest("hex").slice(0, 8);
}

/** The AAD of one table part file of a run (`partFileName`, inside that run's `tables/` folder). */
export function aadPart(runId: string, file: string): string {
  return `part:${runId}/tables/${file}`;
}

/** The AAD of a run's blobs-index.json.gz. */
export function aadBlobIndex(runId: string): string {
  return `blobs-index:${runId}`;
}

/** The AAD of a run's blobs-progress.json (the files earlier ticks of an unfinished run already settled). */
export function aadBlobProgress(runId: string): string {
  return `blobs-progress:${runId}`;
}

/** The AAD of a locked pool file's sealed plaintext sha256 (its `sha256Box` property), bound to that file's name. */
export function aadPoolSha(store: "main" | "assets", driveFileName: string): string {
  return `pool-sha:${store}/${driveFileName}`;
}

/** The AAD of one file in the shared blob pool (`blobs/<store>/<driveFileName>`). */
export function aadPoolFile(store: "main" | "assets", driveFileName: string): string {
  return `pool:${store}/${driveFileName}`;
}

/** Throws a plain Error when a key is not 32 bytes. The message never shows the key. */
function requireKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error(`An encryption key must be exactly ${KEY_BYTES} bytes`);
}

/** The raw nonce and tag of a CryptInfo, or TamperedError when they are not the right size (a damaged manifest). */
function decodeCrypt(crypt: CryptInfo): { nonce: Buffer; tag: Buffer } {
  const nonce = Buffer.from(crypt.nonce, "base64");
  const tag = Buffer.from(crypt.tag, "base64");
  // GCM accepts shorter tags, which weakens the check: only the full 16 bytes are allowed.
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new TamperedError(TAMPERED_MESSAGE);
  return { nonce, tag };
}

/** Encrypts `plain` under `dataKey` with a fresh random nonce. `aad` binds the result to its place in the vault. */
export function encryptBuffer(dataKey: Buffer, plain: Buffer, aad: string): { data: Buffer; crypt: CryptInfo } {
  requireKey(dataKey);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, dataKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { data, crypt: { nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64") } };
}

/** Inverse of encryptBuffer. Throws TamperedError when the bytes, tag, key or AAD are not exactly what encrypted it. */
export function decryptBuffer(dataKey: Buffer, data: Buffer, crypt: CryptInfo, aad: string): Buffer {
  requireKey(dataKey);
  const { nonce, tag } = decodeCrypt(crypt);
  const decipher = createDecipheriv(ALGORITHM, dataKey, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new TamperedError(TAMPERED_MESSAGE);
  }
}

/** Makes a new random data key and wraps it under the master key. Store `encryption`; keep `dataKey` in memory only. */
export function createVaultKey(masterKey: Buffer): { dataKey: Buffer; encryption: EncryptionInfo } {
  requireKey(masterKey);
  const dataKey = randomBytes(KEY_BYTES);
  const wrapped = encryptBuffer(masterKey, dataKey, WRAP_AAD);
  return {
    dataKey,
    encryption: {
      alg: ALGORITHM,
      keyId: keyIdOf(masterKey),
      wrappedDataKey: wrapped.data.toString("base64"),
      wrapNonce: wrapped.crypt.nonce,
      wrapTag: wrapped.crypt.tag,
    },
  };
}

/**
 * Unwraps the data key. Throws WrongKeyError (never TamperedError) when the
 * master key is not the one that locked this vault: either its key id differs,
 * or the wrapped key will not unwrap under it.
 */
export function openVaultKey(masterKey: Buffer, encryption: EncryptionInfo): Buffer {
  requireKey(masterKey);
  if (encryption.keyId !== keyIdOf(masterKey)) throw new WrongKeyError(WRONG_KEY_MESSAGE);
  try {
    const dataKey = decryptBuffer(
      masterKey,
      Buffer.from(encryption.wrappedDataKey, "base64"),
      { nonce: encryption.wrapNonce, tag: encryption.wrapTag },
      WRAP_AAD
    );
    if (dataKey.length !== KEY_BYTES) throw new Error("unwrapped key has the wrong size");
    return dataKey;
  } catch {
    // The key id matched, so the key is very likely right and the wrapped key on file is what is broken.
    throw new WrongKeyError(DAMAGED_VAULT_KEY_MESSAGE);
  }
}

/**
 * Encrypts a stream in constant memory. The output is exactly as long as the
 * input (no nonce or tag inside it). `crypt()` gives the nonce and tag to store
 * beside the file, and throws until the stream has finished, because the tag
 * does not exist before then.
 */
export function createEncryptStream(dataKey: Buffer, aad: string): { stream: Transform; crypt(): CryptInfo } {
  requireKey(dataKey);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, dataKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  let tag: Buffer | null = null;

  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      callback(null, cipher.update(chunk));
    },
    flush(callback) {
      try {
        cipher.final();
        tag = cipher.getAuthTag();
        callback();
      } catch {
        callback(new Error("Encryption failed while finishing the stream"));
      }
    },
  });

  return {
    stream,
    crypt() {
      if (!tag) throw new Error("crypt() is only available after the encrypt stream has finished: the authentication tag does not exist yet");
      return { nonce: nonce.toString("base64"), tag: tag.toString("base64") };
    },
  };
}

/**
 * Decrypts a stream in constant memory. The authentication tag is set up
 * front and checked when the input ends: a mismatch errors the stream with
 * TamperedError and it never ends normally. A nonce or tag that is not 12 and
 * 16 bytes (a damaged manifest) throws TamperedError straight away, before any
 * stream exists.
 *
 * WARNING: GCM can only verify after the LAST byte, so plaintext chunks emitted
 * before the stream ends are UNVERIFIED. If the stream errors, the caller must
 * discard everything it already received from it (delete the temp file, abort
 * the upload, never parse the partial output). Treat the output as trustworthy
 * only once the stream has ended without an error.
 */
export function createDecryptStream(dataKey: Buffer, crypt: CryptInfo, aad: string): Transform {
  requireKey(dataKey);
  const { nonce, tag } = decodeCrypt(crypt);
  const decipher = createDecipheriv(ALGORITHM, dataKey, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      callback(null, decipher.update(chunk));
    },
    flush(callback) {
      try {
        decipher.final();
        callback();
      } catch {
        callback(new TamperedError(TAMPERED_MESSAGE));
      }
    },
  });
}

const base64Field = z.string().min(1);

/** A part's or the blob index's nonce and tag, as written in manifest.json. */
export const cryptInfoSchema = z.object({ nonce: base64Field, tag: base64Field });

/** How the data key is wrapped, as written in vault-key.json and in every manifest. */
export const encryptionInfoSchema = z.object({
  alg: z.literal(ALGORITHM),
  keyId: z.string().min(1),
  wrappedDataKey: base64Field,
  wrapNonce: base64Field,
  wrapTag: base64Field,
});

const vaultKeyFileSchema = z.object({
  formatVersion: z.literal(1),
  encryption: encryptionInfoSchema,
});

/**
 * Reads vault-key.json. Throws VaultKeyFileError, listing every field that is
 * wrong (as `encryption.keyId`), when it is not a valid vault key file. The
 * text of a bad file is never copied into the message.
 */
export function parseVaultKeyFile(text: string): VaultKeyFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new VaultKeyFileError("vault-key.json is not valid JSON");
  }

  const result = vaultKeyFileSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.map(String).join(".") || "(whole file)",
      message: issue.message,
    }));
    const noun = issues.length === 1 ? "problem" : "problems";
    throw new VaultKeyFileError(
      `vault-key.json is not a valid vault key file (${issues.length} ${noun}): ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues
    );
  }

  const file: VaultKeyFile = result.data;
  return file;
}
