-- Text-message reminders through Twilio.

-- When each dose's texts went out (the first at the dose time, the second at "remind again").
ALTER TABLE dose_log ADD COLUMN sms_sent_at INTEGER;
ALTER TABLE dose_log ADD COLUMN sms_again_at INTEGER;

-- Every text sent or received, for the admin page and the dry run.
CREATE TABLE sms_log (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	direction TEXT NOT NULL,           -- out | in
	number TEXT NOT NULL,              -- the other end: Mary's (or the test) number
	body TEXT NOT NULL,
	dose_id TEXT,                      -- the dose it was about, if any
	result TEXT NOT NULL,              -- out: sent | failed;  in: confirmed | already | nothing_due | other | stop | start | help | unknown_sender
	detail TEXT                        -- Twilio message id or error
);
CREATE INDEX sms_log_at ON sms_log (at);
