import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import {
  chatMentions,
  computeStaffReminders,
  googleChatThreadUrl,
  processDueStaffReminders,
  renderStaffReminderBody,
  scheduleStaffRemindersForBooking,
  sweepUpcomingBookingsForStaffReminders,
  cancelStaffRemindersForBooking,
} from './timerex-staff-reminders';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

function wrapDb(database: DatabaseSyncType): D1Database {
  return {
    prepare(sql: string) {
      const build = (params: SQLInputValue[] = []) => ({
        bind: (...args: SQLInputValue[]) => build(args),
        async first() { return database.prepare(sql).get(...params) ?? null; },
        async all() { return { results: database.prepare(sql).all(...params), success: true, meta: {} }; },
        async run() {
          const r = database.prepare(sql).run(...params);
          return { results: [], success: true, meta: { changes: Number(r.changes) } };
        },
      });
      return build();
    },
  } as unknown as D1Database;
}

const migration = (name: string) =>
  readFileSync(new NodeURL(`../../../../packages/db/migrations/${name}`, import.meta.url), 'utf8').replace(/^﻿/, '');

describe('computeStaffReminders', () => {
  // 2026-12-04 13:00 JST
  const start = '2026-12-04T04:00:00.000Z';

  it('creates day-before 18:00, morning 08:00, 1-hour and 15-minutes-before reminders (JST)', () => {
    const out = computeStaffReminders(start, new Date('2026-12-01T00:00:00Z'));
    expect(out).toEqual([
      { kind: 'staff_day_before', scheduled_at: '2026-12-03T09:00:00.000Z' },
      { kind: 'staff_morning', scheduled_at: '2026-12-03T23:00:00.000Z' },
      { kind: 'staff_hour_before', scheduled_at: '2026-12-04T03:00:00.000Z' },
      { kind: 'staff_minutes_before', scheduled_at: '2026-12-04T03:45:00.000Z' },
    ]);
  });

  it('drops the morning reminder when the meeting starts within an hour of it', () => {
    // 08:30 JST
    const out = computeStaffReminders('2026-12-03T23:30:00.000Z', new Date('2026-12-01T00:00:00Z'));
    expect(out.map((r) => r.kind)).toEqual(['staff_day_before', 'staff_hour_before', 'staff_minutes_before']);
  });

  it('drops reminders already in the past', () => {
    const out = computeStaffReminders(start, new Date('2026-12-04T00:00:00Z'));
    expect(out.map((r) => r.kind)).toEqual(['staff_hour_before', 'staff_minutes_before']);
  });

  it('returns nothing for a missing or invalid start', () => {
    expect(computeStaffReminders(null)).toEqual([]);
    expect(computeStaffReminders('nope')).toEqual([]);
  });
});

describe('Google Chat helpers', () => {
  it('keeps key/token and adds the thread reply option', () => {
    const url = new URL(googleChatThreadUrl('https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t'));
    expect(url.searchParams.get('key')).toBe('k');
    expect(url.searchParams.get('token')).toBe('t');
    expect(url.searchParams.get('messageReplyOption')).toBe('REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
  });

  it('formats mentions from ids with or without the users/ prefix', () => {
    expect(chatMentions('users/111, 222')).toBe('<users/111> <users/222>');
    expect(chatMentions('')).toBe('');
    expect(chatMentions(null)).toBe('');
  });
});

describe('renderStaffReminderBody', () => {
  it('includes date, guest, company, Meet and comment', () => {
    const raw = JSON.stringify({
      event: {
        form: [
          { field_type: 'company_name', value: 'テスト設計事務所' },
          { field_type: 'guest_comment', value: '平日夜が空いています' },
        ],
      },
    });
    const body = renderStaffReminderBody('staff_day_before', {
      starts_at: '2026-12-04T04:00:00.000Z',
      ends_at: '2026-12-04T04:30:00.000Z',
      guest_name: '山本 太郎',
      meet_url: 'https://meet.google.com/abc-defg-hij',
      raw_payload: raw,
    });
    expect(body).toBe(
      [
        '【明日の面談】',
        '日時: 12/4(金) 13:00〜13:30',
        'お相手: 山本 太郎 さん（テスト設計事務所）',
        'Meet: https://meet.google.com/abc-defg-hij',
        'コメント: 平日夜が空いています',
      ].join('\n'),
    );
  });
});

describe('scheduling and sending', () => {
  let sqlite: DatabaseSyncType;
  let db: D1Database;
  let fetchMock: ReturnType<typeof vi.fn>;
  const push = vi.fn();

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE line_accounts (id TEXT PRIMARY KEY, channel_access_token TEXT NOT NULL);
      CREATE TABLE friends (id TEXT PRIMARY KEY, line_account_id TEXT, line_user_id TEXT, is_following INTEGER);
    `);
    sqlite.exec(migration('051_timerex_bookings.sql'));
    sqlite.exec(migration('056_timerex_staff_reminders.sql'));
    sqlite.exec(`
      INSERT INTO line_accounts VALUES ('acc', 'token-acc');
      INSERT INTO friends VALUES ('staff-1', 'acc', 'U-staff', 1);
      INSERT INTO friends VALUES ('staff-2', 'acc', 'U-unfollowed', 0);
      INSERT INTO timerex_webhook_configs (id, name, line_account_id, notify_webhook_url, staff_friend_ids, staff_chat_user_ids)
        VALUES ('cfg', 'test', 'acc', 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t', 'staff-1,staff-2', '999');
      INSERT INTO timerex_bookings (id, config_id, line_account_id, external_id, status, guest_name, starts_at, ends_at, meet_url, raw_payload)
        VALUES ('bk', 'cfg', 'acc', 'ext-1', 'booked', '山本 太郎', '2026-12-04T04:00:00.000Z', '2026-12-04T04:30:00.000Z', 'https://meet.google.com/x', '{}');
    `);
    db = wrapDb(sqlite);
    fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    push.mockReset();
    push.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  const reminders = () =>
    sqlite.prepare('SELECT kind, status, scheduled_at FROM timerex_staff_reminders ORDER BY scheduled_at').all();

  const run = (now: string) =>
    processDueStaffReminders(db, { now: new Date(now), makeLineClient: () => ({ pushMessage: push }) });
  const statusOf = (kind: string) =>
    sqlite.prepare('SELECT status, retry_count, last_error FROM timerex_staff_reminders WHERE kind = ?').get(kind) as {
      status: string;
      retry_count: number;
      last_error: string | null;
    };

  it('posts Chat reminders in the booking thread and sends LINE only one hour before', async () => {
    const t0 = new Date('2026-12-02T00:00:00Z');
    expect(await sweepUpcomingBookingsForStaffReminders(db, t0)).toBe(1);
    expect(await sweepUpcomingBookingsForStaffReminders(db, t0)).toBe(0);
    expect(reminders()).toHaveLength(4);

    // Day before 18:05 JST: Chat only
    expect(await run('2026-12-03T09:05:00Z')).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).searchParams.get('messageReplyOption')).toBe('REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
    const payload = JSON.parse(String(init.body));
    expect(payload.thread).toEqual({ threadKey: 'timerex-booking-bk' });
    expect(payload.text.startsWith('<users/999>\n【明日の面談】')).toBe(true);
    expect(push).not.toHaveBeenCalled();

    // Running again does not resend
    await run('2026-12-03T09:05:00Z');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Morning 08:05 JST: Chat only
    await run('2026-12-03T23:05:00Z');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(push).not.toHaveBeenCalled();

    // 1 hour before (12:00 JST): LINE only, to the following staff friend
    expect(await run('2026-12-04T03:00:00Z')).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0]).toBe('U-staff');
    expect(push.mock.calls[0][1][0].text.startsWith('【1時間後に面談です】')).toBe(true);

    // 15 minutes before: Chat only
    await run('2026-12-04T03:45:00Z');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(push).toHaveBeenCalledTimes(1);
    expect(new Set(reminders().map((r) => (r as { status: string }).status))).toEqual(new Set(['sent']));
  });

  it('retries a Chat reminder when the post fails', async () => {
    fetchMock.mockResolvedValue(new Response('bad', { status: 500 }));
    await scheduleStaffRemindersForBooking(db, 'bk', '2026-12-04T04:00:00.000Z', new Date('2026-12-02T00:00:00Z'));
    expect((await run('2026-12-03T09:05:00Z')).failed).toBe(1);
    expect(statusOf('staff_day_before')).toMatchObject({ status: 'failed', retry_count: 1 });
    expect(statusOf('staff_day_before').last_error).toContain('chat: Google Chat 500');
  });

  it('retries the LINE reminder when the push fails', async () => {
    push.mockRejectedValue(new Error('line down'));
    await scheduleStaffRemindersForBooking(db, 'bk', '2026-12-04T04:00:00.000Z', new Date('2026-12-04T02:00:00Z'));
    expect((await run('2026-12-04T03:00:00Z')).failed).toBe(1);
    expect(statusOf('staff_hour_before')).toMatchObject({ status: 'failed', retry_count: 1 });
  });

  it('skips stale reminders instead of sending them late', async () => {
    await scheduleStaffRemindersForBooking(db, 'bk', '2026-12-04T04:00:00.000Z', new Date('2026-12-02T00:00:00Z'));
    // 12/4 03:30Z: day-before is 18.5h late and morning 4.5h late (skipped); 1-hour LINE is 30 min late (sent)
    expect(await run('2026-12-04T03:30:00Z')).toEqual({ sent: 1, failed: 0, skipped: 2 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('cancels reminders whose channel is not configured', async () => {
    sqlite.exec(`UPDATE timerex_webhook_configs SET staff_chat_user_ids = NULL`);
    await scheduleStaffRemindersForBooking(db, 'bk', '2026-12-04T04:00:00.000Z', new Date('2026-12-02T00:00:00Z'));
    expect(await run('2026-12-03T09:05:00Z')).toEqual({ sent: 0, failed: 0, skipped: 1 });
    expect(statusOf('staff_day_before')).toMatchObject({ status: 'cancelled', last_error: 'no channel' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancels pending reminders and reschedules on a time change', async () => {
    await scheduleStaffRemindersForBooking(db, 'bk', '2026-12-04T04:00:00.000Z', new Date('2026-12-02T00:00:00Z'));
    await scheduleStaffRemindersForBooking(db, 'bk', '2026-12-05T04:00:00.000Z', new Date('2026-12-02T00:00:00Z'));
    expect(reminders().map((r) => (r as { scheduled_at: string }).scheduled_at)).toEqual([
      '2026-12-04T09:00:00.000Z',
      '2026-12-04T23:00:00.000Z',
      '2026-12-05T03:00:00.000Z',
      '2026-12-05T03:45:00.000Z',
    ]);
    await cancelStaffRemindersForBooking(db, 'bk');
    expect(new Set(reminders().map((r) => (r as { status: string }).status))).toEqual(new Set(['cancelled']));
  });

  it('does not sweep bookings of configs without staff targets', async () => {
    sqlite.exec(`UPDATE timerex_webhook_configs SET staff_friend_ids = NULL, staff_chat_user_ids = ''`);
    expect(await sweepUpcomingBookingsForStaffReminders(db, new Date('2026-12-02T00:00:00Z'))).toBe(0);
  });
});
