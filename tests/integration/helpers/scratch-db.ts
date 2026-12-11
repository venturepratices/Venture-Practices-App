import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

import { PrismaClient } from "../../../src/generated/prisma/client";

/**
 * Throwaway databases for the round-trip test.
 *
 * Every "database" is a uniquely named SCHEMA inside the server that
 * INTEGRATION_DATABASE_URL points at. That is the one thing a real Postgres
 * (the CI service container) and Prisma's local server (`prisma dev`, which
 * serves a single database) both support. The schema is migrated with the REAL
 * `prisma migrate deploy` (never `db push`), so the Sales history lock trigger,
 * the seeded status and priority rows and every other database object of the
 * production schema are present, and the restore has to cope with them.
 *
 * Safety: the admin URL must be a local server (localhost, 127.0.0.1 or ::1). This
 * helper only ever creates and drops schemas it named itself, but it will not
 * even try on a remote host. It never reads `.env` or any credential: the URL
 * comes from the caller.
 */

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MIGRATE_TIMEOUT_MS = 5 * 60 * 1000;

export type ScratchDatabase = {
  /** The admin URL plus `?schema=<name>`: what `prisma migrate deploy` and `createScratchClient` use. */
  url: string;
  schema: string;
  /** Drops the schema and everything in it. Disconnect every client first. */
  drop(): Promise<void>;
};

function assertLocal(url: URL): void {
  const host = url.hostname.toLowerCase();
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && host !== "::1") {
    throw new Error(
      "INTEGRATION_DATABASE_URL must point at a throwaway LOCAL Postgres (localhost, 127.0.0.1 or ::1). The round-trip test creates and drops schemas there, so it refuses any other host."
    );
  }
}

/** Runs a few statements on a short-lived connection to the admin URL. */
async function withAdmin<T>(adminUrl: URL, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const connection = new URL(adminUrl.toString());
  connection.searchParams.delete("schema");
  const client = new pg.Client({ connectionString: connection.toString() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** A unique, freshly migrated schema in the server at `adminUrl`. */
export async function createScratchDatabase(adminUrl: string): Promise<ScratchDatabase> {
  const admin = new URL(adminUrl);
  assertLocal(admin);

  const schema = `vault_rt_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  await withAdmin(admin, (client) => client.query(`CREATE SCHEMA "${schema}"`));

  const scratchUrl = new URL(admin.toString());
  scratchUrl.searchParams.set("schema", schema);
  const url = scratchUrl.toString();

  const drop = () => withAdmin(admin, (client) => client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)).then(() => undefined);

  try {
    // The prisma CLI is started with node itself (no shell, so no quoting or .cmd trouble on any OS).
    const prismaCli = require.resolve("prisma/build/index.js");
    await execFileAsync(process.execPath, [prismaCli, "migrate", "deploy"], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: url },
      timeout: MIGRATE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    await drop().catch(() => undefined);
    const output = [(error as { stdout?: string }).stdout, (error as { stderr?: string }).stderr].filter(Boolean).join("\n");
    throw new Error(`prisma migrate deploy failed for the scratch schema ${schema}:\n${output.split(url).join("[url]").slice(-3000)}`);
  }

  return { url, schema, drop };
}

/** A Prisma client for a scratch database made by createScratchDatabase. */
export function createScratchClient(url: string): PrismaClient {
  const parsed = new URL(url);
  const schema = parsed.searchParams.get("schema") ?? undefined;
  parsed.searchParams.delete("schema");
  const adapter = new PrismaPg({ connectionString: parsed.toString(), max: 5 }, { schema });
  return new PrismaClient({ adapter });
}
