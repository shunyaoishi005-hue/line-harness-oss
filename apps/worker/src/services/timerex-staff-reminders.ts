import { LineClient } from '@line-crm/line-sdk';

/**
 * Reminders for the staff member who runs a TimeRex interview.
 *
 * - Google Chat: every booking gets its own thread (threadKey = booking id).
 *   The booking notice is the first post; the day-before, morning and
 *   15-minutes-before reminders are replies that mention the configured staff.
 * - LINE: the configured staff friends get a single push one hour before.
 *
 * Independent of whether the guest was linked to a LINE friend.
 */

export type TimerexStaffReminderKind =
  | 'staff_day_before'
  | 'staff_morning'
  | 'staff_hour_before'
  | 'staff_minutes_before';

/** Which channel delivers each reminder. */
const CHAT_KINDS: ReadonlySet<TimerexStaffReminderKind> = new Set([
  'staff_day_before',
  'staff_morning',
  'staff_minutes_before',
]);
const LINE_KINDS: ReadonlySet<TimerexStaffReminderKind> = new Set(['staff_hour_before']);

export interface ComputedStaffReminder {
  kind: TimerexStaffReminderKind;
  scheduled_at: string;
}

const JST_OFFSET_MS = 9 * 3600_000;
const MAX_RETRY = 3;
const MINUTES_BEFORE = 15;
const HOUR_BEFORE_MS = 60 * 60_000;
/** Skip the morning reminder when the meeting is this close to it. */
const MORNING_MIN_GAP_MS = 60 * 60_000;
/** Do not send reminders whose time has long passed (e.g. after downtime). */
const STALE_AFTER_MS = 3 * 3600_000;
/** Bookings this far ahead get their reminders created by the cron sweep. */
const SWEEP_HORIZON_MS = 4 * 24 * 3600_000;

function atJstHourOnDay(startMs: number, daysBefore: number, hourJst: number): Date {
  const startJst = new Date(startMs + JST_OFFSET_MS);
  return new Date(
    Date.UTC(
      startJst.getUTCFullYear(),
      startJst.getUTCMonth(),
      startJst.getUTCDate() - daysBefore,
      hourJst - 9,
      0,
      0,
    ),
  );
}

export function computeStaffReminders(
  startsAtUtc: string | null,
  now: Date = new Date(),
): ComputedStaffReminder[] {
  if (!startsAtUtc) return [];
  const startMs = new Date(startsAtUtc).getTime();
  if (!Number.isFinite(startMs)) return [];
  const nowMs = now.getTime();
  const out: ComputedStaffReminder[] = [];

  const dayBefore = atJstHourOnDay(startMs, 1, 18);
  if (dayBefore.getTime() > nowMs) {
    out.push({ kind: 'staff_day_before', scheduled_at: dayBefore.toISOString() });
  }

  const morning = atJstHourOnDay(startMs, 0, 8);
  if (morning.getTime() > nowMs && startMs - morning.getTime() >= MORNING_MIN_GAP_MS) {
    out.push({ kind: 'staff_morning', scheduled_at: morning.toISOString() });
  }

  const hourBefore = new Date(startMs - HOUR_BEFORE_MS);
  if (hourBefore.getTime() > nowMs) {
    out.push({ kind: 'staff_hour_before', scheduled_at: hourBefore.toISOString() });
  }

  const minutesBefore = new Date(startMs - MINUTES_BEFORE * 60_000);
  if (minutesBefore.getTime() > nowMs) {
    out.push({ kind: 'staff_minutes_before', scheduled_at: minutesBefore.toISOString() });
  }

  return out;
}

/** (Re)create the pending staff reminders of a booking. Sent ones are kept. */
export async function scheduleStaffRemindersForBooking(
  db: D1Database,
  bookingId: string,
  startsAtUtc: string | null,
  now: Date = new Date(),
): Promise<void> {
  await db
    .prepare(`DELETE FROM timerex_staff_reminders WHERE booking_id = ? AND status IN ('pending','failed')`)
    .bind(bookingId)
    .run();
  for (const reminder of computeStaffReminders(startsAtUtc, now)) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO timerex_staff_reminders
           (id, booking_id, kind, scheduled_at, status, retry_count)
         VALUES (?, ?, ?, ?, 'pending', 0)`,
      )
      .bind(crypto.randomUUID(), bookingId, reminder.kind, reminder.scheduled_at)
      .run();
  }
}

export async function cancelStaffRemindersForBooking(db: D1Database, bookingId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE timerex_staff_reminders
          SET status = 'cancelled'
        WHERE booking_id = ? AND status IN ('pending','failed')`,
    )
    .bind(bookingId)
    .run();
}

/**
 * Safety net: create staff reminders for upcoming bookings that have none
 * (bookings made before this feature, or a webhook that failed midway).
 */
export async function sweepUpcomingBookingsForStaffReminders(
  db: D1Database,
  now: Date = new Date(),
): Promise<number> {
  const nowIso = now.toISOString();
  const horizonIso = new Date(now.getTime() + SWEEP_HORIZON_MS).toISOString();
  const rows = await db
    .prepare(
      `SELECT b.id, b.starts_at
         FROM timerex_bookings b
         INNER JOIN timerex_webhook_configs c ON c.id = b.config_id
        WHERE b.status = 'booked'
          AND b.starts_at > ?
          AND b.starts_at <= ?
          AND (COALESCE(c.staff_friend_ids, '') <> '' OR COALESCE(c.staff_chat_user_ids, '') <> '')
          AND NOT EXISTS (SELECT 1 FROM timerex_staff_reminders r WHERE r.booking_id = b.id)
        LIMIT 50`,
    )
    .bind(nowIso, horizonIso)
    .all<{ id: string; starts_at: string }>();
  let scheduled = 0;
  for (const row of rows.results ?? []) {
    await scheduleStaffRemindersForBooking(db, row.id, row.starts_at, now);
    scheduled++;
  }
  return scheduled;
}

// ---------- Google Chat ----------

export function isGoogleChatWebhook(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname === 'chat.googleapis.com';
  } catch {
    return false;
  }
}

export function googleChatThreadUrl(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  url.searchParams.set('messageReplyOption', 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
  return url.toString();
}

export function bookingThreadKey(bookingId: string): string {
  return `timerex-booking-${bookingId}`;
}

export function parseIdList(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** "users/123", "123" -> "<users/123>". "all" -> "<users/all>". */
export function chatMentions(staffChatUserIds: string | null | undefined): string {
  return parseIdList(staffChatUserIds)
    .map((id) => (id.startsWith('users/') ? id : `users/${id}`))
    .map((id) => `<${id}>`)
    .join(' ');
}

export async function postToBookingThread(
  webhookUrl: string,
  bookingId: string,
  text: string,
): Promise<void> {
  const res = await fetch(googleChatThreadUrl(webhookUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ text, thread: { threadKey: bookingThreadKey(bookingId) } }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google Chat ${res.status}: ${body.slice(0, 200)}`);
  }
}

// ---------- message text ----------

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

function jstParts(utcIso: string): { md: string; wd: string; hm: string } {
  const jst = new Date(new Date(utcIso).getTime() + JST_OFFSET_MS);
  const mm = String(jst.getUTCMonth() + 1);
  const dd = String(jst.getUTCDate());
  const hh = String(jst.getUTCHours()).padStart(2, '0');
  const mi = String(jst.getUTCMinutes()).padStart(2, '0');
  return { md: `${mm}/${dd}`, wd: WEEKDAYS[jst.getUTCDay()], hm: `${hh}:${mi}` };
}

export function formatStaffDateRange(startsAt: string, endsAt: string | null): string {
  const s = jstParts(startsAt);
  const end = endsAt && Number.isFinite(new Date(endsAt).getTime()) ? jstParts(endsAt) : null;
  const tail = end ? (end.md === s.md ? `〜${end.hm}` : `〜${end.md} ${end.hm}`) : '';
  return `${s.md}(${s.wd}) ${s.hm}${tail}`;
}

export interface StaffReminderBooking {
  starts_at: string;
  ends_at: string | null;
  guest_name: string | null;
  meet_url: string | null;
  raw_payload: string | null;
}

function formValue(rawPayload: string | null, fieldTypes: string[]): string | null {
  if (!rawPayload) return null;
  try {
    const form = (JSON.parse(rawPayload) as { event?: { form?: unknown } })?.event?.form;
    if (!Array.isArray(form)) return null;
    for (const item of form) {
      if (!item || typeof item !== 'object') continue;
      const { field_type, value } = item as { field_type?: unknown; value?: unknown };
      if (typeof field_type === 'string' && fieldTypes.includes(field_type) && typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
  } catch {
    // raw payload is not JSON: no extra details
  }
  return null;
}

const HEADINGS: Record<TimerexStaffReminderKind, string> = {
  staff_day_before: '【明日の面談】',
  staff_morning: '【本日の面談】',
  staff_hour_before: '【1時間後に面談です】',
  staff_minutes_before: `【まもなく面談（${MINUTES_BEFORE}分前）】`,
};

export function renderStaffReminderBody(kind: TimerexStaffReminderKind, booking: StaffReminderBooking): string {
  const company = formValue(booking.raw_payload, ['company_name']);
  const comment = formValue(booking.raw_payload, ['guest_comment', 'comment']);
  const name = booking.guest_name ? `${booking.guest_name} さん` : 'お名前未取得';
  const lines = [
    HEADINGS[kind],
    `日時: ${formatStaffDateRange(booking.starts_at, booking.ends_at)}`,
    `お相手: ${name}${company ? `（${company}）` : ''}`,
    `Meet: ${booking.meet_url ?? 'TimeRexの予定をご確認ください'}`,
  ];
  if (comment) lines.push(`コメント: ${comment.length > 120 ? `${comment.slice(0, 120)}…` : comment}`);
  return lines.join('\n');
}

// ---------- sending ----------

interface DueStaffReminderRow extends StaffReminderBooking {
  id: string;
  booking_id: string;
  kind: TimerexStaffReminderKind;
  retry_count: number;
  scheduled_at: string;
  line_account_id: string;
  notify_webhook_url: string | null;
  staff_friend_ids: string | null;
  staff_chat_user_ids: string | null;
  channel_access_token: string;
}

export async function processDueStaffReminders(
  db: D1Database,
  params: { now: Date; makeLineClient?: (token: string) => Pick<LineClient, 'pushMessage'> },
): Promise<{ sent: number; failed: number; skipped: number }> {
  const nowIso = params.now.toISOString();
  const makeClient = params.makeLineClient ?? ((token: string) => new LineClient(token));
  const due = await db
    .prepare(
      `SELECT r.id, r.booking_id, r.kind, r.retry_count, r.scheduled_at,
              b.starts_at, b.ends_at, b.guest_name, b.meet_url, b.raw_payload, b.line_account_id,
              c.notify_webhook_url, c.staff_friend_ids, c.staff_chat_user_ids,
              la.channel_access_token
         FROM timerex_staff_reminders r
         INNER JOIN timerex_bookings b ON b.id = r.booking_id
         INNER JOIN timerex_webhook_configs c ON c.id = b.config_id
         INNER JOIN line_accounts la ON la.id = b.line_account_id
        WHERE r.status IN ('pending','failed')
          AND r.scheduled_at <= ?
          AND b.status = 'booked'
          AND b.starts_at > ?
        LIMIT 50`,
    )
    .bind(nowIso, nowIso)
    .all<DueStaffReminderRow>();

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of due.results ?? []) {
    if (params.now.getTime() - new Date(row.scheduled_at).getTime() > STALE_AFTER_MS) {
      await db
        .prepare(`UPDATE timerex_staff_reminders SET status = 'cancelled', last_error = 'stale' WHERE id = ?`)
        .bind(row.id)
        .run();
      skipped++;
      continue;
    }

    const claim = await db
      .prepare(
        `UPDATE timerex_staff_reminders
            SET retry_count = retry_count + 1
          WHERE id = ? AND retry_count = ? AND status IN ('pending','failed')`,
      )
      .bind(row.id, row.retry_count)
      .run();
    if ((claim.meta?.changes ?? 0) === 0) continue;

    const body = renderStaffReminderBody(row.kind, row);
    const errors: string[] = [];
    let delivered = 0;

    // Google Chat thread reply with mention
    let attempted = 0;
    if (
      CHAT_KINDS.has(row.kind) &&
      isGoogleChatWebhook(row.notify_webhook_url) &&
      parseIdList(row.staff_chat_user_ids).length > 0
    ) {
      attempted++;
      try {
        await postToBookingThread(
          row.notify_webhook_url!,
          row.booking_id,
          `${chatMentions(row.staff_chat_user_ids)}\n${body}`,
        );
        delivered++;
      } catch (error) {
        errors.push(`chat: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // LINE push to staff friends
    const friendIds = LINE_KINDS.has(row.kind) ? parseIdList(row.staff_friend_ids) : [];
    if (friendIds.length > 0) {
      attempted++;
      const friends = await db
        .prepare(
          `SELECT id, line_user_id FROM friends
            WHERE line_account_id = ? AND is_following = 1
              AND id IN (${friendIds.map(() => '?').join(',')})`,
        )
        .bind(row.line_account_id, ...friendIds)
        .all<{ id: string; line_user_id: string }>();
      const client = makeClient(row.channel_access_token);
      for (const friend of friends.results ?? []) {
        try {
          await client.pushMessage(friend.line_user_id, [{ type: 'text', text: body }]);
          delivered++;
        } catch (error) {
          errors.push(`line ${friend.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if ((friends.results ?? []).length === 0) errors.push('line: no following staff friend');
    }

    if (attempted === 0) {
      // This reminder's channel is not configured for this config.
      await db
        .prepare(`UPDATE timerex_staff_reminders SET status = 'cancelled', last_error = 'no channel' WHERE id = ?`)
        .bind(row.id)
        .run();
      skipped++;
      continue;
    }

    if (delivered > 0) {
      // At least one channel reached the staff: do not resend (would duplicate the others).
      await db
        .prepare(`UPDATE timerex_staff_reminders SET status = 'sent', sent_at = ?, last_error = ? WHERE id = ?`)
        .bind(nowIso, errors.length ? errors.join(' / ').slice(0, 500) : null, row.id)
        .run();
      sent++;
    } else {
      const status = row.retry_count + 1 >= MAX_RETRY ? 'failed_permanent' : 'failed';
      await db
        .prepare(`UPDATE timerex_staff_reminders SET status = ?, last_error = ? WHERE id = ?`)
        .bind(status, (errors.join(' / ') || 'unknown error').slice(0, 500), row.id)
        .run();
      failed++;
    }
  }

  return { sent, failed, skipped };
}
