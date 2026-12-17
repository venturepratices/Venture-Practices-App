import type { ActivitiesQuery } from "@/lib/sales/activities-query";
import { activitiesQueryToSearch } from "@/lib/sales/activities-query";
import type { CreateActivityInput, setActivityDone } from "@/lib/sales/activities";
import type { ActivityRowsPage } from "@/lib/sales/activities-page";
import type { DealListPage } from "@/lib/sales/board";
import type { BoardQuery, SavedBoardView, SavedView } from "@/lib/sales/board-query";
import { boardQueryToSearch } from "@/lib/sales/board-query";
import type { ContactPanelData } from "@/lib/sales/contact-panel";
import type { MergeCounts } from "@/lib/sales/contact-merge";
import type {
  CreateOrganizationInput,
  CreatePersonInput,
  UpdateOrganizationInput,
  UpdatePersonInput,
} from "@/lib/sales/contacts-edit";
import type { ContactRowsPage } from "@/lib/sales/contacts-page";
import type { ContactKind, ContactsQuery } from "@/lib/sales/contacts-query";
import { CONTACT_PATHS, contactsQueryToSearch } from "@/lib/sales/contacts-query";
import type { ContactResult } from "@/lib/sales/contacts";
import type { DealLinkInput } from "@/lib/sales/deal-links";
import type { DealPanelData, PanelActivity, PanelFile, PanelLink } from "@/lib/sales/deal-panel";
import type { addDealNote, editNote, NoteInput } from "@/lib/sales/notes";
import type { CreateDealInput, updateDeal, UpdateDealInput } from "@/lib/sales/deals";
import type { DeliveryCardInput } from "@/lib/sales/delivery-handoff";
import type { BulkLeadInput, BulkLeadResult } from "@/lib/sales/lead-bulk";
import type { BulkConvertInput, BulkConvertResult, ConvertLeadInput, ConvertTarget, convertLead } from "@/lib/sales/lead-convert";
import type { LeadPanelData } from "@/lib/sales/lead-panel";
import type { CreateLeadInput, updateLead, UpdateLeadInput } from "@/lib/sales/leads";
import type { LeadRowsPage } from "@/lib/sales/leads-page";
import type { LeadsQuery } from "@/lib/sales/leads-query";
import { leadsQueryToSearch } from "@/lib/sales/leads-query";
import type {
  HotSettings,
  HotSettingsInput,
  LeadAssignmentSettings,
  LeadAssignmentView,
  StageRottingInput,
  UpdateSettingsInput,
} from "@/lib/sales/settings";
import type { HistoryAnswer, HistoryResume } from "@/lib/sales/pipedrive/history-types";
import type { PullAnswer, PullRunView } from "@/lib/sales/pipedrive/file-pull-view";
import type { UserMatch } from "@/lib/sales/pipedrive/import-decide";
import type { ImportStatus, SavedCheck } from "@/lib/sales/pipedrive/import-view-model";
import type { DealStatusInput, MoveDealInput, MoveResult, setDealStatus } from "@/lib/sales/stage-moves";
import type { TimelineCursor, TimelinePage } from "@/lib/sales/timeline";
import type { TimelineEventKind } from "@/lib/sales/timeline-sources";
import type { TimelineV2Cursor, TimelineV2Page } from "@/lib/sales/timeline-v2";

// The browser's way to the Sales routes: one small typed wrapper per route the
// board, the deal and lead panels, the Activities page and the Marketing Inbox
// call. Every call answers with an ApiResult instead of throwing, so a screen
// always has a message to show. The server modules are imported for their
// types only (erased at build time), so nothing server-side reaches the
// browser bundle; runtime values come only from client-safe `*-query.ts`.

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string; code?: string };

const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";
const UNKNOWN_ERROR = "Something went wrong. Try again.";

/** What a write route answers with on success: its result without the refusal branch. */
type Answer<F extends (...args: never[]) => Promise<unknown>> = Extract<Awaited<ReturnType<F>>, { ok: true }>;

const JSON_HEADERS = { "Content-Type": "application/json" };

function readField(body: unknown, key: string): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

async function request<T>(url: string, init: RequestInit): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    return { ok: false, status: 0, error: NETWORK_ERROR };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // A proxy error page or an unexpected crash: no JSON to read.
    return { ok: false, status: response.status, error: UNKNOWN_ERROR };
  }

  if (response.ok) return { ok: true, data: body as T };
  const error = readField(body, "error") ?? UNKNOWN_ERROR;
  const code = readField(body, "code");
  return code ? { ok: false, status: response.status, error, code } : { ok: false, status: response.status, error };
}

const get = <T>(url: string) => request<T>(url, { method: "GET" });
const send = <T>(method: "POST" | "PATCH" | "PUT", url: string, body: unknown) => {
  // A FormData body goes as is (the browser fills in the multipart Content-Type
  // with its own boundary); JSON bodies get the JSON header.
  if (body instanceof FormData) return request<T>(url, { method, body });
  return request<T>(url, { method, headers: JSON_HEADERS, body: JSON.stringify(body) });
};

const dealUrl = (dealId: string) => `/api/sales/deals/${encodeURIComponent(dealId)}`;
const leadUrl = (leadId: string) => `/api/sales/leads/${encodeURIComponent(leadId)}`;

/** The deal or lead an activity or note is added to. */
export type SalesParentRef = { kind: "deal" | "lead"; id: string };

const parentUrl = (parent: SalesParentRef) => (parent.kind === "lead" ? leadUrl(parent.id) : dealUrl(parent.id));

// --- Deals ---

export function getDealPanel(dealId: string): Promise<ApiResult<DealPanelData>> {
  return get(dealUrl(dealId));
}

/** "?at=...&id=..." for an older History page, or nothing for the newest. */
const timelineSearch = (cursor: TimelineCursor | null) =>
  cursor ? `?${new URLSearchParams({ at: cursor.at, id: cursor.id })}` : "";

export function getDealTimeline(dealId: string, cursor: TimelineCursor | null): Promise<ApiResult<TimelinePage>> {
  return get(`${dealUrl(dealId)}/timeline${timelineSearch(cursor)}`);
}

/** One more page of the Deals list view: the page's own filters (with its resolved pipeline) and `query.cursor`. */
export function getDealListPage(query: BoardQuery): Promise<ApiResult<DealListPage>> {
  const search = new URLSearchParams(boardQueryToSearch(query));
  if (query.cursor) search.set("cursor", query.cursor);
  return get(`/api/sales/deals?${search}`);
}

export function createDealRequest(body: CreateDealInput): Promise<ApiResult<{ deal: { id: string; pipelineKey: string } }>> {
  return send("POST", "/api/sales/deals", body);
}

export function updateDealRequest(
  dealId: string,
  body: UpdateDealInput,
): Promise<ApiResult<{ deal: Answer<typeof updateDeal>["deal"] }>> {
  return send("PATCH", dealUrl(dealId), body);
}

export function deleteDealRequest(dealId: string): Promise<ApiResult<{ ok: true }>> {
  return request(dealUrl(dealId), { method: "DELETE" });
}

/** Set (`value`) or clear (`null`) one custom field. */
export function setDealFieldRequest(
  dealId: string,
  fieldKey: string,
  value: string | null,
): Promise<ApiResult<{ value: string | null }>> {
  return send("PUT", `${dealUrl(dealId)}/fields/${encodeURIComponent(fieldKey)}`, { value });
}

export function moveDealRequest(dealId: string, body: MoveDealInput): Promise<ApiResult<MoveResult>> {
  return send("POST", `${dealUrl(dealId)}/move`, body);
}

/**
 * Adds a final-version file to a deal (A7, Decision 24). The browser picks the
 * multipart boundary itself, so the wrapper sends no `Content-Type` header; the
 * server reads `file` and the `confirmedFinal` tick. The route returns the
 * stored row as the panel shows it.
 */
export function uploadDealFileRequest(dealId: string, file: File): Promise<ApiResult<{ file: PanelFile }>> {
  const form = new FormData();
  form.set("file", file);
  form.set("confirmedFinal", "true");
  return send("POST", `${dealUrl(dealId)}/files`, form);
}

/** Soft-removes a file from a deal (Decision 24). `changed` is false when it was already removed. */
export function removeDealFileRequest(fileId: string): Promise<ApiResult<{ ok: true; changed: boolean }>> {
  return request(`/api/sales/files/${encodeURIComponent(fileId)}`, { method: "DELETE" });
}

/** Pins a document link on a deal (201 `{ link }`). The server refuses anything but an https address. */
export function addDealLinkRequest(dealId: string, body: DealLinkInput): Promise<ApiResult<{ link: PanelLink }>> {
  return send("POST", `${dealUrl(dealId)}/links`, body);
}

/** Removes a pinned document link from a deal. */
export function removeDealLinkRequest(dealId: string, linkId: string): Promise<ApiResult<{ ok: true }>> {
  return request(`${dealUrl(dealId)}/links/${encodeURIComponent(linkId)}`, { method: "DELETE" });
}

export function setDealStatusRequest(dealId: string, body: DealStatusInput): Promise<ApiResult<Answer<typeof setDealStatus>>> {
  return send("POST", `${dealUrl(dealId)}/status`, body);
}

/** Hands a Sales deal off to Client Delivery: one new card (201 `{ deal: { id } }`). */
export function createDeliveryCardRequest(dealId: string, body: DeliveryCardInput): Promise<ApiResult<{ deal: { id: string } }>> {
  return send("POST", `${dealUrl(dealId)}/delivery-card`, body);
}

// --- Leads ---

/** One more page of the Marketing Inbox: the page's scope and search and `query.cursor`. */
export function getLeadRowsPage(query: LeadsQuery): Promise<ApiResult<LeadRowsPage>> {
  const search = new URLSearchParams(leadsQueryToSearch(query));
  if (query.cursor) search.set("cursor", query.cursor);
  return get(`/api/sales/leads?${search}`);
}

export function getLeadPanel(leadId: string): Promise<ApiResult<LeadPanelData>> {
  return get(leadUrl(leadId));
}

export function getLeadTimeline(leadId: string, cursor: TimelineCursor | null): Promise<ApiResult<TimelinePage>> {
  return get(`${leadUrl(leadId)}/timeline${timelineSearch(cursor)}`);
}

/** "?at=...&id=..." for an older timeline page, or nothing for the newest. */
const timelineV2Search = (cursor: TimelineV2Cursor) =>
  cursor ? `?${new URLSearchParams({ at: cursor.at, id: cursor.id })}` : "";

export function getLeadTimelineV2(leadId: string, cursor: TimelineV2Cursor): Promise<ApiResult<TimelineV2Page>> {
  return get(`${leadUrl(leadId)}/timeline-v2${timelineV2Search(cursor)}`);
}

export function getDealTimelineV2(dealId: string, cursor: TimelineV2Cursor): Promise<ApiResult<TimelineV2Page>> {
  return get(`${dealUrl(dealId)}/timeline-v2${timelineV2Search(cursor)}`);
}

/** Which timeline event, on which lead or deal, a pin or unpin is about. */
export type PinRequestBody = {
  targetKind: "lead" | "deal";
  targetId: string;
  eventKind: TimelineEventKind;
  eventId: string;
};

export function pinTimelineEventRequest(body: PinRequestBody): Promise<ApiResult<void>> {
  return send("POST", "/api/sales/timeline/pins", body);
}

export function unpinTimelineEventRequest(body: PinRequestBody): Promise<ApiResult<void>> {
  const path = `${encodeURIComponent(body.eventKind)}/${encodeURIComponent(body.eventId)}`;
  const search = new URLSearchParams({ targetKind: body.targetKind, targetId: body.targetId });
  return request(`/api/sales/timeline/pins/${path}?${search}`, { method: "DELETE" });
}

export function createLeadRequest(body: CreateLeadInput): Promise<ApiResult<{ lead: { id: string } }>> {
  return send("POST", "/api/sales/leads", body);
}

export function updateLeadRequest(
  leadId: string,
  body: UpdateLeadInput,
): Promise<ApiResult<{ lead: Answer<typeof updateLead>["lead"] }>> {
  return send("PATCH", leadUrl(leadId), body);
}

/** Archive (`true`) or restore (`false`) a lead. `changed` is false when it already was. */
export function setLeadArchivedRequest(leadId: string, archived: boolean): Promise<ApiResult<{ ok: true; changed: boolean }>> {
  return send("POST", `${leadUrl(leadId)}/archive`, { archived });
}

/** Set (`value`) or clear (`null`) one of a lead's custom fields. */
export function setLeadFieldRequest(
  leadId: string,
  fieldKey: string,
  value: string | null,
): Promise<ApiResult<{ value: string | null }>> {
  return send("PUT", `${leadUrl(leadId)}/fields/${encodeURIComponent(fieldKey)}`, { value });
}

/** The Inbox bulk bar's assign, archive, restore or delete: one result per lead. */
export function runLeadBulkRequest(body: BulkLeadInput): Promise<ApiResult<{ results: BulkLeadResult[] }>> {
  return send("POST", "/api/sales/leads/bulk", body);
}

/** The pipelines and stages a lead may be converted into. */
export function getConvertTargets(): Promise<ApiResult<{ targets: ConvertTarget[] }>> {
  return get("/api/sales/leads/convert");
}

export function convertLeadRequest(
  leadId: string,
  body: ConvertLeadInput,
): Promise<ApiResult<{ deal: Answer<typeof convertLead>["deal"] }>> {
  return send("POST", `${leadUrl(leadId)}/convert`, body);
}

/** The bulk bar's Convert: one result per lead, and the pipeline they went to. */
export function convertLeadsRequest(
  body: BulkConvertInput,
): Promise<ApiResult<{ results: BulkConvertResult[]; pipeline: { key: string; name: string } }>> {
  return send("POST", "/api/sales/leads/convert", body);
}

// --- Activities and notes ---

/** Schedules an activity on a deal or a lead. */
export function createActivityFor(parent: SalesParentRef, body: CreateActivityInput): Promise<ApiResult<{ activity: PanelActivity }>> {
  return send("POST", `${parentUrl(parent)}/activities`, body);
}

export function createActivityRequest(dealId: string, body: CreateActivityInput): Promise<ApiResult<{ activity: PanelActivity }>> {
  return createActivityFor({ kind: "deal", id: dealId }, body);
}

export function setActivityDoneRequest(activityId: string, done: boolean): Promise<ApiResult<Answer<typeof setActivityDone>>> {
  return send("PATCH", `/api/sales/activities/${encodeURIComponent(activityId)}`, { done });
}

/** One more page of the Activities list: the page's filters and `query.cursor`. */
export function getActivitiesPage(query: ActivitiesQuery): Promise<ApiResult<ActivityRowsPage>> {
  const search = new URLSearchParams(activitiesQueryToSearch(query));
  if (query.cursor) search.set("cursor", query.cursor);
  return get(`/api/sales/activities?${search}`);
}

/** Adds a note to a deal or a lead. */
export function addNoteFor(parent: SalesParentRef, body: NoteInput): Promise<ApiResult<{ note: Answer<typeof addDealNote>["note"] }>> {
  return send("POST", `${parentUrl(parent)}/notes`, body);
}

export function addNoteRequest(dealId: string, body: NoteInput): Promise<ApiResult<{ note: Answer<typeof addDealNote>["note"] }>> {
  return addNoteFor({ kind: "deal", id: dealId }, body);
}

export function editNoteRequest(noteId: string, body: NoteInput): Promise<ApiResult<Answer<typeof editNote>>> {
  return send("PATCH", `/api/sales/notes/${encodeURIComponent(noteId)}`, body);
}

// --- Contacts ---

/** One more page of the Contacts list: the page's scope and search and `query.cursor`, for the tab's path. */
export function getContactRowsPage(query: ContactsQuery): Promise<ApiResult<ContactRowsPage>> {
  const search = new URLSearchParams(contactsQueryToSearch(query).replace(/^tab=[^&]*&?/, ""));
  if (query.cursor) search.set("cursor", query.cursor);
  return get(`/api/sales/contacts/${CONTACT_PATHS[query.tab === "organizations" ? "organization" : "person"]}?${search}`);
}

/** "+ Person" or "+ Organization": adds a contact owned by the actor and hands back its id and name. */
export function createContactRequest(
  kind: ContactKind,
  body: CreatePersonInput | CreateOrganizationInput,
): Promise<ApiResult<{ contact: { id: string; name: string } }>> {
  return send("POST", `/api/sales/contacts/${CONTACT_PATHS[kind]}`, body);
}

const contactUrl = (kind: ContactKind, id: string) =>
  `/api/sales/contacts/${CONTACT_PATHS[kind]}/${encodeURIComponent(id)}`;

/** The contact panel data for one person or one organization (A4: null returns 404 "Contact not found."). */
export function getContactPanel(kind: ContactKind, id: string): Promise<ApiResult<ContactPanelData>> {
  return get(contactUrl(kind, id));
}

/** One page of a contact's History (an older page when a cursor is sent). */
export function getContactTimeline(
  kind: ContactKind,
  id: string,
  cursor: TimelineCursor | null,
): Promise<ApiResult<TimelinePage>> {
  return get(`${contactUrl(kind, id)}/timeline${timelineSearch(cursor)}`);
}

/** Edits a person or an organization with PATCH; only the keys sent change. */
export function updateContactRequest(
  kind: ContactKind,
  id: string,
  body: UpdatePersonInput | UpdateOrganizationInput,
): Promise<ApiResult<{ changed: boolean; contact: { id: string; name: string } }>> {
  return send("PATCH", contactUrl(kind, id), body);
}

/** Archive (`true`) or restore (`false`) a person or an organization (its owner or an admin). */
export function setContactArchivedRequest(kind: ContactKind, id: string, archived: boolean): Promise<ApiResult<{ ok: true }>> {
  return send("POST", `${contactUrl(kind, id)}/archive`, { archived });
}

/** What merging `dropId` into `keepId` would move, for the merge dialog (admins only). */
export function getMergePreview(
  kind: ContactKind,
  keepId: string,
  dropId: string,
): Promise<ApiResult<{ keep: { id: string; name: string }; drop: { id: string; name: string }; counts: MergeCounts }>> {
  return get(`${contactUrl(kind, keepId)}/merge?with=${encodeURIComponent(dropId)}`);
}

/** Merges `dropId` into `keepId` (admins only); the panel swaps to the kept id. */
export function mergeContactsRequest(
  kind: ContactKind,
  keepId: string,
  dropId: string,
): Promise<ApiResult<{ kept: { id: string; name: string } }>> {
  return send("POST", `${contactUrl(kind, keepId)}/merge`, { dropId });
}

// --- Pickers and preferences ---

/** The contact picker's organization and person search (up to 8 names; nothing under two letters). */
export function searchContactsRequest(
  kind: "organization" | "person",
  q: string,
): Promise<ApiResult<{ results: ContactResult[] }>> {
  return get(`/api/sales/contacts?${new URLSearchParams({ kind, q })}`);
}

/** Remembers this person's pipeline, Board or List, and Everyone or Just me. */
export function saveDefaultViewRequest(view: SavedView): Promise<ApiResult<{ ok: true }>> {
  return send("PUT", "/api/sales/view", view);
}

/** Replaces this person's saved Deals views (Decision 29). Up to 20; a preference, so no history. */
export function saveSavedViewsRequest(views: SavedBoardView[]): Promise<ApiResult<{ views: SavedBoardView[] }>> {
  return send("PUT", "/api/sales/views", { views });
}

// --- Sales settings (admin only) ---

/** Admin: save who gets new leads. Answers the saved settings and the view read after the save (Task 25). */
export function saveSettingsRequest(
  body: UpdateSettingsInput,
): Promise<ApiResult<{ settings: LeadAssignmentSettings; view: LeadAssignmentView }>> {
  return send("PATCH", "/api/sales/settings", body);
}

/** Admin: save the Hot 100 choices. Answers the settings as saved. */
export function saveHotSettingsRequest(body: HotSettingsInput): Promise<ApiResult<{ settings: HotSettings }>> {
  return send("PATCH", "/api/sales/settings/hot-100", body);
}

/** Admin: save per-stage rotting days for one pipeline. Answers the stages as sent (Task 25). */
export function saveStageRottingRequest(
  pipelineId: string,
  body: StageRottingInput,
): Promise<ApiResult<{ stages: { id: string; rottingDays: number | null }[] }>> {
  return send("PATCH", `/api/sales/pipelines/${encodeURIComponent(pipelineId)}/stages`, body);
}

// --- Copy from Pipedrive (admin only) ---

/** Admin: start a practice run, a real copy, or the final copy (which needs `confirm: "LOCK"`). */
export function startImportRequest(body: { mode: "DRY_RUN" | "LIVE" | "FINAL"; confirm?: string }): Promise<ApiResult<{ runId: string }>> {
  return send("POST", "/api/sales/import/start", body);
}

/** Admin: carry a running copy forward for one chunk (up to about 45 seconds). */
export function continueImportRequest(
  runId: string,
): Promise<ApiResult<{ done: boolean; paused: boolean; phase: string; counts: Record<string, number> }>> {
  return send("POST", "/api/sales/import/continue", { runId });
}

/** Admin: check the latest real copy against Pipedrive and save the report. */
export function checkImportRequest(): Promise<ApiResult<SavedCheck>> {
  return send("POST", "/api/sales/import/check", {});
}

/** Admin: the emails-and-calls pull. "count" reads one page per list and writes nothing; "pull" stores one chunk. */
export function pipedriveHistoryRequest(body: { mode: "count" } | { mode: "pull"; resume: HistoryResume | null }): Promise<ApiResult<HistoryAnswer>> {
  return send("POST", "/api/sales/import/history", body);
}

/** Admin: where the copy stands. Never calls Pipedrive. */
export function getImportStatus(): Promise<ApiResult<ImportStatus>> {
  return get("/api/sales/import/status");
}

/** Admin: which team member a Pipedrive user's records go to. Answers the owner list as it now stands. */
export function saveImportUserRequest(body: { pipedriveUserId: number; memberId: string }): Promise<ApiResult<{ users: UserMatch[] }>> {
  return send("PUT", "/api/sales/import/users", body);
}

// --- Pipedrive person/organization file pull (admin) ---

/** Admin: start the file pull (no runId) or work its next chunk. Answers where it stands. */
export function pullPipedriveFilesRequest(runId: string | null): Promise<ApiResult<PullAnswer>> {
  return send("POST", "/api/sales/admin/pipedrive/pull-files", runId ? { runId } : {});
}

/** Admin: where the latest file pull stands. Never calls Pipedrive. */
export function getFilePullStatus(): Promise<ApiResult<{ run: PullRunView | null }>> {
  return get("/api/sales/admin/pipedrive/pull-files");
}
