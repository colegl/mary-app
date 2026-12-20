-- What the kiosk last reported about its photos (JSON), so the admin page can show why
-- the frame is empty without anyone having to look at the tablet.
ALTER TABLE heartbeat ADD COLUMN diag TEXT NOT NULL DEFAULT '';
