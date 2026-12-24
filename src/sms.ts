// Medication reminders by text message, through Twilio or through a spare Android phone.
//
// Two ways to send ("sms_provider"):
//  - "twilio": a Twilio number (needs carrier registration, which Twilio may refuse for
//    one person texting family).
//  - "phone": a spare Android phone with its own SIM, running SMS Gateway for Android
//    (sms-gate.app) in Cloud mode. The Worker asks its cloud API to send, and the app
//    posts Mary's replies to /sms/phone/<secret>. To carriers it's an ordinary phone.
//
// The dose watcher texts Mary at the dose time and again at "remind again" while the dose is
// unconfirmed. When she texts back OK (or yes, done, 👍…), the dose counts as confirmed, the
// same as tapping "I took them" on the kiosk. Anything else she texts is passed on to Gary.
// Mary never gets an error back: if a text can't go out, Gary is alerted instead.
//
// Secrets (GitHub → Worker): TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN.
// Settings (admin page, D1): sms_on, sms_to (Mary), sms_test_to, sms_from (the Twilio number),
// sms_text_first / sms_text_again / sms_text_thanks.

import type { Env } from "./env";
import { getSettings, setSetting } from "./db";
import { decrypt, encrypt, safeEqual } from "./crypto";
import { sendAlert } from "./alerts";
import type { DoseRow } from "./doses";
import { DEFAULT_TEXTS, classifyReply, fillText, normalizeUsNumber, twilioSignature, xmlEscape } from "./smstext.js";
import { doseWords, localParts, timeWords } from "../public/app/shared/words.js";

const MIN = 60_000;
const API = "https://api.twilio.com/2010-04-01";
export const INBOUND_PATH = "/sms/twilio";
export const PHONE_PATH = "/sms/phone";
const GATE = "https://api.sms-gate.app/3rdparty/v1";

export type Provider = "twilio" | "phone";

export interface SmsConfig {
	provider: Provider;
	phone_seen_at: number | null; // last check-in from the phone's app
	credentials: boolean; // Twilio secrets are on the Worker, or the phone is connected
	on: boolean;
	to: string | null; // Mary
	test_to: string | null; // where test doses text instead, for the dry run
	from: string | null; // the Twilio number
	texts: { first: string; again: string; thanks: string };
}

export function smsConfigFrom(env: Env, s: Record<string, string>): SmsConfig {
	const provider: Provider = s.sms_provider === "phone" ? "phone" : "twilio";
	return {
		provider,
		phone_seen_at: Math.max(Number(s.phone_seen_at) || 0, Number(s.gateway_seen_at) || 0) || null,
		credentials: provider === "phone" ? Boolean(s.phone_login && s.phone_hook) : Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN),
		on: s.sms_on === "1",
		to: s.sms_to || null,
		test_to: s.sms_test_to || null,
		from: s.sms_from || null,
		texts: {
			first: s.sms_text_first ?? DEFAULT_TEXTS.first,
			again: s.sms_text_again ?? DEFAULT_TEXTS.again,
			thanks: s.sms_text_thanks ?? DEFAULT_TEXTS.thanks,
		},
	};
}

export async function smsConfig(env: Env): Promise<SmsConfig> {
	return smsConfigFrom(env, await getSettings(env));
}

/** Ready to text: switched on, connected (and for Twilio, a number chosen), with Mary's number. */
function ready(cfg: SmsConfig): boolean {
	return cfg.on && cfg.credentials && (cfg.provider === "phone" || Boolean(cfg.from)) && Boolean(cfg.to);
}

/** The number a dose's texts go to: test doses use the test number when one is set. */
function recipient(cfg: SmsConfig, d: Pick<DoseRow, "dose">): string | null {
	return d.dose === "test" ? cfg.test_to || cfg.to : cfg.to;
}

function auth(env: Env): string {
	return `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`;
}

async function twilio(env: Env, path: string, form?: Record<string, string>): Promise<{ status: number; body: any }> {
	const res = await fetch(`${API}/Accounts/${env.TWILIO_ACCOUNT_SID}${path}`, {
		method: form ? "POST" : "GET",
		headers: { Authorization: auth(env), ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
		body: form ? new URLSearchParams(form) : undefined,
	});
	return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function logSms(
	env: Env,
	direction: "out" | "in",
	number: string,
	body: string,
	doseId: string | null,
	result: string,
	detail: string | null,
): Promise<void> {
	await env.DB.prepare("INSERT INTO sms_log (at, direction, number, body, dose_id, result, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
		.bind(Date.now(), direction, number, body, doseId, result, detail)
		.run();
}

export type SendResult = { ok: true; sid: string } | { ok: false; code: number | null; error: string };

/** Sends one text and logs it. Never throws. */
export async function sendSms(env: Env, cfg: SmsConfig, to: string, body: string, doseId: string | null): Promise<SendResult> {
	let result: SendResult;
	if (cfg.provider === "phone") result = await sendByPhone(env, to, body);
	else if (!cfg.credentials) result = { ok: false, code: null, error: "Twilio isn't connected (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN secrets are missing)" };
	else if (!cfg.from) result = { ok: false, code: null, error: "No Twilio number yet. Click Connect Twilio in the admin page." };
	else {
		try {
			const r = await twilio(env, "/Messages.json", { To: to, From: cfg.from, Body: body });
			result =
				r.status < 300 && r.body?.sid
					? { ok: true, sid: r.body.sid }
					: { ok: false, code: r.body?.code ?? null, error: r.body?.message ?? `Twilio answered ${r.status}` };
		} catch (e) {
			result = { ok: false, code: null, error: String(e) };
		}
	}
	const okResult = cfg.provider === "phone" ? "queued" : "sent";
	await logSms(env, "out", to, body, doseId, result.ok ? okResult : "failed", result.ok ? result.sid : `${result.code ?? ""} ${result.error}`.trim());
	return result;
}

/** The phone gateway's login, kept encrypted in D1 as "username:password". */
async function phoneLogin(env: Env): Promise<string | null> {
	const sealed = (await getSettings(env)).phone_login;
	if (!sealed) return null;
	try {
		return await decrypt(env.TOKEN_ENCRYPTION_KEY, sealed);
	} catch {
		return null;
	}
}

async function gate(login: string, method: string, path: string, json?: unknown): Promise<{ status: number; body: any }> {
	const res = await fetch(`${GATE}${path}`, {
		method,
		headers: { Authorization: `Basic ${btoa(login)}`, ...(json ? { "Content-Type": "application/json" } : {}) },
		body: json ? JSON.stringify(json) : undefined,
	});
	return { status: res.status, body: await res.json().catch(() => ({})) };
}

/** Asks the phone (through the gateway's cloud) to send one text. A text the phone can't send within 20 minutes is dropped, never sent stale. */
async function sendByPhone(env: Env, to: string, body: string): Promise<SendResult> {
	const login = await phoneLogin(env);
	if (!login) return { ok: false, code: null, error: "The phone isn't connected. Click Connect phone in the admin page." };
	try {
		const r = await gate(login, "POST", "/messages", { textMessage: { text: body }, phoneNumbers: [to], ttl: 1200, withDeliveryReport: true });
		if (r.status === 401 || r.status === 403) return { ok: false, code: 401, error: "The phone gateway didn't accept the username and password. Connect the phone again." };
		if (r.status >= 300) return { ok: false, code: r.status, error: r.body?.message ?? `The phone gateway answered ${r.status}` };
		return { ok: true, sid: String(r.body?.id ?? "") };
	} catch (e) {
		return { ok: false, code: null, error: String(e) };
	}
}

/**
 * When the text phone last checked in with the gateway's cloud (it does at least every 15
 * minutes while the app's service runs). For the watchdog.
 */
export async function gatewayDevices(env: Env): Promise<{ ok: true; lastSeen: number | null } | { ok: false; auth: boolean; error: string }> {
	const login = await phoneLogin(env);
	if (!login) return { ok: false, auth: true, error: "the phone isn't connected in the admin page" };
	try {
		const r = await gate(login, "GET", "/devices");
		if (r.status === 401 || r.status === 403) return { ok: false, auth: true, error: "the gateway no longer accepts the phone's username and password. Connect the phone again in the admin page." };
		if (r.status >= 300) return { ok: false, auth: false, error: `the gateway answered ${r.status}` };
		const seen = (Array.isArray(r.body) ? r.body : [])
			.map((d: { lastSeen?: string }) => Date.parse(d.lastSeen ?? ""))
			.filter((n: number) => Number.isFinite(n));
		return { ok: true, lastSeen: seen.length ? Math.max(...seen) : null };
	} catch (e) {
		return { ok: false, auth: false, error: String(e) };
	}
}

/** Plain-language reason a text didn't go out, for Gary's alert. */
function explainFailure(r: Extract<SendResult, { ok: false }>): string {
	switch (r.code) {
		case 21610:
			return "Mary's phone has turned these texts off (someone texted STOP). Have her text START to the reminder number to turn them back on.";
		case 30034:
		case 30032:
			return "The reminder number isn't approved for texting yet (the A2P registration is still pending).";
		case 21211:
		case 21614:
			return "Mary's number in the admin page doesn't look like a mobile number that can get texts.";
		case 20003:
			return "Twilio didn't accept the account SID or auth token. Check the TWILIO_ secrets in GitHub.";
		default:
			return r.error;
	}
}

function words(env: Env, d: DoseRow) {
	const p = localParts(d.due_at, env.TIMEZONE);
	return { dose: doseWords(d.dose), time: timeWords(p.h, p.mi) };
}

/**
 * Called every minute by the dose watcher: texts Mary when a dose comes due, and again at
 * "remind again" if it's still unconfirmed. A text more than 20 minutes late isn't sent
 * (for example right after texting is switched on), so she never gets a stale reminder.
 */
export async function textDueDoses(env: Env, now: number): Promise<void> {
	const cfg = await smsConfig(env);
	if (!ready(cfg)) return;
	const late = 20 * MIN;
	const open = "confirmed_at IS NULL AND skipped_at IS NULL";
	const { results } = await env.DB.prepare(
		`SELECT *, 'first' AS which FROM dose_log WHERE sms_sent_at IS NULL AND ${open} AND due_at <= ? AND due_at > ?
		 UNION ALL
		 SELECT *, 'again' AS which FROM dose_log WHERE sms_again_at IS NULL AND ${open} AND remind_again_at <= ? AND remind_again_at > ?`,
	)
		.bind(now, now - late, now, now - late)
		.all<DoseRow & { which: "first" | "again" }>();

	for (const d of results) {
		const col = d.which === "first" ? "sms_sent_at" : "sms_again_at";
		// Claim it first so an overlapping cron run can't text twice.
		const claim = await env.DB.prepare(`UPDATE dose_log SET ${col} = ? WHERE id = ? AND ${col} IS NULL`).bind(now, d.id).run();
		if (!claim.meta.changes) continue;
		const to = recipient(cfg, d);
		if (!to) continue;
		const body = fillText(d.which === "first" ? cfg.texts.first : cfg.texts.again, words(env, d));
		if (!body) continue; // Gary blanked the second text: don't send one
		// A failure is only logged (with the reason); Gary hears about it if the whole cycle fails.
		const r = await sendSms(env, cfg, to, body, d.id);
		if (!r.ok) await env.DB.prepare("UPDATE sms_log SET detail = ? WHERE id = (SELECT MAX(id) FROM sms_log WHERE dose_id = ?)").bind(explainFailure(r), d.id).run();
	}
}

/** The dose a reply from this number is about: the latest open one that has come due today. */
async function doseForReply(env: Env, cfg: SmsConfig, from: string, now: number): Promise<DoseRow | null> {
	const isMary = from === cfg.to;
	const isTest = from === (cfg.test_to || cfg.to);
	const kinds = [isMary ? "real" : null, isTest ? "test" : null].filter(Boolean);
	if (!kinds.length) return null;
	const doseFilter =
		kinds.length === 2 ? "1 = 1" : kinds[0] === "test" ? "dose = 'test'" : "dose != 'test'";
	return env.DB.prepare(
		`SELECT * FROM dose_log
		 WHERE ${doseFilter} AND confirmed_at IS NULL AND skipped_at IS NULL
		   AND due_at <= ? AND due_at > ?
		 ORDER BY due_at DESC LIMIT 1`,
	)
		.bind(now + 5 * MIN, now - 8 * 60 * MIN)
		.first<DoseRow>();
}

/** Was a dose confirmed in the last three hours, by any means? (So a second "OK" isn't passed on as news.) */
async function recentlyConfirmed(env: Env, from: string, cfg: SmsConfig, now: number): Promise<boolean> {
	const filter = from === cfg.to ? "1 = 1" : "dose = 'test'";
	const row = await env.DB.prepare(`SELECT 1 FROM dose_log WHERE ${filter} AND confirmed_at > ? LIMIT 1`)
		.bind(now - 3 * 60 * MIN)
		.first();
	return Boolean(row);
}

const twiml = (message?: string) =>
	new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${message ? `<Message>${xmlEscape(message)}</Message>` : ""}</Response>`, {
		headers: { "Content-Type": "text/xml" },
	});

type Confirm = (env: Env, id: string, at: number, source: "sms", now: number) => Promise<{ ok: boolean }>;

/**
 * Twilio calls this when a text arrives at the reminder number. The request is checked
 * against Twilio's signature, so nobody else can confirm a dose by calling this address.
 */
export async function handleInbound(env: Env, req: Request, confirm: Confirm): Promise<Response> {
	if (!env.TWILIO_AUTH_TOKEN) return new Response("not configured", { status: 503 });
	const text = await req.text();
	const params = [...new URLSearchParams(text).entries()];
	const expected = await twilioSignature(env.TWILIO_AUTH_TOKEN, req.url, params);
	const given = req.headers.get("X-Twilio-Signature") ?? "";
	if (!timingSafeEqual(given, expected)) return new Response("bad signature", { status: 403 });

	const form = new URLSearchParams(text);
	const from = normalizeUsNumber(form.get("From")) ?? form.get("From") ?? "";
	const reply = await inbound(env, from, (form.get("Body") ?? "").slice(0, 1000), confirm);
	return twiml(reply ?? undefined);
}

/**
 * The phone gateway posts here (sms:received, sms:failed). The address carries a random
 * secret only this Worker and the gateway know, so nobody else can confirm a dose.
 */
export async function handlePhone(env: Env, key: string, req: Request, confirm: Confirm): Promise<Response> {
	const want = (await getSettings(env)).phone_hook;
	if (!want || !safeEqual(key, want)) return new Response("not found", { status: 404 });
	const ev = (await req.json().catch(() => null)) as { event?: string; payload?: Record<string, any> } | null;
	const p = ev?.payload ?? {};
	// Any event proves the phone's app is alive and reaching us.
	await setSetting(env, "phone_seen_at", String(Date.now()));
	if (ev?.event === "sms:received") {
		const from = normalizeUsNumber(p.sender ?? p.phoneNumber) ?? String(p.sender ?? p.phoneNumber ?? "");
		const reply = await inbound(env, from, String(p.message ?? "").slice(0, 1000), confirm);
		if (reply) {
			const cfg = await smsConfig(env);
			await sendSms(env, cfg, from, reply, null);
		}
	} else if (ev?.event === "sms:sent" || ev?.event === "sms:delivered" || ev?.event === "sms:failed") {
		// The phone reports what happened to a text it was asked to send. Gary is only alerted
		// if a whole reminder cycle fails (checkTextCycles).
		const id = String(p.messageId ?? p.id ?? "");
		if (id) {
			const failed = ev.event === "sms:failed";
			await env.DB.prepare(
				`UPDATE sms_log SET result = ?, detail = CASE WHEN ? THEN ? ELSE detail END
				 WHERE direction = 'out' AND detail = ? AND result IN ('queued', 'delivered', 'failed')`,
			)
				.bind(failed ? "failed" : "delivered", failed ? 1 : 0, `phone: ${p.reason ?? "couldn't send"}`, id)
				.run();
		}
	}
	return new Response("ok");
}

/** Handles one text from Mary (or the test number). Returns the reply to send back, if any. */
async function inbound(env: Env, from: string, body: string, confirm: Confirm): Promise<string | null> {
	const now = Date.now();
	const cfg = await smsConfig(env);

	const known = from && (from === cfg.to || from === (cfg.test_to || cfg.to));
	if (!known) {
		// On Gary's own phone every text he gets arrives here: other people's texts are his
		// business, not the kiosk's. Drop them without storing or forwarding anything.
		if (cfg.provider === "phone") return null;
		await logSms(env, "in", from, body, null, "unknown_sender", null);
		await sendAlert(env, "sms_reply", `Someone other than Mary texted the reminder number (${from}): "${body}"`);
		return null;
	}
	const who = from === cfg.to ? "Mary" : "The test number";
	const kind = classifyReply(body);

	if (kind === "stop") {
		await logSms(env, "in", from, body, null, "stop", null);
		if (cfg.provider === "phone") {
			// No carrier opt-out on an ordinary phone: honour it ourselves.
			if (from === cfg.to) await setSetting(env, "sms_on", "0");
			await sendAlert(env, "sms_failed", `${who} texted "${body}", so reminder texts are now switched off. Turn them back on in the admin page if that was a mistake.`);
			return null;
		}
		await sendAlert(env, "sms_failed", `${who} texted "${body}", so Twilio has turned the reminder texts off for that phone. Texting START to the reminder number turns them back on.`);
		return null; // Twilio sends its own confirmation
	}
	if (kind === "start" || kind === "help") {
		await logSms(env, "in", from, body, null, kind, null);
		if (kind === "start") await sendAlert(env, "sms_reply", `${who} texted START: reminder texts are on again for that phone.`);
		return null;
	}

	const dose = await doseForReply(env, cfg, from, now);
	if (kind === "yes" && dose) {
		await confirm(env, dose.id, now, "sms", now);
		await logSms(env, "in", from, body, dose.id, "confirmed", null);
		const thanks = cfg.texts.thanks.trim();
		if (thanks && cfg.provider === "twilio") await logSms(env, "out", from, thanks, dose.id, "sent", "reply");
		return thanks || null; // the phone route sends (and logs) it through sendSms
	}
	if (kind === "yes" && (await recentlyConfirmed(env, from, cfg, now))) {
		await logSms(env, "in", from, body, null, "already", null);
		return null;
	}
	// Anything else (a question, "not yet", or an OK with nothing due) goes to Gary to judge.
	await logSms(env, "in", from, body, dose?.id ?? null, kind === "yes" ? "nothing_due" : "other", null);
	const about = dose ? ` It wasn't counted as taking her ${doseWords(dose.dose)}.` : "";
	await sendAlert(env, "sms_reply", `${who} texted: "${body}"${about}`);
	return null;
}

function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/**
 * "Connect Twilio" in the admin page: checks the secrets, finds the Twilio number (the only
 * one on the account, or the one already chosen), and points its incoming texts at this
 * Worker, so Gary never has to paste a webhook address into Twilio.
 */
export async function connectTwilio(env: Env): Promise<{ ok: boolean; message: string; numbers?: string[] }> {
	if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
		return { ok: false, message: "The Twilio secrets aren't on the Worker yet. Add TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in GitHub, then run the Deploy workflow." };
	}
	const acct = await twilio(env, ".json");
	if (acct.status === 401 || acct.status === 404) {
		return { ok: false, message: "Twilio didn't accept the Account SID and Auth Token. Copy them again from the Twilio Console's home page into the GitHub secrets, then run Deploy." };
	}
	if (acct.status >= 300) return { ok: false, message: `Twilio answered ${acct.status}: ${acct.body?.message ?? ""}` };

	const list = await twilio(env, "/IncomingPhoneNumbers.json?PageSize=50");
	const numbers: { sid: string; phone_number: string }[] = list.body?.incoming_phone_numbers ?? [];
	if (!numbers.length) return { ok: false, message: "Your Twilio account has no phone number yet. Buy one first (step 3 of the guide)." };
	const cfg = await smsConfig(env);
	const chosen = numbers.find((n) => n.phone_number === cfg.from) ?? (numbers.length === 1 ? numbers[0] : null);
	if (!chosen) {
		return { ok: false, message: "Your Twilio account has more than one number. Type the one for Mary's reminders in the Twilio number box and click Connect Twilio again.", numbers: numbers.map((n) => n.phone_number) };
	}
	const hook = new URL(INBOUND_PATH, env.PUBLIC_URL).href;
	const upd = await twilio(env, `/IncomingPhoneNumbers/${chosen.sid}.json`, { SmsUrl: hook, SmsMethod: "POST" });
	if (upd.status >= 300) return { ok: false, message: `Couldn't set the number's incoming-text address: ${upd.body?.message ?? upd.status}` };

	// A number inside a Messaging Service (the A2P registration puts it in one) takes its
	// incoming-text setting from the service, so set it there too.
	const svcRes = await fetch("https://messaging.twilio.com/v1/Services?PageSize=50", { headers: { Authorization: auth(env) } });
	const services: { sid: string }[] = svcRes.ok ? ((await svcRes.json()) as any).services ?? [] : [];
	for (const s of services) {
		const pn = await fetch(`https://messaging.twilio.com/v1/Services/${s.sid}/PhoneNumbers?PageSize=50`, { headers: { Authorization: auth(env) } });
		const inPool = pn.ok && (((await pn.json()) as any).phone_numbers ?? []).some((p: { sid: string }) => p.sid === chosen.sid);
		if (!inPool) continue;
		await fetch(`https://messaging.twilio.com/v1/Services/${s.sid}`, {
			method: "POST",
			headers: { Authorization: auth(env), "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ InboundRequestUrl: hook, InboundMethod: "POST", UseInboundWebhookOnNumber: "true" }),
		});
	}
	await setSetting(env, "sms_from", chosen.phone_number);
	return { ok: true, message: `Connected. Texts will come from ${chosen.phone_number}, and replies come back to the kiosk.` };
}

/**
 * "Connect phone" in the admin page: checks the gateway login from the app's Home tab, points
 * the phone's incoming texts and failed sends at this Worker, and keeps the login encrypted.
 */
export async function connectPhone(env: Env, username: string, password: string): Promise<{ ok: boolean; message: string }> {
	username = username.trim();
	password = password.trim();
	if (!username || !password) return { ok: false, message: "Type the Username and Password shown on the app's Home tab (under Cloud server)." };
	const login = `${username}:${password}`;
	let list;
	try {
		list = await gate(login, "GET", "/webhooks");
	} catch (e) {
		return { ok: false, message: `Couldn't reach the phone gateway: ${e}` };
	}
	if (list.status === 401 || list.status === 403) return { ok: false, message: "The phone gateway didn't accept that username and password. Check them on the app's Home tab and try again." };
	if (list.status >= 300) return { ok: false, message: `The phone gateway answered ${list.status}.` };

	const settings = await getSettings(env);
	const key = settings.phone_hook || [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
	const hook = new URL(`${PHONE_PATH}/${key}`, env.PUBLIC_URL).href;
	const base = new URL(PHONE_PATH, env.PUBLIC_URL).href;
	// Replace any earlier registrations of ours, so each text arrives once.
	for (const w of (Array.isArray(list.body) ? list.body : []) as { id: string; url: string }[]) {
		if (w.url?.startsWith(base)) await gate(login, "DELETE", `/webhooks/${encodeURIComponent(w.id)}`);
	}
	for (const event of ["sms:received", "sms:sent", "sms:failed", "system:ping"]) {
		const r = await gate(login, "POST", "/webhooks", { url: hook, event });
		if (r.status >= 300) return { ok: false, message: `Couldn't set up ${event === "sms:received" ? "replies" : "failure alerts"} on the phone gateway: ${r.body?.message ?? r.status}` };
	}
	await setSetting(env, "phone_login", await encrypt(env.TOKEN_ENCRYPTION_KEY, login));
	await setSetting(env, "phone_hook", key);
	await setSetting(env, "sms_provider", "phone");
	return { ok: true, message: "Connected. Reminder texts now go out from your Android phone, and Mary's replies come back here." };
}

const CYCLE_GRACE = 25 * MIN; // longer than the phone's 20-minute send window

/**
 * Gary is told only when a whole reminder cycle failed: none of the texts for a dose
 * (the one at the dose time and the follow-up) went out, and the dose still isn't confirmed.
 * Single failures are only logged. Runs every minute; each dose is reported once.
 */
export async function checkTextCycles(env: Env, now: number): Promise<void> {
	const cfg = await smsConfig(env);
	if (!cfg.on || !cfg.to) return;
	const followUp = Boolean(cfg.texts.again.trim());
	const end = followUp ? "remind_again_at" : "due_at";
	const { results } = await env.DB.prepare(
		`SELECT * FROM dose_log
		 WHERE sms_sent_at IS NOT NULL AND confirmed_at IS NULL AND skipped_at IS NULL
		   AND ${end} + ? <= ? AND ${end} + ? > ?`,
	)
		.bind(CYCLE_GRACE, now, CYCLE_GRACE + 3 * 60 * MIN, now)
		.all<DoseRow>();
	for (const d of results) {
		const row = await env.DB.prepare(
			`SELECT
			   SUM(CASE WHEN result IN ('sent', 'delivered') THEN 1 ELSE 0 END) AS ok,
			   SUM(CASE WHEN result = 'cycle_failed' THEN 1 ELSE 0 END) AS told
			 FROM sms_log WHERE dose_id = ? AND direction = 'out'`,
		)
			.bind(d.id)
			.first<{ ok: number | null; told: number | null }>();
		if ((row?.told ?? 0) > 0) continue;
		// Twilio "sent" means accepted; the phone's texts count once the phone says they went.
		const ok = cfg.provider === "phone"
			? (await env.DB.prepare(`SELECT 1 FROM sms_log WHERE dose_id = ? AND direction = 'out' AND result = 'delivered' LIMIT 1`).bind(d.id).first())
			: (row?.ok ?? 0) > 0;
		if (ok) continue;
		const to = recipient(cfg, d) ?? "";
		await logSms(env, "out", to, "", d.id, "cycle_failed", null);
		const test = d.dose === "test" ? "[TEST] " : "";
		const where = cfg.provider === "phone" ? "Check that your phone is on, has signal, and SMS Gateway says the service is running." : "See Recent texts in the admin page for the reason.";
		await sendAlert(env, "sms_failed", `${test}None of Mary's reminder texts for her ${doseWords(d.dose)} went out. ${where}`);
	}
}

/** Recent texts for the admin page. */
export async function recentTexts(env: Env) {
	const { results } = await env.DB.prepare("SELECT * FROM sms_log ORDER BY at DESC LIMIT 30").all();
	return results;
}

export { normalizeUsNumber };
