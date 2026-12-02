import type { ApiResult } from "@/lib/sales/api-client";
import type { HotListView } from "@/lib/sales/hot-100/view";

// The browser's way to the Hot 100 routes. Same ApiResult shape as
// src/lib/sales/api-client.ts: a call never throws, it answers ok or an error.

export type HotListEntry = { id: string; rank: number };

const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";
const UNKNOWN_ERROR = "Something went wrong. Try again.";

function readString(body: unknown, key: string): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

async function call<T>(method: string, url: string, body?: unknown): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    return { ok: false, status: 0, error: NETWORK_ERROR };
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return { ok: false, status: response.status, error: UNKNOWN_ERROR };
  }
  if (response.ok) return { ok: true, data: json as T };
  const error = readString(json, "error") ?? UNKNOWN_ERROR;
  const code = readString(json, "code");
  return code ? { ok: false, status: response.status, error, code } : { ok: false, status: response.status, error };
}

const BASE = "/api/sales/hot-100";

export const fetchHotList = () => call<HotListView>("GET", BASE);

export const addHot = (body: { leadId?: string; dealId?: string; note?: string }) =>
  call<{ entry: HotListEntry }>("POST", BASE, body);

export const patchHot = (id: string, body: { rank?: number; note?: string; pinnedForWeek?: boolean }) =>
  call<{ entry: HotListEntry }>("PATCH", `${BASE}/${encodeURIComponent(id)}`, body);

export const dropHot = (id: string) => call<{ ok: true }>("DELETE", `${BASE}/${encodeURIComponent(id)}`);

export const reorderHot = (order: string[]) => call<{ ok: true }>("POST", `${BASE}/reorder`, { order });

export const doItHot = (entryId: string) => call<{ streak?: number }>("POST", `${BASE}/do-it`, { id: entryId });
