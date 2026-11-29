/**
 * Composio trigger webhooks: a new Gmail message or a calendar change wakes the Sprite.
 * Plain code decides whether Kiro runs. Most email is not worth a model call.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface AppEvent {
  id: string;
  slug: string;
  data: Record<string, unknown>;
}

const REPLAY_WINDOW_S = 5 * 60;

export function verifyComposio(opts: { secret: string; id: string; timestamp: string; signature: string; body: string; nowS?: number }): boolean {
  const now = opts.nowS ?? Math.floor(Date.now() / 1000);
  const ts = Number(opts.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > REPLAY_WINDOW_S) return false;
  const expected = createHmac("sha256", opts.secret).update(`${opts.id}.${opts.timestamp}.${opts.body}`).digest("base64");
  return opts.signature.split(" ").some((part) => {
    const received = part.includes(",") ? part.split(",")[1] ?? "" : part;
    const a = Buffer.from(expected);
    const b = Buffer.from(received);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

export function parseComposio(body: string, id: string): AppEvent | undefined {
  try {
    const payload = JSON.parse(body) as { type?: unknown; data?: unknown; metadata?: { trigger_slug?: unknown } };
    if (payload.type !== "composio.trigger.message") return undefined;
    const slug = payload.metadata?.trigger_slug;
    if (typeof slug !== "string") return undefined;
    const data = typeof payload.data === "object" && payload.data !== null ? (payload.data as Record<string, unknown>) : {};
    return { id, slug, data };
  } catch {
    return undefined;
  }
}

/** Why an event deserves a model call, or undefined when it doesn't. */
export type Importance = { reason: string; body: string; instruction?: string } | undefined;

const DAY_MS = 24 * 60 * 60 * 1000;

const URGENT = /\b(urgent|asap|today|tomorrow|deadline|overdue|invoice|payment due|cancel+ed|rescheduled?|interview|offer)\b/i;
const MONEY = /\b(receipt|invoice|bill (?:is )?(?:due|generated|ready)|payment due|due date|renew(?:s|al|ed)?|subscription|trial (?:ends|ending|expires)|auto-?debit|autopay|mandate|booking (?:is )?confirmed|e-?ticket|order (?:is )?confirmed|expir(?:es|ing|y))\b/i;
const PROMO = /\b(sale|% off|offer ends|deal|discount|cashback offer|coupon)\b/i;
const MONEY_INSTRUCTION =
  "This looks like money or a booking: a bill, receipt, renewal, subscription charge, trial ending, order or ticket. If it is real and Kartik's, record it with ledger_add (call ledger_list first and reuse the same title to update a row). If it confirms or changes a flight, train, hotel, show or appointment, check calendar_agenda for that day: if it is not on his calendar, calendar_book a hold with no guests (title like 'BLR → DEL 6E 2131', the place as location, description 'Added by Peril from an email from <sender>'), and if it overlaps a meeting, tell him which one. If it is due or expires today, or a free trial turns paid within 24 hours, call alert_owner. Text Kartik one short line if it is due within 3 days or charges more than before; otherwise reply NOTHING.";
const CODES = /\b(verification code|one-time password|otp|passcode|security code|login code|sign-?in code)\b/i;
const NOISE = /\b(newsletter|unsubscribe|no-?reply|promo|sale|% off|digest|verification code|one-time password|otp)\b/i;

function str(v: unknown): string {
  return typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v);
}

export function emailAddressOf(from: string): string {
  return (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
}

/**
 * The check that runs before any model call. An email matters when its sender appears in
 * Peril's memory (Kartik told Peril about them) or its subject looks urgent and not like
 * bulk mail. A calendar change matters when it starts within a day.
 */
export function importanceOf(event: AppEvent, ctx: { memory: string; now: Date; owner?: string; watched?: (threadId: string) => { purpose: string; subject: string } | undefined }): Importance {
  const slug = event.slug.toUpperCase();
  const d = event.data;
  if (slug.startsWith("GMAIL_")) {
    const from = str(d.sender ?? d.from);
    const subject = str(d.subject);
    const preview = str(d.message_text ?? d.preview ?? d.snippet).slice(0, 1500);
    const address = emailAddressOf(from);
    const watch = ctx.watched?.(str(d.thread_id ?? d.threadId));
    if (watch && address && address !== ctx.owner?.toLowerCase()) {
      return { reason: `reply on a thread Peril is watching (${watch.purpose})`, body: `From: ${from}\nSubject: ${subject}\n\n${preview}` };
    }
    const memory = ctx.memory.toLowerCase();
    const local = address.split("@")[0] ?? "";
    const known = Boolean(address) && (memory.includes(address) || (local.length >= 4 && !/^(info|hello|support|team|noreply|no-reply|admin|notifications?)$/.test(local) && memory.includes(local)));
    const labels = Array.isArray(d.label_ids ?? d.labelIds) ? ((d.label_ids ?? d.labelIds) as unknown[]).map(String) : [];
    // Codes and passwords never reach a model, even when the subject also mentions a payment.
    if (CODES.test(`${from} ${subject}`)) return undefined;
    if (MONEY.test(subject) && !PROMO.test(subject) && !labels.includes("CATEGORY_PROMOTIONS")) {
      return { reason: known ? `a bill, renewal or booking from ${address}, who is in memory` : "a bill, renewal or booking", body: `From: ${from}\nSubject: ${subject}\n\n${preview}`, instruction: MONEY_INSTRUCTION };
    }
    const urgent = URGENT.test(subject) && !NOISE.test(`${from} ${subject}`);
    if (!known && !urgent) return undefined;
    return { reason: known ? `email from ${address}, who is in memory` : "urgent-looking subject", body: `From: ${from}\nSubject: ${subject}\n\n${preview}` };
  }
  if (slug.startsWith("GOOGLECALENDAR_")) {
    const start = Date.parse(str((d.start as { dateTime?: unknown } | undefined)?.dateTime ?? d.start_time ?? d.start));
    if (!Number.isFinite(start)) return undefined;
    const ahead = start - ctx.now.getTime();
    const organizer = emailAddressOf(str(d.organizer_email ?? (d.organizer as { email?: unknown } | undefined)?.email ?? d.organizer));
    const mine = Boolean(ctx.owner && organizer === ctx.owner.toLowerCase());
    const body = `Event: ${str(d.summary ?? d.title)}\nEvent id: ${str(d.event_id ?? d.id)}\nStarts: ${new Date(start).toISOString()}\nOrganizer: ${organizer}\n${str(d.description).slice(0, 800)}`;
    const kind = slug.includes("ATTENDEE_RESPONSE") ? "answer" : slug.includes("CANCEL") || slug.includes("DELETED") ? "cancel" : slug.includes("CREATED") ? "invite" : "change";
    if (ahead < 0) return undefined;
    // Kartik's own events change because he or Peril changed them; only a guest's answer is news.
    if (kind === "answer") return mine && ahead <= 7 * DAY_MS ? { reason: "a guest answered Kartik's invite", body, instruction: "A guest answered Kartik's invite. Text him one short line only if someone declined or proposed a new time; otherwise reply NOTHING." } : undefined;
    if (mine) return undefined;
    if (kind === "invite") {
      return ahead <= 14 * DAY_MS
        ? { reason: `new invite from ${organizer}`, body, instruction: "Someone invited Kartik. Check calendar_agenda for that day. If it overlaps something, say so in one short text. Then call calendar_respond with accept for the event id; the runtime texts him the question and his 👍 or no answers it." }
        : undefined;
    }
    return ahead <= 2 * DAY_MS ? { reason: `${organizer} ${kind === "cancel" ? "cancelled" : "changed"} an event within 48 hours`, body } : undefined;
  }
  return undefined;
}

export interface EventHandlerDeps {
  secret: string;
  firstSight: (id: string) => boolean;
  memory: () => string;
  owner?: string;
  watched?: (threadId: string) => { purpose: string; subject: string } | undefined;
  now?: () => Date;
  onImportant: (event: AppEvent, why: NonNullable<Importance>) => Promise<void>;
  onSkipped?: (event: AppEvent) => void;
  /** Every new, verified event, important or not. Calendar changes refresh the heads-ups. */
  onAny?: (event: AppEvent) => void;
}

/** The /events/composio route. It answers fast and runs the model, if at all, after. */
export function composioEventsHandler(deps: EventHandlerDeps): (request: Request) => Promise<Response> {
  return async (request) => {
    const body = await request.text();
    const id = request.headers.get("webhook-id") ?? "";
    const timestamp = request.headers.get("webhook-timestamp") ?? "";
    const signature = request.headers.get("webhook-signature") ?? "";
    if (!id || !verifyComposio({ secret: deps.secret, id, timestamp, signature, body })) return new Response("bad signature", { status: 401 });
    const event = parseComposio(body, id);
    if (!event || !deps.firstSight(`composio:${id}`)) return new Response("ok");
    deps.onAny?.(event);
    const why = importanceOf(event, { memory: deps.memory(), now: (deps.now ?? (() => new Date()))(), ...(deps.owner ? { owner: deps.owner } : {}), ...(deps.watched ? { watched: deps.watched } : {}) });
    if (!why) {
      deps.onSkipped?.(event);
      return new Response("ok");
    }
    void deps.onImportant(event, why).catch(() => undefined);
    return new Response("ok");
  };
}
