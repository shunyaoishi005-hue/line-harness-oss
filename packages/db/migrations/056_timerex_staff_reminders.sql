-- Reminders for the staff member who runs the interview (not the guest).
-- staff_friend_ids: comma-separated friends.id that receive the LINE reminder (1 hour before).
-- staff_chat_user_ids: comma-separated Google Chat user ids ("users/123..." or "123...") mentioned in the thread.
ALTER TABLE timerex_webhook_configs ADD COLUMN staff_friend_ids TEXT;
ALTER TABLE timerex_webhook_configs ADD COLUMN staff_chat_user_ids TEXT;

CREATE TABLE IF NOT EXISTS timerex_staff_reminders (
  id            TEXT PRIMARY KEY,
  booking_id    TEXT NOT NULL REFERENCES timerex_bookings(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('staff_day_before','staff_morning','staff_hour_before','staff_minutes_before')),
  scheduled_at  TEXT NOT NULL,
  sent_at       TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','failed_permanent','cancelled')),
  retry_count   INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE(booking_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_timerex_staff_reminders_status_scheduled
  ON timerex_staff_reminders(status, scheduled_at);
