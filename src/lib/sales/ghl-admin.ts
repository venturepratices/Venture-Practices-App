import { getGhlCreds, GhlApiError, hlGet } from "@/lib/ghl/client";
import { emailKey, nameKey, phoneKey } from "@/lib/sales/contact-keys";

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

type GhlContactHit = {
  id: string;
  email?: string | null;
  phone?: string | null;
  contactName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
};

/** GET /contacts/ searched by one string (an email or a phone). HighLevel's search is loose, so a hit proves nothing on its own. */
async function searchContacts(query: string): Promise<GhlContactHit[]> {
  const data = (await hlGet(
    `/contacts/?locationId=${encodeURIComponent(locationId())}&query=${encodeURIComponent(query)}&limit=20`,
  )) as { contacts?: GhlContactHit[] } | null;
  return data?.contacts ?? [];
}

const hitName = (hit: GhlContactHit) => nameKey(`${hit.firstName ?? ""}${hit.lastName ?? ""}`) ?? nameKey(hit.contactName ?? "");

/**
 * The HighLevel contact that is this person, or null when that is not certain:
 * the one contact with exactly their email, else the one contact with exactly
 * their phone. A practice shares its phone, so a phone match must carry the
 * same name too. Two contacts with the same email or phone are never guessed between.
 */
export async function findGhlContactId(person: {
  name: string;
  email: string | null;
  phone: string | null;
}): Promise<string | null> {
  const email = emailKey(person.email);
  if (person.email && email) {
    const hits = (await searchContacts(person.email)).filter((hit) => emailKey(hit.email) === email);
    if (hits.length === 1) return hits[0].id;
  }
  const phone = phoneKey(person.phone);
  if (person.phone && phone) {
    const hits = (await searchContacts(person.phone)).filter((hit) => phoneKey(hit.phone) === phone);
    const name = nameKey(person.name);
    if (hits.length === 1 && name !== null && hitName(hits[0]) === name) return hits[0].id;
  }
  return null;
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
