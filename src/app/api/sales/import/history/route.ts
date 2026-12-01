import { NextResponse } from "next/server";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { assertSameOrigin, fail, failResponse } from "@/lib/sales/http";
import { createPipedriveClient, PipedriveError } from "@/lib/sales/pipedrive/client";
import {
  countPipedriveHistory,
  parseResume,
  pullPipedriveHistory,
  type HistoryAnswer,
} from "@/lib/sales/pipedrive/history";
import { hideToken, TOKEN_NOT_SET } from "@/lib/sales/pipedrive/import-check";

// One chunk of the emails-and-calls pull. The pull stops between pages when the time is nearly
// up and answers with where to carry on; the screen calls again until `resume` is null.
export const maxDuration = 60;

/** The chunk's own time limit, inside maxDuration with room to answer. */
const CHUNK_MS = 45_000;

/**
 * Admin: "Pull Pipedrive emails and calls".
 * Body `{ mode: "count" }` reads one page per list and writes nothing.
 * Body `{ mode: "pull", resume? }` stores a chunk of history (safe to repeat).
 * Reads Pipedrive only; sends no notification.
 */
export async function POST(request: Request) {
  try {
    await requireAdmin();
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);

    const body: unknown = await request.json().catch(() => null);
    const mode = body !== null && typeof body === "object" ? (body as Record<string, unknown>).mode : undefined;
    if (mode !== "count" && mode !== "pull") return failResponse(fail(400, "Invalid input."));

    const token = process.env.PIPEDRIVE_API_TOKEN?.trim();
    if (!token) return failResponse(fail(400, TOKEN_NOT_SET));

    const startedAt = Date.now();
    const client = createPipedriveClient({ token, deadline: new Date(startedAt + CHUNK_MS + 5_000) });

    try {
      if (mode === "count") {
        const found = await countPipedriveHistory(client);
        return NextResponse.json({ mode, found } satisfies HistoryAnswer);
      }

      const rawResume = (body as Record<string, unknown>).resume;
      const resume = rawResume === undefined || rawResume === null ? null : parseResume(rawResume);
      if (rawResume !== undefined && rawResume !== null && resume === null) return failResponse(fail(400, "Invalid input."));

      const result = await pullPipedriveHistory({ client, resume, hasTime: () => Date.now() - startedAt < CHUNK_MS });
      return NextResponse.json({ mode, ...result } satisfies HistoryAnswer);
    } catch (error) {
      // The client's messages never carry the token or a URL; hideToken is a second guard.
      if (error instanceof PipedriveError) return failResponse(fail(503, hideToken(error.message)));
      throw error;
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}
