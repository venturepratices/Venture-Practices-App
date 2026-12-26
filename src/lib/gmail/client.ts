import "server-only";

import { google, type gmail_v1 } from "googleapis";

import { decryptSecret, encryptSecret } from "@/lib/credential-crypto";
import { prisma } from "@/lib/prisma";

/**
 * Gmail in-app: per-user Gmail OAuth, thread reads, and reply sends.
 *
 * - Each TeamMember connects their OWN Google account self-service at
 *   /settings/gmail. The OAuth handshake happens entirely server-side, in the
 *   /api/gmail/google/{connect,callback} routes; no token value ever reaches
 *   a client component.
 *
 * - Access + refresh tokens are encrypted at rest with the existing
 *   CREDENTIALS_ENCRYPTION_KEY helper (src/lib/credential-crypto.ts). Same
 *   format the Credentials vault and Google Calendar connection already use.
 *
 * - Scope minimization: Phase 1 (read) uses gmail.readonly; Phase 2 (reply)
 *   adds gmail.send. Every (re)connect writes the granted scopes onto the
 *   TeamMemberGmailConnection row so the UI knows whether Reply is available
 *   and the server refuses sends when it isn't granted.
 *
 * - We do NOT cache message bodies, subjects, or recipients in our database.
 *   Reads go through Google every time (within per-user rate limits in
 *   rate-limit.ts). Disconnect revokes the refresh token at Google AND wipes
 *   the local encrypted row — nothing stays behind.
 */

export const GMAIL_SCOPE_READ = "https://www.googleapis.com/auth/gmail.readonly";
export const GMAIL_SCOPE_SEND = "https://www.googleapis.com/auth/gmail.send";

// Identity scopes. Without these Google leaves the user's email out of the
// id_token, so googleEmail stays null and Reply has no From address.
export const GOOGLE_SCOPE_OPENID = "openid";
export const GOOGLE_SCOPE_EMAIL = "email";

// What we ask for when a user clicks Connect. All four are requested on the
// single consent so Reply works right after the first connect, with no second
// round-trip. openid + email are what put the user's email in the id_token,
// which Reply needs as the From address. If Google-wide policy ever forces
// narrower consent, we can split these between two connect flows without
// changing storage.
const REQUESTED_SCOPES = [
  GMAIL_SCOPE_READ,
  GMAIL_SCOPE_SEND,
  GOOGLE_SCOPE_OPENID,
  GOOGLE_SCOPE_EMAIL,
];

export function redirectUri(): string {
  const base = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
  return `${base}/api/gmail/google/callback`;
}

function getOAuth2Client() {
  const clientId = process.env.GOOGLE_GMAIL_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_GMAIL_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      "GOOGLE_GMAIL_CLIENT_ID / GOOGLE_GMAIL_CLIENT_SECRET are not set. Set both in Vercel env for Gmail in-app to work."
    );
  }
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri());
}

export function isGmailConfigured(): boolean {
  return !!(process.env.GOOGLE_GMAIL_CLIENT_ID && process.env.GOOGLE_GMAIL_CLIENT_SECRET);
}

/** Builds the Google consent-screen URL. `state` must be a CSRF nonce the caller also sets on a short-lived cookie. */
export function getAuthUrl(state: string): string {
  const client = getOAuth2Client();
  return client.generateAuthUrl({
    access_type: "offline",
    // Force a fresh refresh_token on every (re)connect, not just the first
    // ever grant — otherwise Google omits refresh_token on re-grants and we
    // end up with a row that can only read for one hour, then dies.
    prompt: "consent",
    // The openid + email entries in this list are what put the user's email in
    // the id_token (see emailFromIdToken), which Reply uses as the From address.
    scope: REQUESTED_SCOPES,
    state,
    // Fold in anything this user already granted this app earlier, so a
    // reconnect never narrows their existing consent.
    include_granted_scopes: true,
  });
}

export interface ExchangedTokens {
  accessToken: string;
  refreshToken: string;
  expiryDate: Date;
  // Space-separated list of scopes Google actually granted. May be a subset
  // of what we asked for if the user dropped boxes on the consent screen.
  scopes: string;
  googleEmail: string | null;
}

export async function exchangeCodeForTokens(code: string): Promise<ExchangedTokens> {
  const client = getOAuth2Client();
  const { tokens } = await client.getToken(code);

  if (!tokens.access_token || !tokens.refresh_token || !tokens.expiry_date) {
    throw new Error(
      "Google did not return a refresh token. This can happen on a repeat connect without revoking prior access first — try disconnecting the app at https://myaccount.google.com/permissions and reconnecting."
    );
  }

  const grantedScopes = tokens.scope ?? "";
  if (!grantedScopes.includes(GMAIL_SCOPE_READ)) {
    throw new Error(
      "Gmail read permission was not granted. Please try again and keep the Gmail boxes ticked on the Google consent screen."
    );
  }

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiryDate: new Date(tokens.expiry_date),
    scopes: grantedScopes,
    googleEmail: emailFromIdToken(tokens.id_token),
  };
}

/**
 * Reads the lowercased `email` claim out of a Google id_token, or null if it
 * isn't there. Never throws: not seeing the email is fine, the UI just shows
 * "Connected" without it.
 *
 * id_token is a JWT: header.payload.signature. We only read the payload; we
 * don't verify the signature here because the token came straight from Google
 * over TLS on the token-exchange response.
 */
export function emailFromIdToken(idToken: string | null | undefined): string | null {
  if (!idToken) return null;
  try {
    const payloadBase64 = idToken.split(".")[1];
    if (!payloadBase64) return null;
    const payloadJson = Buffer.from(payloadBase64, "base64url").toString("utf8");
    const payload = JSON.parse(payloadJson) as { email?: unknown };
    return typeof payload.email === "string" ? payload.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * What Google's `invalid_grant` means for the person: they changed their
 * password or removed the app, and only connecting again helps. The routes look
 * for "Gmail connection expired" to show the Connect Gmail button.
 */
const GMAIL_EXPIRED_MESSAGE =
  "Your Gmail connection expired. Disconnect and reconnect Gmail in Settings to continue.";

/** Swaps a refused token refresh for the message above; any other error is returned as is. */
function readableGmailError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("invalid_grant") ? new Error(GMAIL_EXPIRED_MESSAGE) : error;
}

interface StoredConnection {
  teamMemberId: string;
  encryptedAccessToken: string;
  encryptedRefreshToken: string;
  accessTokenExpiresAt: Date;
  scopes: string;
}

/**
 * Returns an authenticated googleapis OAuth2 client for this member. If the
 * access token is within 5 minutes of expiry (or already expired), refreshes
 * it via the stored refresh_token AND persists the new encrypted value
 * before returning — so a refresh never gets lost at end-of-process. A failed
 * refresh is saved to lastReadError, so Settings shows it, and thrown.
 */
async function getAuthenticatedClient(connection: StoredConnection) {
  const client = getOAuth2Client();
  client.setCredentials({
    access_token: decryptSecret(connection.encryptedAccessToken),
    refresh_token: decryptSecret(connection.encryptedRefreshToken),
    expiry_date: connection.accessTokenExpiresAt.getTime(),
    scope: connection.scopes,
  });

  if (connection.accessTokenExpiresAt.getTime() < Date.now() + 5 * 60 * 1000) {
    const { credentials } = await client.refreshAccessToken().catch(async (cause: unknown) => {
      const error = readableGmailError(cause);
      await markReadError(connection.teamMemberId, error instanceof Error ? error.message : String(error));
      throw error;
    });
    if (credentials.access_token && credentials.expiry_date) {
      await prisma.teamMemberGmailConnection.update({
        where: { teamMemberId: connection.teamMemberId },
        data: {
          encryptedAccessToken: encryptSecret(credentials.access_token),
          accessTokenExpiresAt: new Date(credentials.expiry_date),
          // Google may change the scope string on refresh (e.g. user revoked
          // one scope outside the app); keep ours current so the UI tells
          // the truth.
          scopes: credentials.scope ?? connection.scopes,
        },
      });
      client.setCredentials(credentials);
    }
  }

  return client;
}

// ─── Public connection helpers ───────────────────────────────────────────────

export async function getConnectionForMember(teamMemberId: string) {
  return prisma.teamMemberGmailConnection.findUnique({
    where: { teamMemberId },
  });
}

export async function saveConnection(
  teamMemberId: string,
  tokens: ExchangedTokens
): Promise<void> {
  await prisma.teamMemberGmailConnection.upsert({
    where: { teamMemberId },
    create: {
      teamMemberId,
      googleEmail: tokens.googleEmail,
      encryptedAccessToken: encryptSecret(tokens.accessToken),
      encryptedRefreshToken: encryptSecret(tokens.refreshToken),
      accessTokenExpiresAt: tokens.expiryDate,
      scopes: tokens.scopes,
    },
    update: {
      googleEmail: tokens.googleEmail,
      encryptedAccessToken: encryptSecret(tokens.accessToken),
      encryptedRefreshToken: encryptSecret(tokens.refreshToken),
      accessTokenExpiresAt: tokens.expiryDate,
      scopes: tokens.scopes,
      lastReadError: null,
    },
  });
}

/**
 * Revokes the refresh token at Google AND deletes the local row. Attempts the
 * remote revoke first; if it fails (network, already-revoked, etc.), we STILL
 * delete our local row so the user's intent "disconnect" always takes effect
 * from our side.
 *
 * Returns whether the Google-side revoke succeeded, so the UI/audit can
 * record the truth.
 */
export async function revokeAndDeleteConnection(
  teamMemberId: string
): Promise<{ googleRevoked: boolean; reason?: string }> {
  const connection = await prisma.teamMemberGmailConnection.findUnique({
    where: { teamMemberId },
    select: {
      encryptedRefreshToken: true,
    },
  });
  if (!connection) return { googleRevoked: false, reason: "Not connected." };

  let googleRevoked = false;
  let reason: string | undefined;
  try {
    const client = getOAuth2Client();
    const refreshToken = decryptSecret(connection.encryptedRefreshToken);
    await client.revokeToken(refreshToken);
    googleRevoked = true;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }

  await prisma.teamMemberGmailConnection.delete({
    where: { teamMemberId },
  });

  return { googleRevoked, reason };
}

// ─── Reading threads ────────────────────────────────────────────────────────

export interface ThreadSummary {
  id: string;
  snippet: string;
  messageCount: number;
  lastMessageAt: Date | null;
  lastFrom: string;
  subject: string;
  unread: boolean;
}

export interface ThreadMessage {
  id: string;
  from: string;
  to: string;
  date: Date | null;
  subject: string;
  bodyText: string;
  bodyHtml: string | null;
  // Needed when building a Reply that threads correctly on Gmail's side.
  messageIdHeader: string | null;
  referencesHeader: string | null;
}

export interface ThreadDetail {
  id: string;
  subject: string;
  messages: ThreadMessage[];
  historyId: string | null;
}

/**
 * Lists up to `limit` recent threads that match the given email address
 * (either direction: from: OR to:). Caller is responsible for rate limits and
 * audit. On any Google-side error the connection's lastReadError is updated
 * and the error is thrown so the caller can show a friendly message.
 */
export async function listThreadsForEmail(
  teamMemberId: string,
  otherEmail: string,
  limit: number = 20
): Promise<ThreadSummary[]> {
  const connection = await prisma.teamMemberGmailConnection.findUnique({
    where: { teamMemberId },
  });
  if (!connection) throw new Error("Not connected.");
  if (!connection.scopes.includes(GMAIL_SCOPE_READ)) {
    throw new Error("Gmail read permission was not granted; reconnect to continue.");
  }

  const auth = await getAuthenticatedClient(connection);
  const gmail = google.gmail({ version: "v1", auth });

  const safeEmail = sanitizeEmailForQuery(otherEmail);
  const q = `(from:${safeEmail} OR to:${safeEmail}) -category:promotions -category:social`;

  try {
    const listResp = await gmail.users.threads.list({
      userId: "me",
      q,
      maxResults: Math.min(limit, 50),
    });
    const threads = listResp.data.threads ?? [];
    if (threads.length === 0) {
      await markReadSuccess(teamMemberId);
      return [];
    }

    // Pull each thread with the "metadata" format so we only fetch headers,
    // not bodies — much less data over the wire for the list view.
    const details = await Promise.all(
      threads.map((t) =>
        gmail.users.threads
          .get({
            userId: "me",
            id: t.id!,
            format: "metadata",
            metadataHeaders: ["Subject", "From", "To", "Date"],
          })
          .then((resp) => summarizeThread(resp.data))
      )
    );

    await markReadSuccess(teamMemberId);
    return details.filter((d): d is ThreadSummary => d !== null);
  } catch (cause) {
    const error = readableGmailError(cause);
    const message = error instanceof Error ? error.message : String(error);
    await markReadError(teamMemberId, message);
    throw error;
  }
}

export async function getThread(
  teamMemberId: string,
  threadId: string
): Promise<ThreadDetail> {
  const connection = await prisma.teamMemberGmailConnection.findUnique({
    where: { teamMemberId },
  });
  if (!connection) throw new Error("Not connected.");
  if (!connection.scopes.includes(GMAIL_SCOPE_READ)) {
    throw new Error("Gmail read permission was not granted; reconnect to continue.");
  }

  const auth = await getAuthenticatedClient(connection);
  const gmail = google.gmail({ version: "v1", auth });

  try {
    const resp = await gmail.users.threads.get({
      userId: "me",
      id: threadId,
      format: "full",
    });
    await markReadSuccess(teamMemberId);
    return decodeThread(resp.data);
  } catch (cause) {
    const error = readableGmailError(cause);
    const message = error instanceof Error ? error.message : String(error);
    await markReadError(teamMemberId, message);
    throw error;
  }
}

// ─── Sending ────────────────────────────────────────────────────────────────

export interface SendReplyInput {
  teamMemberId: string;
  threadId: string;
  /** Recipient (usually the lead's email). */
  to: string;
  /** Subject line. Use the thread's last subject prefixed with "Re: " unless the caller overrides. */
  subject: string;
  /** Plain-text body. HTML replies are deliberately not supported in Phase 1+2. */
  bodyText: string;
  /** The Message-ID header value of the message you're replying to, for threading on the other side. */
  inReplyTo: string | null;
  /** Prior References header, to keep Gmail threading tight. */
  references: string | null;
}

export interface SendReplyResult {
  messageId: string;
  threadId: string;
}

export async function sendReply(input: SendReplyInput): Promise<SendReplyResult> {
  const connection = await prisma.teamMemberGmailConnection.findUnique({
    where: { teamMemberId: input.teamMemberId },
  });
  if (!connection) throw new Error("Not connected.");
  if (!connection.scopes.includes(GMAIL_SCOPE_SEND)) {
    throw new Error(
      "Gmail send permission was not granted on this connection. Disconnect and reconnect to grant it."
    );
  }

  const auth = await getAuthenticatedClient(connection);
  const gmail = google.gmail({ version: "v1", auth });

  const from = await resolveFromAddress(connection, gmail);

  const raw = buildRfc2822({
    from,
    to: input.to,
    subject: input.subject,
    bodyText: input.bodyText,
    inReplyTo: input.inReplyTo,
    references: input.references,
  });

  const resp = await gmail.users.messages
    .send({
      userId: "me",
      requestBody: {
        raw: Buffer.from(raw, "utf8").toString("base64url"),
        threadId: input.threadId,
      },
    })
    .catch((cause: unknown) => {
      throw readableGmailError(cause);
    });

  if (!resp.data.id || !resp.data.threadId) {
    throw new Error("Gmail accepted the message but did not return an id. Check Sent to confirm.");
  }

  return { messageId: resp.data.id, threadId: resp.data.threadId };
}

// ─── Internal helpers ───────────────────────────────────────────────────────

/**
 * The address Reply sends from. New connections store it at connect time.
 * Connections made before the openid + email scopes were requested have none,
 * so the first Reply asks Gmail for it once and saves it. Gmail's own profile
 * call is used because those older tokens predate the email scope (so Google's
 * userinfo endpoint would reject them) but still hold gmail.readonly.
 */
async function resolveFromAddress(
  connection: { teamMemberId: string; googleEmail: string | null },
  gmail: gmail_v1.Gmail
): Promise<string> {
  if (connection.googleEmail) return connection.googleEmail;

  let googleEmail: string | undefined;
  try {
    const { data } = await gmail.users.getProfile({ userId: "me" });
    googleEmail = data.emailAddress?.toLowerCase();
  } catch {
    // Fall through to the same error as "no address", so the caller sees one
    // clear message whether the lookup failed or came back empty.
  }
  if (!googleEmail) {
    throw new Error("Can't determine which Gmail address to send from. Reconnect and try again.");
  }

  try {
    await prisma.teamMemberGmailConnection.update({
      where: { teamMemberId: connection.teamMemberId },
      data: { googleEmail },
    });
  } catch {
    // The address is valid either way. A storage hiccup must not block the
    // reply; the next Reply just asks Gmail again.
  }

  return googleEmail;
}

async function markReadSuccess(teamMemberId: string): Promise<void> {
  await prisma.teamMemberGmailConnection.update({
    where: { teamMemberId },
    data: { lastReadAt: new Date(), lastReadError: null },
  });
}

async function markReadError(teamMemberId: string, message: string): Promise<void> {
  await prisma.teamMemberGmailConnection.update({
    where: { teamMemberId },
    data: { lastReadError: message.slice(0, 500) },
  });
}

/**
 * Only email-address-safe characters survive. Gmail search accepts dots,
 * dashes, underscores, plus, and @ inside an address query. This stops any
 * injection of extra operators like "subject:X" through a malicious email on
 * a lead record.
 */
export function sanitizeEmailForQuery(email: string): string {
  return email.trim().toLowerCase().replace(/[^a-z0-9._+\-@]/g, "");
}

function pickHeader(
  headers: gmail_v1.Schema$MessagePartHeader[] | undefined,
  name: string
): string {
  if (!headers) return "";
  const match = headers.find((h) => h.name?.toLowerCase() === name.toLowerCase());
  return match?.value ?? "";
}

function summarizeThread(data: gmail_v1.Schema$Thread): ThreadSummary | null {
  if (!data.id) return null;
  const messages = data.messages ?? [];
  if (messages.length === 0) {
    return {
      id: data.id,
      snippet: data.snippet ?? "",
      messageCount: 0,
      lastMessageAt: null,
      lastFrom: "",
      subject: "",
      unread: false,
    };
  }

  const last = messages[messages.length - 1];
  const headers = last.payload?.headers;
  const dateRaw = pickHeader(headers, "Date");
  const parsedDate = dateRaw ? new Date(dateRaw) : null;

  return {
    id: data.id,
    snippet: data.snippet ?? last.snippet ?? "",
    messageCount: messages.length,
    lastMessageAt: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null,
    lastFrom: pickHeader(headers, "From"),
    subject: pickHeader(headers, "Subject"),
    unread: (last.labelIds ?? []).includes("UNREAD"),
  };
}

function decodeThread(data: gmail_v1.Schema$Thread): ThreadDetail {
  const id = data.id ?? "";
  const messages = (data.messages ?? []).map(decodeMessage);
  const subject = messages[0]?.subject ?? "";
  return {
    id,
    subject,
    messages,
    historyId: data.historyId ?? null,
  };
}

function decodeMessage(m: gmail_v1.Schema$Message): ThreadMessage {
  const headers = m.payload?.headers;
  const dateRaw = pickHeader(headers, "Date");
  const parsed = dateRaw ? new Date(dateRaw) : null;
  const { text, html } = extractBody(m.payload);
  return {
    id: m.id ?? "",
    from: pickHeader(headers, "From"),
    to: pickHeader(headers, "To"),
    date: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
    subject: pickHeader(headers, "Subject"),
    bodyText: text,
    bodyHtml: html,
    messageIdHeader: pickHeader(headers, "Message-ID") || null,
    referencesHeader: pickHeader(headers, "References") || null,
  };
}

function extractBody(part: gmail_v1.Schema$MessagePart | undefined): {
  text: string;
  html: string | null;
} {
  if (!part) return { text: "", html: null };

  const results: { text: string; html: string | null } = { text: "", html: null };

  function walk(p: gmail_v1.Schema$MessagePart): void {
    if (p.mimeType === "text/plain" && p.body?.data) {
      if (!results.text) results.text = Buffer.from(p.body.data, "base64url").toString("utf8");
    } else if (p.mimeType === "text/html" && p.body?.data) {
      if (results.html === null) results.html = Buffer.from(p.body.data, "base64url").toString("utf8");
    }
    if (p.parts) for (const child of p.parts) walk(child);
  }
  walk(part);

  // Some messages only have HTML — strip it to a plain-text preview if so.
  if (!results.text && results.html) {
    results.text = results.html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  }

  return results;
}

interface BuildRfcInput {
  from: string;
  to: string;
  subject: string;
  bodyText: string;
  inReplyTo: string | null;
  references: string | null;
}

/** One header value on one line: a line break inside it would start a new header (such as Bcc). */
function headerValue(value: string): string {
  return value.replace(/[\x00-\x1F\x7F]+/g, " ").trim();
}

/**
 * Builds a UTF-8 RFC 2822 message. Deliberately plain-text only for Phase 2
 * (Reply) — HTML composition opens an injection and rendering surface that
 * we don't need yet. Subject gets MIME-encoded if it contains non-ASCII.
 */
export function buildRfc2822(input: BuildRfcInput): string {
  const inReplyTo = headerValue(input.inReplyTo ?? "");
  const references = headerValue(input.references ?? "");
  const lines: string[] = [];
  lines.push(`From: ${headerValue(input.from)}`);
  lines.push(`To: ${headerValue(input.to)}`);
  lines.push(`Subject: ${encodeSubject(headerValue(input.subject))}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references) {
    // References accumulate: prior References + the one we're replying to.
    const refList = inReplyTo ? `${references} ${inReplyTo}` : references;
    lines.push(`References: ${refList}`);
  } else if (inReplyTo) {
    lines.push(`References: ${inReplyTo}`);
  }
  lines.push("MIME-Version: 1.0");
  lines.push('Content-Type: text/plain; charset="UTF-8"');
  lines.push("Content-Transfer-Encoding: 7bit");
  lines.push("");
  lines.push(input.bodyText);
  // CRLF line endings for RFC 2822 compliance.
  return lines.join("\r\n");
}

function encodeSubject(subject: string): string {
  // Fast-path for ASCII. Non-ASCII goes through RFC 2047 base64.
  if (/^[\x00-\x7F]*$/.test(subject)) return subject;
  const encoded = Buffer.from(subject, "utf8").toString("base64");
  return `=?UTF-8?B?${encoded}?=`;
}
