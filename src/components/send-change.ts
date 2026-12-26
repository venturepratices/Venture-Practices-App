// One way to save a change from the browser and find out whether it worked, so
// a refused or dropped request is never mistaken for a saved one.

type SendResult = { response: Response; error: null } | { response: null; error: string };

/**
 * fetch() that never throws. `error` is null when the server accepted the
 * change, otherwise it is what to tell the person: the server's reason when it
 * gave one, the fallback when it did not, or a connection message.
 */
export async function sendChange(
  url: string,
  init: RequestInit,
  fallback = "Couldn't save your changes. Try again."
): Promise<SendResult> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    return { response: null, error: "Couldn't reach the server. Check your connection and try again." };
  }
  if (response.ok) return { response, error: null };
  const body = await response.json().catch(() => null);
  return { response: null, error: typeof body?.error === "string" && body.error ? body.error : fallback };
}
