/**
 * What Peril may do in Gmail, Google Calendar and Google Meet, one row per Composio slug.
 * A slug with no row is refused, so a tool Composio adds later stays off until it gets one.
 * A `deny` becomes the guard's `refuse`, which runs before policy and approvals, so no
 * thumbs-up can run it. Peril never deletes mail.
 */
import type { Capability } from "@peril/core";

export type GoogleRule =
  /** Returns someone else's text. Runs at once and taints the session. */
  | { kind: "read"; caps: Capability[] }
  /** A write that reaches nobody and can be undone. Runs at once. */
  | { kind: "own"; caps: Capability[] }
  /** Reaches another person, commits the owner or removes something. Waits for a thumbs-up. */
  | { kind: "ask"; caps: Capability[] }
  | { kind: "deny"; reason: string };

type Row = GoogleRule | ((args: Record<string, unknown>) => GoogleRule);

export const GOOGLE_TOOLKITS: ReadonlySet<string> = new Set(["gmail", "googlecalendar", "googlemeet"]);

const READ_MAIL: GoogleRule = { kind: "read", caps: ["email.read"] };
const READ_CAL: GoogleRule = { kind: "read", caps: ["calendar.read"] };
const FREEBUSY: GoogleRule = { kind: "read", caps: ["calendar.freebusy"] };
const OWN_MAIL: GoogleRule = { kind: "own", caps: ["email.read"] };
const OWN_CAL: GoogleRule = { kind: "own", caps: ["calendar.write"] };
const SEND: GoogleRule = { kind: "ask", caps: ["email.send"] };
const COMMIT_MAIL: GoogleRule = { kind: "ask", caps: ["email.read", "plans.commit"] };
const COMMIT_CAL: GoogleRule = { kind: "ask", caps: ["calendar.write", "plans.commit"] };
const REMOVE_CAL: GoogleRule = { kind: "ask", caps: ["calendar.write", "plans.commit", "data.delete"] };

const deny = (reason: string): GoogleRule => ({ kind: "deny", reason });
const NEVER_DELETE = deny("Peril never deletes mail. Archive it instead (remove the INBOX label).");
const NO_TRASH_LABEL = deny("Adding the TRASH or SPAM label deletes mail, and Peril never deletes mail. Archive it instead (remove the INBOX label).");
const IDENTITY = deny("Changing forwarding, send-as, IMAP or POP settings could hand Kartik's mail to someone else. Ask him to change it in Gmail himself.");
const SHARING = deny("Sharing a calendar or wiping one is not something Peril does. Ask Kartik to do it in Google Calendar himself.");
const PUSH = deny("Composio triggers deliver changes to Peril; Google push channels are not used.");
const BATCHED = deny("This runs many operations in one call out of sight of the guard. Make one call per change.");

export function labelIds(args: Record<string, unknown>, direction: "add" | "remove"): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    const k = key.toLowerCase().replace(/_/g, "");
    if (!k.startsWith(direction) || !k.includes("label")) continue;
    const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
    for (const v of list) if (typeof v === "string") out.push(v.trim().toUpperCase());
  }
  return out;
}

function addsTrash(args: Record<string, unknown>): boolean {
  return labelIds(args, "add").some((l) => l === "TRASH" || l === "SPAM");
}

const relabel = (ifSafe: GoogleRule): Row => (args) => (addsTrash(args) ? NO_TRASH_LABEL : ifSafe);

function createFilter(args: Record<string, unknown>): GoogleRule {
  const action = typeof args.action === "object" && args.action !== null ? (args.action as Record<string, unknown>) : {};
  if (typeof action.forward === "string" && action.forward.trim() !== "") return deny("A filter that forwards mail could hand Kartik's mail to someone else. Ask him to set it up in Gmail himself.");
  if (addsTrash(action)) return NO_TRASH_LABEL;
  return COMMIT_MAIL;
}

function hasGuests(args: Record<string, unknown>): boolean {
  for (const key of ["attendees", "attendee_emails", "attendeeEmails", "guests", "invitees"]) {
    const list = args[key];
    if (Array.isArray(list) ? list.length > 0 : typeof list === "string" && list.trim() !== "") return true;
  }
  return false;
}

const newEvent: Row = (args) => (hasGuests(args) ? COMMIT_CAL : OWN_CAL);

const rows = (rule: Row, slugs: string): Array<[string, Row]> => slugs.trim().split(/\s+/).map((s) => [s, rule]);

export const GOOGLE_RULES: ReadonlyMap<string, Row> = new Map<string, Row>([
  ...rows(
    READ_MAIL,
    `GMAIL_FETCH_EMAILS GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID GMAIL_FETCH_MESSAGE_BY_THREAD_ID GMAIL_GET_ATTACHMENT
     GMAIL_GET_AUTO_FORWARDING GMAIL_GET_CONTACTS GMAIL_GET_DRAFT GMAIL_GET_FILTER GMAIL_GET_LABEL GMAIL_GET_LANGUAGE_SETTINGS
     GMAIL_GET_PEOPLE GMAIL_GET_PROFILE GMAIL_GET_VACATION_SETTINGS GMAIL_LIST_CSE_IDENTITIES GMAIL_LIST_CSE_KEYPAIRS
     GMAIL_LIST_DRAFTS GMAIL_LIST_FILTERS GMAIL_LIST_FORWARDING_ADDRESSES GMAIL_LIST_HISTORY GMAIL_LIST_LABELS
     GMAIL_LIST_MESSAGES GMAIL_LIST_SEND_AS GMAIL_LIST_SMIME_INFO GMAIL_LIST_THREADS GMAIL_SEARCH_PEOPLE
     GMAIL_SETTINGS_GET_IMAP GMAIL_SETTINGS_GET_POP GMAIL_SETTINGS_SEND_AS_GET GMAIL_WHO_AM_I`,
  ),
  ...rows(SEND, "GMAIL_SEND_EMAIL GMAIL_REPLY_TO_THREAD GMAIL_FORWARD_MESSAGE GMAIL_UPDATE_VACATION_SETTINGS"),
  ...rows(OWN_MAIL, "GMAIL_CREATE_EMAIL_DRAFT GMAIL_UPDATE_DRAFT GMAIL_CREATE_LABEL GMAIL_PATCH_LABEL GMAIL_UPDATE_LABEL GMAIL_UNTRASH_MESSAGE GMAIL_UNTRASH_THREAD"),
  ...rows(relabel(OWN_MAIL), "GMAIL_ADD_LABEL_TO_EMAIL GMAIL_MODIFY_THREAD_LABELS"),
  ...rows(deny("Use mail_organize_plan and mail_organize_apply for changes to many messages, so Kartik sees the count and can undo it."), "GMAIL_BATCH_MODIFY_MESSAGES"),
  ...rows(COMMIT_MAIL, "GMAIL_UPDATE_CONTACT GMAIL_UPDATE_LANGUAGE_SETTINGS"),
  ["GMAIL_CREATE_FILTER", createFilter],
  ...rows(
    NEVER_DELETE,
    "GMAIL_DELETE_MESSAGE GMAIL_DELETE_THREAD GMAIL_BATCH_DELETE_MESSAGES GMAIL_MOVE_TO_TRASH GMAIL_MOVE_THREAD_TO_TRASH GMAIL_DELETE_DRAFT GMAIL_DELETE_LABEL GMAIL_REMOVE_LABEL GMAIL_DELETE_FILTER",
  ),
  ...rows(deny("Peril does not write messages into the mailbox. Send or draft instead."), "GMAIL_IMPORT_MESSAGE GMAIL_INSERT_MESSAGE"),
  ...rows(deny("A draft can change after Kartik approves it. Send with GMAIL_SEND_EMAIL or GMAIL_REPLY_TO_THREAD and the full text."), "GMAIL_SEND_DRAFT"),
  ...rows(IDENTITY, "GMAIL_UPDATE_SEND_AS GMAIL_PATCH_SEND_AS GMAIL_UPDATE_IMAP_SETTINGS GMAIL_UPDATE_POP_SETTINGS"),
  ...rows(deny("Stopping the mailbox watch would stop new-mail alerts."), "GMAIL_STOP_WATCH"),

  ...rows(
    READ_CAL,
    `GOOGLECALENDAR_ACL_GET GOOGLECALENDAR_ACL_LIST GOOGLECALENDAR_CALENDAR_LIST_GET GOOGLECALENDAR_COLORS_GET
     GOOGLECALENDAR_EVENTS_GET GOOGLECALENDAR_EVENTS_INSTANCES GOOGLECALENDAR_EVENTS_LIST GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS
     GOOGLECALENDAR_FIND_EVENT GOOGLECALENDAR_GET_CALENDAR GOOGLECALENDAR_GET_CALENDAR_PROFILE GOOGLECALENDAR_GET_CURRENT_DATE_TIME
     GOOGLECALENDAR_GET_CURRENT_USER GOOGLECALENDAR_LIST_BUILDINGS GOOGLECALENDAR_LIST_CALENDARS GOOGLECALENDAR_LIST_CALENDAR_RESOURCES
     GOOGLECALENDAR_LIST_SETTINGS GOOGLECALENDAR_SETTINGS_GET GOOGLECALENDAR_SETTINGS_LIST GOOGLECALENDAR_SYNC_EVENTS`,
  ),
  ...rows(FREEBUSY, "GOOGLECALENDAR_FIND_FREE_SLOTS GOOGLECALENDAR_FREE_BUSY_QUERY"),
  ...rows(newEvent, "GOOGLECALENDAR_CREATE_EVENT GOOGLECALENDAR_QUICK_ADD"),
  ...rows(
    COMMIT_CAL,
    `GOOGLECALENDAR_UPDATE_EVENT GOOGLECALENDAR_PATCH_EVENT GOOGLECALENDAR_EVENTS_MOVE GOOGLECALENDAR_EVENTS_IMPORT
     GOOGLECALENDAR_CREATE_CALENDAR GOOGLECALENDAR_DUPLICATE_CALENDAR GOOGLECALENDAR_PATCH_CALENDAR GOOGLECALENDAR_CALENDARS_UPDATE
     GOOGLECALENDAR_CALENDAR_LIST_INSERT GOOGLECALENDAR_CALENDAR_LIST_PATCH GOOGLECALENDAR_CALENDAR_LIST_UPDATE`,
  ),
  ...rows(REMOVE_CAL, "GOOGLECALENDAR_DELETE_EVENT GOOGLECALENDAR_REMOVE_ATTENDEE"),
  ...rows(
    SHARING,
    "GOOGLECALENDAR_CLEAR_CALENDAR GOOGLECALENDAR_CALENDARS_DELETE GOOGLECALENDAR_CALENDAR_LIST_DELETE GOOGLECALENDAR_ACL_INSERT GOOGLECALENDAR_ACL_UPDATE GOOGLECALENDAR_ACL_PATCH GOOGLECALENDAR_ACL_DELETE",
  ),
  ...rows(BATCHED, "GOOGLECALENDAR_BATCH_EVENTS"),
  ...rows(PUSH, "GOOGLECALENDAR_ACL_WATCH GOOGLECALENDAR_CALENDAR_LIST_WATCH GOOGLECALENDAR_EVENTS_WATCH GOOGLECALENDAR_SETTINGS_WATCH GOOGLECALENDAR_CHANNELS_STOP"),

  ...rows(
    READ_CAL,
    `GOOGLEMEET_GET_CONFERENCE_RECORD_BY_NAME GOOGLEMEET_GET_MEET GOOGLEMEET_GET_MEMBER GOOGLEMEET_GET_PARTICIPANT
     GOOGLEMEET_GET_PARTICIPANT_SESSION GOOGLEMEET_GET_RECORDING GOOGLEMEET_GET_RECORDINGS_BY_CONFERENCE_RECORD_ID
     GOOGLEMEET_GET_SMART_NOTE GOOGLEMEET_GET_TRANSCRIPT GOOGLEMEET_GET_TRANSCRIPTS_BY_CONFERENCE_RECORD_ID
     GOOGLEMEET_GET_TRANSCRIPT_ENTRY GOOGLEMEET_LIST_CONFERENCE_RECORDS GOOGLEMEET_LIST_MEMBERS GOOGLEMEET_LIST_PARTICIPANTS
     GOOGLEMEET_LIST_PARTICIPANT_SESSIONS GOOGLEMEET_LIST_RECORDINGS GOOGLEMEET_LIST_SMART_NOTES GOOGLEMEET_LIST_TRANSCRIPT_ENTRIES`,
  ),
  ...rows(OWN_CAL, "GOOGLEMEET_CREATE_MEET"),
  ...rows(
    COMMIT_CAL,
    "GOOGLEMEET_UPDATE_SPACE GOOGLEMEET_CREATE_MEMBER GOOGLEMEET_UPDATE_MEMBER GOOGLEMEET_DELETE_MEMBER GOOGLEMEET_BATCH_UPDATE_MEMBERS GOOGLEMEET_END_ACTIVE_CONFERENCE",
  ),
]);

/** The rule for one call. `slug` is uppercase and belongs to a toolkit in GOOGLE_TOOLKITS. */
export function googleRuleFor(slug: string, args: unknown): GoogleRule {
  const row = GOOGLE_RULES.get(slug);
  if (!row) return deny(`${slug} is not in Peril's table of allowed Google tools yet. Tell Kartik it needs a row before Peril can use it.`);
  if (typeof row !== "function") return row;
  return row(typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {});
}
