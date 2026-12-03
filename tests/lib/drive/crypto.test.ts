import { createHash, randomBytes } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { describe, expect, it } from "vitest";

import {
  CryptoConfigError,
  TamperedError,
  VAULT_KEY_FILE,
  VaultKeyFileError,
  WrongKeyError,
  aadBlobIndex,
  aadPart,
  aadPoolFile,
  createDecryptStream,
  createEncryptStream,
  createVaultKey,
  decryptBuffer,
  encryptBuffer,
  keyIdOf,
  openVaultKey,
  parseMasterKey,
  parseVaultKeyFile,
} from "@/lib/drive/crypto";
import type { CryptInfo } from "@/lib/drive/types";

// Every key in this file is made fresh with randomBytes. No real key is read from anywhere.

const AAD_A = aadPart("2026-12-03", "a.json.gz");
const AAD_B = aadPart("2026-12-03", "b.json.gz");

const STANDARD_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

function flipByte(b: Buffer, index = 0): Buffer {
  const copy = Buffer.from(b);
  copy[index] ^= 0x01;
  return copy;
}

/** The same CryptInfo with one bit of the tag flipped. */
function withFlippedTagBit(crypt: CryptInfo): CryptInfo {
  return { nonce: crypt.nonce, tag: flipByte(Buffer.from(crypt.tag, "base64"), 3).toString("base64") };
}

function* chunksOf(b: Buffer, size: number): Generator<Buffer> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

/** Runs `input` through `transform` in 64 KB chunks and returns what came out. */
async function runThrough(transform: NodeJS.ReadWriteStream, input: Buffer, chunkSize = 64 * 1024): Promise<Buffer> {
  const out: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      out.push(Buffer.from(chunk));
      callback();
    },
  });
  await pipeline(Readable.from(chunksOf(input, chunkSize)), transform, sink);
  return Buffer.concat(out);
}

describe("parseMasterKey", () => {
  it("gives null when there is no key, so the caller can tell 'not configured' from 'broken'", () => {
    expect(parseMasterKey(undefined)).toBeNull();
    expect(parseMasterKey("")).toBeNull();
    expect(parseMasterKey("   \n\t ")).toBeNull();
  });

  it("reads a 32 byte key written as standard base64", () => {
    const key = randomBytes(32);
    const parsed = parseMasterKey(key.toString("base64"));
    expect(parsed).not.toBeNull();
    expect(parsed!.equals(key)).toBe(true);
  });

  it("ignores whitespace around the key (a pasted trailing newline)", () => {
    const key = randomBytes(32);
    expect(parseMasterKey(`  ${key.toString("base64")}\r\n`)!.equals(key)).toBe(true);
  });

  it("refuses a 31 byte key with an error that names BACKUP_ENCRYPTION_KEY and never the key text", () => {
    const text = randomBytes(31).toString("base64");
    const failure = catchError(() => parseMasterKey(text));
    expect(failure).toBeInstanceOf(CryptoConfigError);
    expect((failure as Error).name).toBe("CryptoConfigError");
    expect((failure as Error).message).toContain("BACKUP_ENCRYPTION_KEY");
    expect((failure as Error).message).not.toContain(text);
  });

  it("refuses every kind of wrong key: too short, too long, not base64, url-safe, broken padding, spaces inside, quoted", () => {
    const good = randomBytes(32).toString("base64");
    const wrong = [
      randomBytes(16).toString("base64"),
      randomBytes(31).toString("base64"),
      randomBytes(33).toString("base64"),
      randomBytes(64).toString("base64"),
      "not base64 at all !!!",
      randomBytes(32).toString("hex"),
      good.replace("+", "-").replace("/", "_") + "-_",
      good.slice(0, -1),
      `${good.slice(0, 10)} ${good.slice(10)}`,
      `"${good}"`,
      "=",
    ];
    // A real url-safe spelling of a 32 byte key that contains "-" or "_".
    for (let tries = 0; tries < 200; tries++) {
      const urlSafe = randomBytes(32).toString("base64url");
      if (/[-_]/.test(urlSafe)) {
        wrong.push(urlSafe);
        break;
      }
    }
    for (const input of wrong) {
      expect(() => parseMasterKey(input), input).toThrow(CryptoConfigError);
    }
  });

  it("uses one fixed message, so the error cannot reveal the value or how long it was", () => {
    const messages = [randomBytes(31).toString("base64"), randomBytes(5).toString("base64"), "x".repeat(300)].map(
      (input) => (catchError(() => parseMasterKey(input)) as Error).message
    );
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).toContain("BACKUP_ENCRYPTION_KEY");
  });

  it("tells the reader how to make a key", () => {
    const message = (catchError(() => parseMasterKey("short")) as Error).message;
    expect(message).toContain(`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`);
  });
});

describe("keyIdOf", () => {
  it("is the first 8 hex characters of the sha256 of the key", () => {
    const key = randomBytes(32);
    expect(keyIdOf(key)).toBe(createHash("sha256").update(key).digest("hex").slice(0, 8));
    expect(keyIdOf(key)).toMatch(/^[0-9a-f]{8}$/);
  });

  it("is stable for one key and different for different keys", () => {
    const a = randomBytes(32);
    const b = randomBytes(32);
    expect(keyIdOf(a)).toBe(keyIdOf(Buffer.from(a)));
    expect(keyIdOf(a)).not.toBe(keyIdOf(b));
  });
});

describe("aad helpers", () => {
  it("pin the exact strings that bind a file to its place", () => {
    expect(aadPart("2026-12-03", "tasks.part-0001.json.gz")).toBe("part:2026-12-03/tables/tasks.part-0001.json.gz");
    expect(aadBlobIndex("2026-12-03")).toBe("blobs-index:2026-12-03");
    expect(aadPoolFile("main", "logo.png__01234567")).toBe("pool:main/logo.png__01234567");
    expect(aadPoolFile("assets", "a__b.png__abcdef12")).toBe("pool:assets/a__b.png__abcdef12");
  });
});

describe("encryptBuffer and decryptBuffer", () => {
  it("never reuses a nonce: the same plaintext twice gives different nonces and different ciphertexts", () => {
    const key = randomBytes(32);
    const plain = Buffer.from("the same plaintext both times");
    const one = encryptBuffer(key, plain, AAD_A);
    const two = encryptBuffer(key, plain, AAD_A);
    expect(one.crypt.nonce).not.toBe(two.crypt.nonce);
    expect(one.data.equals(two.data)).toBe(false);
    expect(one.crypt.tag).not.toBe(two.crypt.tag);
  });

  it("makes a fresh nonce for each of a thousand encryptions", () => {
    const key = randomBytes(32);
    const nonces = new Set<string>();
    for (let i = 0; i < 1000; i++) nonces.add(encryptBuffer(key, Buffer.from("x"), AAD_A).crypt.nonce);
    expect(nonces.size).toBe(1000);
  });

  it("writes the nonce and tag as standard base64 of 12 and 16 bytes, and keeps the length (no padding)", () => {
    const key = randomBytes(32);
    const plain = randomBytes(1234);
    const { data, crypt } = encryptBuffer(key, plain, AAD_A);
    expect(crypt.nonce).toMatch(STANDARD_BASE64);
    expect(crypt.tag).toMatch(STANDARD_BASE64);
    expect(Buffer.from(crypt.nonce, "base64")).toHaveLength(12);
    expect(Buffer.from(crypt.tag, "base64")).toHaveLength(16);
    expect(data).toHaveLength(plain.length);
    expect(data.equals(plain)).toBe(false);
  });

  it.each([
    ["an empty buffer", Buffer.alloc(0)],
    ["a single byte", Buffer.from([0x2a])],
    ["5 MB", randomBytes(5 * 1024 * 1024)],
  ])("round-trips %s", (_label, plain) => {
    const key = randomBytes(32);
    const { data, crypt } = encryptBuffer(key, plain, AAD_A);
    expect(decryptBuffer(key, data, crypt, AAD_A).equals(plain)).toBe(true);
  });

  it("does not change the input buffer", () => {
    const key = randomBytes(32);
    const plain = Buffer.from("leave me alone");
    const copy = Buffer.from(plain);
    encryptBuffer(key, plain, AAD_A);
    expect(plain.equals(copy)).toBe(true);
  });

  it("throws TamperedError when one ciphertext byte is flipped", () => {
    const key = randomBytes(32);
    const { data, crypt } = encryptBuffer(key, randomBytes(500), AAD_A);
    for (const index of [0, 250, data.length - 1]) {
      expect(() => decryptBuffer(key, flipByte(data, index), crypt, AAD_A), `byte ${index}`).toThrow(TamperedError);
    }
  });

  it("throws TamperedError when one tag bit is flipped (even for an empty file, where only the tag can be tampered)", () => {
    const key = randomBytes(32);
    for (const plain of [Buffer.alloc(0), randomBytes(500)]) {
      const { data, crypt } = encryptBuffer(key, plain, AAD_A);
      expect(() => decryptBuffer(key, data, withFlippedTagBit(crypt), AAD_A)).toThrow(TamperedError);
    }
  });

  it("throws TamperedError when the file is decrypted under another file's AAD (a swapped file)", () => {
    const key = randomBytes(32);
    const { data, crypt } = encryptBuffer(key, Buffer.from("belongs to a.json.gz"), AAD_A);
    expect(() => decryptBuffer(key, data, crypt, AAD_B)).toThrow(TamperedError);
    expect(() => decryptBuffer(key, data, crypt, aadPart("2026-12-04", "a.json.gz"))).toThrow(TamperedError);
    expect(() => decryptBuffer(key, data, crypt, aadBlobIndex("2026-12-03"))).toThrow(TamperedError);
    expect(() => decryptBuffer(key, data, crypt, aadPoolFile("main", "a.json.gz"))).toThrow(TamperedError);
  });

  it("throws TamperedError for the wrong key, a swapped nonce, a truncated tag and a short or extended ciphertext", () => {
    const key = randomBytes(32);
    const { data, crypt } = encryptBuffer(key, randomBytes(100), AAD_A);
    const other = encryptBuffer(key, randomBytes(100), AAD_A);

    expect(() => decryptBuffer(randomBytes(32), data, crypt, AAD_A)).toThrow(TamperedError);
    expect(() => decryptBuffer(key, data, { nonce: other.crypt.nonce, tag: crypt.tag }, AAD_A)).toThrow(TamperedError);
    expect(() => decryptBuffer(key, data, { nonce: crypt.nonce, tag: Buffer.from(crypt.tag, "base64").subarray(0, 8).toString("base64") }, AAD_A)).toThrow(
      TamperedError
    );
    expect(() => decryptBuffer(key, data, { nonce: Buffer.alloc(8).toString("base64"), tag: crypt.tag }, AAD_A)).toThrow(TamperedError);
    expect(() => decryptBuffer(key, data.subarray(0, data.length - 1), crypt, AAD_A)).toThrow(TamperedError);
    expect(() => decryptBuffer(key, Buffer.concat([data, Buffer.from([0])]), crypt, AAD_A)).toThrow(TamperedError);
  });

  it("makes a TamperedError that says nothing about keys, nonces or plaintext", () => {
    const key = randomBytes(32);
    const plain = Buffer.from("SECRET-PLAINTEXT-MARKER-0123456789");
    const { data, crypt } = encryptBuffer(key, plain, AAD_A);
    const failure = catchError(() => decryptBuffer(key, flipByte(data), crypt, AAD_A)) as Error;

    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).toBe("TamperedError");
    for (const secret of [key.toString("base64"), key.toString("hex"), crypt.nonce, crypt.tag, plain.toString(), plain.toString("hex")]) {
      expect(failure.message).not.toContain(secret);
    }
  });

  it("refuses a data key that is not 32 bytes, without printing it", () => {
    const short = randomBytes(16);
    const failure = catchError(() => encryptBuffer(short, Buffer.from("x"), AAD_A)) as Error;
    expect(failure.message).not.toContain(short.toString("hex"));
    expect(failure.message).not.toContain(short.toString("base64"));
    expect(() => decryptBuffer(short, Buffer.alloc(1), { nonce: "", tag: "" }, AAD_A)).toThrow();
  });
});

describe("createVaultKey and openVaultKey", () => {
  it("makes a random 32 byte data key and wraps it under the master key", () => {
    const master = randomBytes(32);
    const { dataKey, encryption } = createVaultKey(master);

    expect(dataKey).toHaveLength(32);
    expect(encryption.alg).toBe("aes-256-gcm");
    expect(encryption.keyId).toBe(keyIdOf(master));
    for (const field of [encryption.wrappedDataKey, encryption.wrapNonce, encryption.wrapTag]) {
      expect(field).toMatch(STANDARD_BASE64);
    }
    expect(Buffer.from(encryption.wrapNonce, "base64")).toHaveLength(12);
    expect(Buffer.from(encryption.wrapTag, "base64")).toHaveLength(16);
    expect(Buffer.from(encryption.wrappedDataKey, "base64")).toHaveLength(32);
  });

  it("never stores the data key or the master key in the clear", () => {
    const master = randomBytes(32);
    const { dataKey, encryption } = createVaultKey(master);
    const stored = JSON.stringify(encryption);
    for (const secret of [dataKey, master]) {
      expect(stored).not.toContain(secret.toString("base64"));
      expect(stored).not.toContain(secret.toString("hex"));
    }
    expect(Buffer.from(encryption.wrappedDataKey, "base64").equals(dataKey)).toBe(false);
  });

  it("gives a new data key every time", () => {
    const master = randomBytes(32);
    expect(createVaultKey(master).dataKey.equals(createVaultKey(master).dataKey)).toBe(false);
  });

  it("wraps with the AAD 'vault-data-key' and no other", () => {
    const master = randomBytes(32);
    const { dataKey, encryption } = createVaultKey(master);
    const wrapped = Buffer.from(encryption.wrappedDataKey, "base64");
    const crypt = { nonce: encryption.wrapNonce, tag: encryption.wrapTag };

    expect(decryptBuffer(master, wrapped, crypt, "vault-data-key").equals(dataKey)).toBe(true);
    expect(() => decryptBuffer(master, wrapped, crypt, "vault-key")).toThrow(TamperedError);
  });

  it("opens back to the same data key with the right master key", () => {
    const master = randomBytes(32);
    const { dataKey, encryption } = createVaultKey(master);
    expect(openVaultKey(master, encryption).equals(dataKey)).toBe(true);
    expect(openVaultKey(Buffer.from(master), JSON.parse(JSON.stringify(encryption))).equals(dataKey)).toBe(true);
  });

  it("throws WrongKeyError, not TamperedError, for another master key", () => {
    const { encryption } = createVaultKey(randomBytes(32));
    const failure = catchError(() => openVaultKey(randomBytes(32), encryption));
    expect(failure).toBeInstanceOf(WrongKeyError);
    expect(failure).not.toBeInstanceOf(TamperedError);
    expect((failure as Error).name).toBe("WrongKeyError");
    expect((failure as Error).message).toContain("BACKUP_ENCRYPTION_KEY");
  });

  it("checks the key id first: a right key with a different key id on file is still a WrongKeyError", () => {
    const master = randomBytes(32);
    const { encryption } = createVaultKey(master);
    // The unwrap itself would succeed here, so only the key id check can throw.
    expect(() => openVaultKey(master, { ...encryption, keyId: "00000000" })).toThrow(WrongKeyError);
  });

  it("throws WrongKeyError (not TamperedError) when the key id matches but the wrapped key is damaged", () => {
    const master = randomBytes(32);
    const { encryption } = createVaultKey(master);
    const damaged = [
      { ...encryption, wrappedDataKey: flipByte(Buffer.from(encryption.wrappedDataKey, "base64")).toString("base64") },
      { ...encryption, wrapTag: flipByte(Buffer.from(encryption.wrapTag, "base64")).toString("base64") },
      { ...encryption, wrapNonce: flipByte(Buffer.from(encryption.wrapNonce, "base64")).toString("base64") },
      { ...encryption, wrappedDataKey: "" },
      { ...encryption, wrapTag: "not base64 !" },
    ];
    for (const bad of damaged) {
      const failure = catchError(() => openVaultKey(master, bad));
      expect(failure).toBeInstanceOf(WrongKeyError);
      expect(failure).not.toBeInstanceOf(TamperedError);
    }
  });

  it("says the key is right but vault-key.json is damaged when the key id matches and the unwrap fails", () => {
    const master = randomBytes(32);
    const { encryption } = createVaultKey(master);
    const bad = { ...encryption, wrapTag: flipByte(Buffer.from(encryption.wrapTag, "base64")).toString("base64") };
    const message = (catchError(() => openVaultKey(master, bad)) as Error).message;
    expect(message).toMatch(/key is the right one/i);
    expect(message).toMatch(/vault-key\.json is damaged/);
    expect(message).toMatch(/encryption block of any manifest\.json/);
    // A different key still gets the "does not open this vault" message.
    expect((catchError(() => openVaultKey(randomBytes(32), encryption)) as Error).message).toMatch(/does not open this vault/);
  });

  it("says nothing about key bytes when it fails", () => {
    const master = randomBytes(32);
    const wrong = randomBytes(32);
    const { dataKey, encryption } = createVaultKey(master);
    const failure = catchError(() => openVaultKey(wrong, encryption)) as Error;
    for (const secret of [master, wrong, dataKey]) {
      expect(failure.message).not.toContain(secret.toString("base64"));
      expect(failure.message).not.toContain(secret.toString("hex"));
    }
    expect(failure.message).not.toContain(keyIdOf(wrong));
  });

  it("names the vault key file", () => {
    expect(VAULT_KEY_FILE).toBe("vault-key.json");
  });
});

describe("createEncryptStream and createDecryptStream", () => {
  it("encrypts then decrypts 10 MB sent in 64 KB chunks back to the input", async () => {
    const key = randomBytes(32);
    const plain = randomBytes(10 * 1024 * 1024);

    const encrypt = createEncryptStream(key, AAD_A);
    const cipherText = await runThrough(encrypt.stream, plain);
    expect(cipherText).toHaveLength(plain.length);
    expect(cipherText.equals(plain)).toBe(false);

    const back = await runThrough(createDecryptStream(key, encrypt.crypt(), AAD_A), cipherText);
    expect(back.equals(plain)).toBe(true);
  });

  it("makes a crypt() that decryptBuffer accepts for the same bytes", async () => {
    const key = randomBytes(32);
    const plain = randomBytes(300_000);
    const encrypt = createEncryptStream(key, AAD_A);
    const cipherText = await runThrough(encrypt.stream, plain);

    const crypt = encrypt.crypt();
    expect(Buffer.from(crypt.nonce, "base64")).toHaveLength(12);
    expect(Buffer.from(crypt.tag, "base64")).toHaveLength(16);
    expect(decryptBuffer(key, cipherText, crypt, AAD_A).equals(plain)).toBe(true);
  });

  it("makes ciphertext from encryptBuffer that the decrypt stream accepts", async () => {
    const key = randomBytes(32);
    const plain = randomBytes(200_000);
    const { data, crypt } = encryptBuffer(key, plain, AAD_B);
    const back = await runThrough(createDecryptStream(key, crypt, AAD_B), data, 7_000);
    expect(back.equals(plain)).toBe(true);
  });

  it("refuses to give crypt() before the stream has finished, because the tag does not exist yet", async () => {
    const key = randomBytes(32);
    const encrypt = createEncryptStream(key, AAD_A);
    expect(() => encrypt.crypt()).toThrow(Error);

    encrypt.stream.write(randomBytes(1000));
    expect(() => encrypt.crypt()).toThrow(Error);

    const finished = new Promise<void>((resolve) => encrypt.stream.on("finish", resolve));
    encrypt.stream.resume();
    encrypt.stream.end();
    await finished;
    expect(() => encrypt.crypt()).not.toThrow();
  });

  it("uses a fresh nonce for every stream", async () => {
    const key = randomBytes(32);
    const plain = Buffer.from("same input");
    const nonces = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const encrypt = createEncryptStream(key, AAD_A);
      await runThrough(encrypt.stream, plain);
      nonces.add(encrypt.crypt().nonce);
    }
    expect(nonces.size).toBe(50);
  });

  it("handles empty input and one-byte chunks", async () => {
    const key = randomBytes(32);

    const emptyEncrypt = createEncryptStream(key, AAD_A);
    const emptyCipher = await runThrough(emptyEncrypt.stream, Buffer.alloc(0));
    expect(emptyCipher).toHaveLength(0);
    expect(await runThrough(createDecryptStream(key, emptyEncrypt.crypt(), AAD_A), emptyCipher)).toHaveLength(0);

    const plain = randomBytes(300);
    const encrypt = createEncryptStream(key, AAD_A);
    const cipherText = await runThrough(encrypt.stream, plain, 1);
    expect((await runThrough(createDecryptStream(key, encrypt.crypt(), AAD_A), cipherText, 1)).equals(plain)).toBe(true);
  });

  describe("tampering", () => {
    async function encrypted(plain: Buffer): Promise<{ key: Buffer; cipherText: Buffer; crypt: CryptInfo }> {
      const key = randomBytes(32);
      const encrypt = createEncryptStream(key, AAD_A);
      const cipherText = await runThrough(encrypt.stream, plain);
      return { key, cipherText, crypt: encrypt.crypt() };
    }

    /** Streams `input` through a decrypt stream and reports how it ended. */
    async function decryptOutcome(key: Buffer, crypt: CryptInfo, aad: string, input: Buffer) {
      const decrypt = createDecryptStream(key, crypt, aad);
      const events: string[] = [];
      decrypt.on("end", () => events.push("end"));
      decrypt.on("finish", () => events.push("finish"));
      let sinkFinished = false;
      const sink = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      sink.on("finish", () => {
        sinkFinished = true;
      });
      const result = await pipeline(Readable.from(chunksOf(input, 64 * 1024)), decrypt, sink).then(
        () => ({ error: null as unknown }),
        (error: unknown) => ({ error })
      );
      return { ...result, events, sinkFinished };
    }

    it("errors with TamperedError and never reports success when a ciphertext byte was flipped", async () => {
      const { key, cipherText, crypt } = await encrypted(randomBytes(300_000));
      const outcome = await decryptOutcome(key, crypt, AAD_A, flipByte(cipherText, 150_000));
      expect(outcome.error).toBeInstanceOf(TamperedError);
      expect(outcome.events).toEqual([]);
      expect(outcome.sinkFinished).toBe(false);
    });

    it("errors with TamperedError when the tag was changed", async () => {
      const { key, cipherText, crypt } = await encrypted(randomBytes(100_000));
      const outcome = await decryptOutcome(key, withFlippedTagBit(crypt), AAD_A, cipherText);
      expect(outcome.error).toBeInstanceOf(TamperedError);
      expect(outcome.events).toEqual([]);
      expect(outcome.sinkFinished).toBe(false);
    });

    it("errors with TamperedError for another file's AAD (a swapped file)", async () => {
      const { key, cipherText, crypt } = await encrypted(randomBytes(100_000));
      const outcome = await decryptOutcome(key, crypt, AAD_B, cipherText);
      expect(outcome.error).toBeInstanceOf(TamperedError);
      expect(outcome.sinkFinished).toBe(false);
    });

    it("errors with TamperedError when the ciphertext lost or gained a byte", async () => {
      const { key, cipherText, crypt } = await encrypted(randomBytes(100_000));
      for (const changed of [cipherText.subarray(0, cipherText.length - 1), Buffer.concat([cipherText, Buffer.from([7])])]) {
        const outcome = await decryptOutcome(key, crypt, AAD_A, changed);
        expect(outcome.error).toBeInstanceOf(TamperedError);
        expect(outcome.sinkFinished).toBe(false);
      }
    });

    it("errors with TamperedError for the wrong key and for an empty file with a bad tag", async () => {
      const { cipherText, crypt } = await encrypted(randomBytes(1000));
      expect((await decryptOutcome(randomBytes(32), crypt, AAD_A, cipherText)).error).toBeInstanceOf(TamperedError);

      const empty = await encrypted(Buffer.alloc(0));
      const outcome = await decryptOutcome(empty.key, withFlippedTagBit(empty.crypt), AAD_A, empty.cipherText);
      expect(outcome.error).toBeInstanceOf(TamperedError);
    });

    it("refuses a nonce or tag of the wrong size up front", () => {
      const key = randomBytes(32);
      const { crypt } = encryptBuffer(key, Buffer.from("x"), AAD_A);
      expect(() => createDecryptStream(key, { nonce: crypt.nonce, tag: Buffer.alloc(4).toString("base64") }, AAD_A)).toThrow(TamperedError);
      expect(() => createDecryptStream(key, { nonce: Buffer.alloc(11).toString("base64"), tag: crypt.tag }, AAD_A)).toThrow(TamperedError);
    });

    it("leaks no key, nonce or plaintext in the stream's error", async () => {
      const plain = Buffer.from("STREAM-SECRET-MARKER".repeat(20));
      const { key, cipherText, crypt } = await encrypted(plain);
      const outcome = await decryptOutcome(key, crypt, AAD_A, flipByte(cipherText));
      const message = (outcome.error as Error).message;
      for (const secret of [key.toString("base64"), key.toString("hex"), crypt.nonce, crypt.tag, "STREAM-SECRET-MARKER"]) {
        expect(message).not.toContain(secret);
      }
    });
  });
});

describe("parseVaultKeyFile", () => {
  function fileFor(master: Buffer): { text: string; encryption: ReturnType<typeof createVaultKey>["encryption"] } {
    const { encryption } = createVaultKey(master);
    return { text: JSON.stringify({ formatVersion: 1, encryption }, null, 2), encryption };
  }

  it("reads a valid vault-key.json", () => {
    const { text, encryption } = fileFor(randomBytes(32));
    expect(parseVaultKeyFile(text)).toEqual({ formatVersion: 1, encryption });
  });

  it("gives a file that still opens with the master key after a round trip through text", () => {
    const master = randomBytes(32);
    const { dataKey, encryption } = createVaultKey(master);
    const parsed = parseVaultKeyFile(JSON.stringify({ formatVersion: 1, encryption }));
    expect(openVaultKey(master, parsed.encryption).equals(dataKey)).toBe(true);
  });

  it("throws VaultKeyFileError naming every wrong field and never copying the text", () => {
    const { encryption } = fileFor(randomBytes(32));
    const broken = {
      formatVersion: 2,
      encryption: { ...encryption, alg: "rot13", keyId: undefined, wrapTag: "SECRET-TAG-TEXT" },
    };
    delete (broken.encryption as Record<string, unknown>).wrappedDataKey;
    const failure = catchError(() => parseVaultKeyFile(JSON.stringify(broken))) as VaultKeyFileError;

    expect(failure).toBeInstanceOf(VaultKeyFileError);
    expect(failure.name).toBe("VaultKeyFileError");
    for (const path of ["formatVersion", "encryption.alg", "encryption.keyId", "encryption.wrappedDataKey"]) {
      expect(failure.message, path).toContain(path);
    }
    expect(failure.issues.map((i) => i.path).sort()).toEqual(["encryption.alg", "encryption.keyId", "encryption.wrappedDataKey", "formatVersion"]);
    expect(failure.message).not.toContain("rot13");
  });

  it("rejects text that is not JSON without echoing it", () => {
    const failure = catchError(() => parseVaultKeyFile('{"encryption": "SECRET-LOOKING-TEXT" oops')) as VaultKeyFileError;
    expect(failure).toBeInstanceOf(VaultKeyFileError);
    expect(failure.message).toMatch(/not valid JSON/i);
    expect(failure.message).not.toContain("SECRET-LOOKING-TEXT");
  });

  it("rejects empty text, JSON that is not an object, and a file that says encryption is none", () => {
    expect(() => parseVaultKeyFile("")).toThrow(VaultKeyFileError);
    expect(() => parseVaultKeyFile("[]")).toThrow(VaultKeyFileError);
    expect(() => parseVaultKeyFile("null")).toThrow(VaultKeyFileError);
    expect(() => parseVaultKeyFile(JSON.stringify({ formatVersion: 1, encryption: "none" }))).toThrow(VaultKeyFileError);
  });
});
