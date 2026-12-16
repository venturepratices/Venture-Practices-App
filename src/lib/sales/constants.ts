import type { SalesActivityType } from "@/generated/prisma/enums";

// Limits, choices and wording shared by the Sales board, the deal panel and
// their routes. No prisma and no server-only imports, so client components can
// load it too (the type import above is erased at build time).

// --- Paging and size limits (keep the board fast with many users) ---

/** Cards fetched per board column; past this the column footer points to the list view. */
export const BOARD_COLUMN_LIMIT = 50;
export const LIST_PAGE_SIZE = 50;
export const ACTIVITIES_PAGE_SIZE = 50;
export const LEADS_PAGE_SIZE = 50;
export const CONTACTS_PAGE_SIZE = 50;
export const TIMELINE_PAGE_SIZE = 30;
/** Events per page on the lead/deal history timeline (v2). */
export const TIMELINE_V2_PAGE_SIZE = 40;
export const CONTACT_SEARCH_LIMIT = 8;
/** Possible duplicates the contact panel names at most. */
export const DUPLICATE_MATCHES_MAX = 5;
/** Deals, leads or people a contact panel lists at most; the true count shows past it. */
export const CONTACT_LINKED_ROWS = 20;
/** Most leads one bulk-bar request may change; each still runs in its own transaction. */
export const BULK_IDS_MAX = 100;
/** Most leads one bulk convert may turn into deals; each still runs in its own transaction. */
export const BULK_CONVERT_MAX = 25;
/** Most deals, leads, notes, activities and people one merge of duplicate contacts may move, all in one transaction. */
export const MERGE_LINKED_MAX = 500;
/** Named Deals views one person may keep (the toolbar's Views menu). */
export const SAVED_VIEWS_MAX = 20;
/** Longest name a saved Deals view may have, after trimming. */
export const SAVED_VIEW_NAME_MAX = 40;

// --- Sales dashboard and Insights ---

/** Rows each dashboard box lists ("Today and overdue", "No next step", "Deals in Follow-Up"). */
export const DASHBOARD_LIST_ROWS = 8;
/** History lines the dashboard's "Recent activity" box shows. */
export const RECENT_ACTIVITY_ROWS = 7;
/** History rows "Recent activity" reads per page while it looks for lines on deals the viewer may see. */
export const RECENT_FEED_SCAN = 50;
/** Pages "Recent activity" reads at most, so a viewer who sees few deals never scans the whole log. */
export const RECENT_FEED_PAGES = 4;
/** Won deals Insights reads at most for one range; past it the page says the charts are partial. */
export const INSIGHTS_ROW_CAP = 5000;
/** Key of the stage the dashboard's "Deals in Follow-Up" box lists. */
export const FOLLOW_UP_STAGE_KEY = "follow-up";

// --- Deal files (final versions, stored in the private Blob store) ---

/** Largest file one upload may carry: Vercel's request body limit, so the copy says "Up to 4 MB". */
export const FILE_MAX_BYTES = 4 * 1024 * 1024;
/** Room for the multipart wrapping around the file (boundaries, the tick field, headers). */
export const FORM_OVERHEAD_BYTES = 64 * 1024;
/** Live (not removed) files one deal may hold; the panel lists at most this many. */
export const FILES_PER_DEAL_MAX = 50;
/** Pinned document links one deal card may carry (deal-links.ts). */
export const DEAL_LINKS_MAX = 20;
export const DEAL_LINK_LABEL_MAX = 80;
export const DEAL_LINK_URL_MAX = 2000;
/** The labels the Documents section offers first; a link may also carry any free label. */
export const DEAL_LINK_PRESET_LABELS = [
  "Drive client folder",
  "Buyer notes",
  "Deck",
  "Talk track",
  "Analysis",
  "Signed agreement",
] as const;
/** Files one person may add per app-time day, removed ones included. */
export const FILES_PER_PERSON_DAY = 30;
/** Bytes one person may add per app-time day, removed ones included. */
export const FILE_BYTES_PER_PERSON_DAY = 100 * 1024 * 1024;
/** Longest stored display name, extension included. */
export const FILE_NAME_MAX = 200;
/** Every Sales file's pathname in the store starts with this; downloads refuse anything else. */
export const FILE_PATH_PREFIX = "sales-files/";
/**
 * Largest file the one-time Pipedrive file pull copies. It runs on the server (no browser upload body
 * to fit under Vercel's 4 MB limit), so it takes more than FILE_MAX_BYTES. A file over it is NOT
 * silently dropped: it is named in the pull's report so the team can fetch it by hand.
 */
export const PIPEDRIVE_PULL_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** Days an open deal can sit in a stage before it rots (amber card). */
export const DEFAULT_ROTTING_DAYS = 14;
/** Most days an admin may set before a stage goes stale (Sales settings, "Edit stages"); blank means never. */
export const ROTTING_DAYS_MAX = 365;

/** $10,000,000 in cents. Money is always integer cents. */
export const MAX_DEAL_CENTS = 1_000_000_000;
export const NOTE_MAX_CHARS = 50_000;
export const LOST_COMMENT_MAX = 1_000;
export const TEXT_FIELD_MAX = 500;
export const SUBJECT_MAX = 200;
export const TITLE_MAX = 200;
/** Most missed meetings the daily No Show job handles in one run. */
export const MISSED_MEETING_BATCH = 200;

/** Key of the custom field that drives the territory hold check (spec rule 4). */
export const TERRITORY_HOLD_FIELD_KEY = "territory-hold-expiry";

/** Key of the deal custom field that holds a Client Delivery card's In-Home Week (its last scheduled mailing date). */
export const IN_HOME_WEEK_FIELD_KEY = "in-home-week";
/** `createdBy` on the task the next-plan rule makes (In-Home Week is 60 days away or past, nothing planned after it). */
export const NEXT_PLAN_RULE = "rule:next-plan";
/** `createdBy` on the task that flags a card with no In-Home Week and no open next step. */
export const NO_DATE_RULE = "rule:in-home-week-missing";
export const NEXT_PLAN_SUBJECT = "Build the next mailing plan";
export const NO_DATE_SUBJECT = "Add the in-home date";
/** `createdBy` on the task made when a deal is marked Lost with nothing else open: a follow-up touch one month later (Robert's rule). */
export const LOST_FOLLOW_UP_RULE = "rule:lost-follow-up";
export const LOST_FOLLOW_UP_SUBJECT = "Follow up with a lost deal";
/** Months after the lost date that the follow-up is due. */
export const LOST_FOLLOW_UP_MONTHS = 1;
/** Days before In-Home Week that the next mailing plan is due to be built (the rule fires from this day on). */
export const NEXT_PLAN_DAYS = 60;
/** Days the "Add the in-home date" task is given. */
export const NO_DATE_DUE_DAYS = 7;
/** Client Delivery cards the daily in-home-week check reads per page. */
export const DELIVERY_CHECK_PAGE = 200;

/** Key of the lead custom field that holds the practice's ZIP (the Inbox's "· ZIP {zip}" line). */
export const PRACTICE_ZIP_FIELD_KEY = "practice-zip";

/** `createdBy` on an activity the HighLevel link made on its own (a new lead's first call, a booked meeting), the way "rule:no-show" names a rule's. */
export const WEBHOOK_ACTIVITY_CREATOR = "webhook:highlevel";

/** Every pipeline kind the Deals board, list, panel and settings show. */
export const BOARD_PIPELINE_KINDS = ["SALES", "CONSULTING", "DELIVERY"] as const;

/**
 * The kinds that count toward the dashboard forecast, "Expected to close" and
 * the won totals on Insights. Delivery cards are deals already won in a Sales
 * pipeline (their revenue is counted there), so they stay out of every sum.
 * This says nothing about where deals may be added: see LEAD_TARGET_PIPELINE_KINDS.
 */
export const FORECAST_PIPELINE_KINDS = ["SALES", "CONSULTING"] as const;

/**
 * The kinds a converted lead may become a deal in. Delivery is left out: a
 * lead is not yet a client, so only "Add deal" and the handoff from a Sales
 * deal (delivery-handoff.ts) create delivery cards.
 */
export const LEAD_TARGET_PIPELINE_KINDS = ["SALES", "CONSULTING"] as const;

/**
 * The stages a Client Delivery card may start in when handed off from a Sales
 * deal (delivery-handoff.ts), by stage key, with the name the dialog shows. A
 * first mailing starts at Agreement Signed, a later one at Creative and Approvals.
 */
export const HANDOFF_STAGES = [
  { key: "agreement-signed", name: "Agreement Signed" },
  { key: "creative-and-approvals", name: "Creative and Approvals" },
] as const;

/** The most mailings one client has cards for: the handoff dialog offers 1 to this. */
export const MAILING_NUMBER_MAX = 6;

// --- Activities ---

export const ACTIVITY_TYPES = ["CALL", "MEETING", "TASK", "DEADLINE", "EMAIL", "LUNCH"] as const;

export const ACTIVITY_TYPE_LABELS: Record<SalesActivityType, string> = {
  CALL: "Call",
  MEETING: "Meeting",
  TASK: "Task",
  DEADLINE: "Deadline",
  EMAIL: "Email",
  LUNCH: "Lunch",
};

// --- Deal choices ---

export const LOST_REASONS = [
  "Price",
  "Chose a competitor",
  "Not ready yet",
  "No response",
  "Territory already taken",
  "Other",
] as const;

export const DEAL_SOURCES = [
  "Check Availability form",
  "Referral",
  "Direct inquiry",
  "Outbound",
  "Renewal",
  "Added by hand",
] as const;

/** The source of a deal made with the Add deal dialog, and the default for a new lead added by hand. */
export const HAND_MADE_SOURCE = "Added by hand" satisfies (typeof DEAL_SOURCES)[number];

type ActivityPreset = {
  label: string;
  type: SalesActivityType;
  subject: string;
  /** Days from today, in app time. */
  offsetDays: number;
};

/** The "First activity" choices in the Add deal dialog. */
export const FIRST_ACTIVITY_PRESETS: Record<"call-today" | "call-tomorrow" | "demo-2-days", ActivityPreset> = {
  "call-today": { label: "Call today", type: "CALL", subject: "First call", offsetDays: 0 },
  "call-tomorrow": { label: "Call tomorrow", type: "CALL", subject: "First call", offsetDays: 1 },
  "demo-2-days": { label: "Demo in 2 days", type: "MEETING", subject: "Demo", offsetDays: 2 },
};

/** The call a converted deal gets, due today for the deal owner, when no open activity moved with the lead. */
export const CONVERT_FIRST_CALL_SUBJECT = "First call after conversion";

/** The quick choices in the "Schedule the next step" prompt after a stage move. */
export const NEXT_STEP_PRESETS: ({ id: string } & ActivityPreset)[] = [
  { id: "call", label: "Call tomorrow", type: "CALL", subject: "Follow-up call", offsetDays: 1 },
  { id: "email", label: "Email in 2 days", type: "EMAIL", subject: "Check in by email", offsetDays: 2 },
  { id: "meeting", label: "Meeting next week", type: "MEETING", subject: "Meeting", offsetDays: 7 },
];

/** Due-date choices when scheduling an activity. `null` offset means the person picks the date. */
export const DUE_CHOICES: { id: string; label: string; offsetDays: number | null }[] = [
  { id: "today", label: "Today", offsetDays: 0 },
  { id: "tomorrow", label: "Tomorrow", offsetDays: 1 },
  { id: "2-days", label: "In 2 days", offsetDays: 2 },
  { id: "next-week", label: "Next week", offsetDays: 7 },
  { id: "pick", label: "Pick a date", offsetDays: null },
];

/** Half-hour times from 7:00 AM to 8:00 PM: "07:00" / "7:00 AM" through "20:00" / "8:00 PM" (27 entries). */
export const TIME_SLOTS: { value: string; label: string }[] = Array.from({ length: 27 }, (_, i) => {
  const minutesSinceMidnight = 7 * 60 + i * 30;
  const hour24 = Math.floor(minutesSinceMidnight / 60);
  const minutes = minutesSinceMidnight % 60;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const mm = String(minutes).padStart(2, "0");
  return {
    value: `${String(hour24).padStart(2, "0")}:${mm}`,
    label: `${hour12}:${mm} ${hour24 < 12 ? "AM" : "PM"}`,
  };
});
