// The watchdog: catches the quiet failures, where something is "up" but not doing its job.
//
//  - The kiosk checks in but its frame shows no photos (it reports what it shows with each
//    heartbeat; see `diag` in public/app/app.js).
//  - The text phone (SMS Gateway on the Galaxy) stops checking in with the gateway's cloud,
//    so reminder texts would sit unsent. Checked every 10 minutes through the cloud API.
//  - A daily all-clear to Gary's phone. If it doesn't arrive, the Worker or the alerts are
//    down, which no alert can report by itself.
//
// Each problem alerts once when it has lasted long enough, and once more when it clears.

import type { Env } from "./env";
import { deleteSetting, getSetting, getSettings, setSetting } from "./db";
import { sendAlert, type AlertKind } from "./alerts";
import { gatewayDevices, smsConfigFrom } from "./sms";
import { addDays, doseWords, isNight, localParts, zonedToUtc } from "../public/app/shared/words.js";

const MIN = 60_000;
/** The frame shows a new photo every few seconds, so this long without one is a fault. */
export const PHOTOS_STUCK_AFTER = 20 * MIN;
/** The phone app asks the cloud for work at least every 15 minutes. */
export const PHONE_QUIET_AFTER = 45 * MIN;
const PHONE_CHECK_EVERY = 10 * MIN;
const OFFLINE_AFTER = 15 * MIN; // the kiosk's own offline alert covers longer silences
export const DEFAULT_DAILY_CHECK = "09:00";

type Watch = { since: number; alerted?: boolean };

/**
 * Keeps track of one problem. `problem` is the alert text while it's happening, or null when
 * all is well. Alerts once after it has lasted `after`, and says so again when it clears.
 */
export async function watch(
	env: Env,
	name: string,
	problem: string | null,
	now: number,
	o: { after: number; kind: AlertKind; cleared: string; clearedKind: AlertKind },
): Promise<void> {
	const key = `watch_${name}`;
	const raw = await getSetting(env, key);
	let state: Watch | null = null;
	try {
		state = raw ? (JSON.parse(raw) as Watch) : null;
	} catch {
		state = null;
	}
	if (!problem) {
		if (state) await deleteSetting(env, key);
		if (state?.alerted) await sendAlert(env, o.clearedKind, o.cleared);
		return;
	}
	if (!state) {
		state = { since: now };
		await setSetting(env, key, JSON.stringify(state));
	}
	if (!state.alerted && now - state.since >= o.after) {
		await setSetting(env, key, JSON.stringify({ ...state, alerted: true }));
		await sendAlert(env, o.kind, problem);
	}
}

/** What the kiosk last said about its photos. Fields from public/app/app.js `diag`. */
export type KioskDiag = {
	screen?: string;
	listed?: number;
	shown?: number;
	failed?: number;
	last_shown?: number;
	last_error?: string;
	list_error?: string;
	started?: number;
	token?: boolean;
};

/** When the night screen last ended (or 0 if the night screen is off). */
function lastNightEnd(now: number, tz: string, s: Record<string, string>): number {
	if (s.night_on === "0") return 0;
	const end = s.night_end ?? "07:00";
	const today = localParts(now, tz).date;
	const t = zonedToUtc(today, end, tz);
	return t <= now ? t : zonedToUtc(addDays(today, -1), end, tz);
}

function nightNow(now: number, tz: string, s: Record<string, string>): boolean {
	if (s.night_on === "0") return false;
	const p = localParts(now, tz);
	return isNight(p.h, p.mi, s.night_start ?? "21:00", s.night_end ?? "07:00");
}

/**
 * Why the kiosk isn't showing photos, or null if it is (or shouldn't be: night, no photos
 * yet, offline, or a kiosk too old to report).
 */
export function photoProblem(
	now: number,
	tz: string,
	s: Record<string, string>,
	beat: { last_seen: number; diag: string } | null,
	photoCount: number,
): { problem: string | null; since: number } {
	const none = { problem: null, since: 0 };
	if (!beat || now - beat.last_seen > OFFLINE_AFTER || photoCount === 0) return none;
	let d: KioskDiag;
	try {
		d = beat.diag ? (JSON.parse(beat.diag) as KioskDiag) : {};
	} catch {
		return none;
	}
	if (!d.started) return none; // a kiosk version without the report
	if (d.screen === "night" || nightNow(now, tz, s)) return none;
	const since = Math.max(d.last_shown ?? 0, d.started, lastNightEnd(now, tz, s));
	if (now - since < PHOTOS_STUCK_AFTER) return { problem: null, since };
	const mins = Math.round((now - since) / MIN);
	let why = "";
	if (d.token === false) why = " It has lost its key: open the setup link on the tablet again.";
	else if (d.list_error) why = ` It couldn't get the photo list (${clean(d.list_error)}).`;
	else if (!d.listed) why = " It has no photos on it, though the admin page has some.";
	else if (d.failed) why = ` ${d.failed} photos wouldn't load (latest: ${clean(d.last_error)}).`;
	return {
		problem: `Mary's kiosk is on and checking in, but hasn't shown a photo for ${mins} minutes.${why} Reloading Fully Kiosk on the tablet often fixes it.`,
		since,
	};
}

/** Drops the timestamp the kiosk puts in front of its error notes. */
function clean(s: string | undefined): string {
	return String(s ?? "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, "").slice(0, 120) || "no reason given";
}

async function checkPhotos(env: Env, now: number, s: Record<string, string>): Promise<void> {
	const beat = await env.DB.prepare("SELECT last_seen, diag FROM heartbeat ORDER BY last_seen DESC LIMIT 1").first<{
		last_seen: number;
		diag: string;
	}>();
	const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM photos").first<{ n: number }>())?.n ?? 0;
	const { problem } = photoProblem(now, env.TIMEZONE, s, beat, count);
	await watch(env, "photos", problem, now, {
		after: 0, // photoProblem already waited PHOTOS_STUCK_AFTER
		kind: "kiosk_stuck",
		cleared: "Mary's kiosk is showing photos again.",
		clearedKind: "kiosk_ok",
	});
}

/** Asks the gateway's cloud when the text phone last checked in. Every 10 minutes. */
async function checkPhone(env: Env, now: number, s: Record<string, string>): Promise<void> {
	const cfg = smsConfigFrom(env, s);
	const watching = cfg.provider === "phone" && cfg.credentials && cfg.on;
	if (!watching) {
		for (const k of ["watch_phone", "watch_gateway"]) if (s[k]) await deleteSetting(env, k);
		return;
	}
	if (now - (Number(s.phone_check_at) || 0) < PHONE_CHECK_EVERY - 30_000) return;
	await setSetting(env, "phone_check_at", String(now));

	const r = await gatewayDevices(env);
	if (!r.ok) {
		// Can't ask: say so only if it lasts an hour (their cloud has short hiccups).
		await watch(env, "gateway", `Can't check on the text phone: ${r.error}`, now, {
			after: r.auth ? 0 : 60 * MIN,
			kind: "sms_failed",
			cleared: "The texting service is answering again.",
			clearedKind: "sms_ok",
		});
		return;
	}
	await watch(env, "gateway", null, now, { after: 0, kind: "sms_failed", cleared: "The texting service is answering again.", clearedKind: "sms_ok" });
	await setSetting(env, "gateway_seen_at", String(r.lastSeen ?? 0));
	const quiet = r.lastSeen ? now - r.lastSeen : Infinity;
	const problem =
		quiet > PHONE_QUIET_AFTER
			? `The text phone (the Galaxy) hasn't checked in ${r.lastSeen ? `since ${clock(env, r.lastSeen)}` : "at all"}, so Mary's reminder texts can't go out. Check that it's on, on Wi-Fi, and that SMS Gateway says the service is running. Restarting the phone usually fixes it.`
			: null;
	await watch(env, "phone", problem, now, {
		after: 0,
		kind: "sms_failed",
		cleared: "The text phone is checking in again, so reminder texts can go out.",
		clearedKind: "sms_ok",
	});
}

function clock(env: Env, ms: number): string {
	const p = localParts(ms, env.TIMEZONE);
	const today = localParts(Date.now(), env.TIMEZONE).date;
	const time = new Date(ms).toLocaleTimeString("en-US", { timeZone: env.TIMEZONE, hour: "numeric", minute: "2-digit" });
	return p.date === today ? time : `${new Date(ms).toLocaleDateString("en-US", { timeZone: env.TIMEZONE, weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

function ago(now: number, ms: number): string {
	const m = Math.round((now - ms) / MIN);
	if (m < 2) return "just now";
	if (m < 90) return `${m} min ago`;
	return `${Math.round(m / 60)} hours ago`;
}

/** The morning all-clear (or not-clear). Its absence is the alarm for a dead Worker or alert channel. */
export async function dailyCheck(env: Env, now: number, s: Record<string, string>): Promise<string> {
	const lines: string[] = [];
	let bad = 0;

	const beat = await env.DB.prepare("SELECT last_seen, diag FROM heartbeat ORDER BY last_seen DESC LIMIT 1").first<{ last_seen: number; diag: string }>();
	const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM photos").first<{ n: number }>())?.n ?? 0;
	if (!beat) lines.push("Kiosk: not set up.");
	else if (now - beat.last_seen > OFFLINE_AFTER) {
		bad++;
		lines.push(`Kiosk: ✗ last checked in ${ago(now, beat.last_seen)}.`);
	} else {
		const p = photoProblem(now, env.TIMEZONE, s, beat, count);
		let d: KioskDiag = {};
		try {
			d = JSON.parse(beat.diag || "{}");
		} catch {}
		if (p.problem) {
			bad++;
			lines.push("Kiosk: ✗ on, but not showing photos.");
		} else if (d.last_shown) lines.push(`Kiosk: ✓ showing photos (last one ${ago(now, d.last_shown)}).`);
		else lines.push("Kiosk: ✓ checking in.");
	}

	const cfg = smsConfigFrom(env, s);
	if (cfg.provider === "phone" && cfg.credentials && cfg.on) {
		const seen = Number(s.gateway_seen_at) || 0;
		if (s.watch_gateway) {
			bad++;
			lines.push("Text phone: ✗ can't reach the texting service.");
		} else if (!seen || now - seen > PHONE_QUIET_AFTER) {
			bad++;
			lines.push(`Text phone: ✗ last checked in ${seen ? ago(now, seen) : "never"}.`);
		} else lines.push(`Text phone: ✓ checked in ${ago(now, seen)}.`);
	} else lines.push("Reminder texts: off.");

	const yesterday = addDays(localParts(now, env.TIMEZONE).date, -1);
	const { results } = await env.DB.prepare(
		"SELECT dose, confirmed_at, skipped_at FROM dose_log WHERE date = ? AND dose != 'test' ORDER BY due_at",
	)
		.bind(yesterday)
		.all<{ dose: string; confirmed_at: number | null; skipped_at: number | null }>();
	if (results.length) {
		const done = results.filter((d) => d.confirmed_at).length;
		const missed = results.filter((d) => !d.confirmed_at && !d.skipped_at).map((d) => doseWords(d.dose));
		lines.push(`Yesterday: ${done} of ${results.length} doses confirmed${missed.length ? ` (not: ${missed.join(", ")})` : ""}.`);
	}

	const undelivered = (await env.DB.prepare("SELECT COUNT(*) AS n FROM alerts WHERE delivered = 0 AND at > ?").bind(now - 24 * 60 * MIN).first<{ n: number }>())?.n ?? 0;
	if (undelivered) lines.push(`Alerts: ${undelivered} in the last day didn't reach your phone. See the admin page.`);

	const head = bad ? "Something needs a look." : "All good.";
	return `${head}\n${lines.join("\n")}`;
}

async function maybeDailyCheck(env: Env, now: number, s: Record<string, string>): Promise<void> {
	const at = s.daily_check ?? DEFAULT_DAILY_CHECK;
	if (at === "off") return;
	const today = localParts(now, env.TIMEZONE).date;
	if (s.daily_check_sent === today) return;
	const due = zonedToUtc(today, at, env.TIMEZONE);
	// Within the hour after the set time, so a deploy or a missed minute doesn't skip a day,
	// and changing the time to earlier in the day doesn't send a late one.
	if (now < due || now > due + 60 * MIN) return;
	await setSetting(env, "daily_check_sent", today);
	await sendAlert(env, "daily", await dailyCheck(env, now, s));
}

/** Runs every minute from the cron. Each check is separate, so one failing doesn't stop the rest. */
export async function runWatchdog(env: Env, now: number): Promise<void> {
	const s = await getSettings(env);
	for (const [name, fn] of [
		["photos", checkPhotos],
		["phone", checkPhone],
		["daily", maybeDailyCheck],
	] as const) {
		try {
			await fn(env, now, s);
		} catch (e) {
			console.error(`watchdog ${name} failed`, e);
		}
	}
}
