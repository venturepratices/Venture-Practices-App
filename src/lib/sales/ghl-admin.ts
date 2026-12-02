import { getGhlCreds, GhlApiError, hlGet } from "@/lib/ghl/client";

// The only place the admin backfill routes touch the HighLevel client, so a
// change to the client's shape is fixed here and nowhere else. These routes
// run BEFORE DJ flips GHL_SYNC_ENABLED (they are the "fill the queue so the
// switch-on is boring" step of the cutover), so they only need the token and
// the location — not the enabled flag.

export type GhlPipeline = {
  id: string;
  name: string;
  stages: { id: string; name: string }[];
};

function locationId(): string {
  const creds = getGhlCreds();
  if (!creds) throw new GhlApiError(401, "HighLevel sync is not configured", false);
  return creds.locationId;
}

/** GET /opportunities/pipelines: every pipeline and its stages. */
export async function fetchGhlPipelines(): Promise<GhlPipeline[]> {
  const data = (await hlGet(`/opportunities/pipelines?locationId=${encodeURIComponent(locationId())}`)) as {
    pipelines?: { id: string; name: string; stages?: { id: string; name: string }[] }[];
  } | null;
  return (data?.pipelines ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    stages: (p.stages ?? []).map((s) => ({ id: s.id, name: s.name })),
  }));
}

/** GET /contacts/ searched by one string (an email or a phone). The first match's id, or null. */
export async function findGhlContactId(query: string): Promise<string | null> {
  const data = (await hlGet(
    `/contacts/?locationId=${encodeURIComponent(locationId())}&query=${encodeURIComponent(query)}&limit=2`,
  )) as { contacts?: { id: string }[] } | null;
  return data?.contacts?.[0]?.id ?? null;
}

/** A refusal or failure from HighLevel as the message and status an admin route answers with. */
export function ghlErrorResponse(error: unknown): { error: string; status: number } | null {
  if (!(error instanceof GhlApiError)) return null;
  return { error: error.message, status: error.status === 401 || error.status === 0 ? 503 : 502 };
}

export const NOT_CONFIGURED = "HighLevel sync is not configured. Set GHL_PRIVATE_INTEGRATION_TOKEN and GHL_LOCATION_ID in Vercel first.";

export function ghlConfigured(): boolean {
  return getGhlCreds() !== null;
}
