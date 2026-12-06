// Text-message helpers with no Worker dependencies, so the tests can run them in Node:
// phone numbers, message wording, reading Mary's replies, and Twilio's request signature.

/**
 * A US phone number in E.164 form ("+15551234567"), or null if it isn't one.
 * Accepts the ways people type them: "(555) 123-4567", "555.123.4567", "1 555 123 4567".
 * @param {string | null | undefined} s
 * @returns {string | null}
 */
export function normalizeUsNumber(s) {
	if (!s) return null;
	const digits = String(s).replace(/\D/g, "");
	if (digits.length === 10 && /^[2-9]/.test(digits)) return `+1${digits}`;
	if (digits.length === 11 && digits.startsWith("1") && /^1[2-9]/.test(digits)) return `+${digits}`;
	return null;
}

/** "+15551234567" → "(555) 123-4567" for the admin page. */
export function prettyNumber(e164) {
	const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 ?? "");
	return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 ?? "");
}

export const DEFAULT_TEXTS = {
	first: "Hi Mary, it's time for your {dose}. Please reply OK when you've taken them. Love, Gary",
	again: "Mary, just checking: have you taken your {dose}? Reply OK when you have. Love, Gary",
	thanks: "Thank you, Mary! Love, Gary",
};

/**
 * Fills {dose} ("morning pills") and {time} ("8 in the morning") into a message.
 * @param {string} template
 * @param {{ dose: string, time: string }} words
 */
export function fillText(template, words) {
	return template.replace(/\{dose\}/gi, words.dose).replace(/\{time\}/gi, words.time).trim();
}

// Twilio's built-in keywords. It answers these itself; we only take note.
const STOP_WORDS = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "optout", "revoke"]);
const START_WORDS = new Set(["start", "unstop"]);
const HELP_WORDS = new Set(["help", "info"]);

const YES =
	/\b(ok|okay|okey|okie|k|kk|yes|yep|yup|yeah|yea|ya|y|done|did|took|taken|taking|sure|alright|all right|finished|got it)\b/;
// Anything that sounds like "not yet" or a question isn't a confirmation, even with "ok" in it.
const NOT = /\b(no|nope|not|didn'?t|didnt|haven'?t|havent|can'?t|cant|won'?t|wont|later|where|what|which|why|how|when|who|help)\b|\?/;
const YES_EMOJI = /👍|✅|✔|👌|☑/u;
// Phones turn a tapped reaction into a text: 'Liked "Hi Mary…"', 'Loved “…”', "👍 to “…”".
const REACTION = /^(liked|loved|emphasized|reacted 👍 to|👍 to)\s/i;

/**
 * What a text from Mary means.
 * @param {string} body
 * @returns {"yes" | "stop" | "start" | "help" | "other"}
 */
export function classifyReply(body) {
	const raw = String(body ?? "").trim();
	const word = raw.toLowerCase().replace(/[^a-z]/g, "");
	if (STOP_WORDS.has(word)) return "stop";
	if (START_WORDS.has(word)) return "start";
	if (HELP_WORDS.has(word)) return "help";
	if (REACTION.test(raw)) return /^(disliked|questioned)/i.test(raw) ? "other" : "yes";
	const text = raw.toLowerCase().replace(/[’‘]/g, "'");
	if (NOT.test(text)) return "other";
	if (YES.test(text) || YES_EMOJI.test(raw)) return "yes";
	return "other";
}

/**
 * Twilio's X-Twilio-Signature: base64 HMAC-SHA1, keyed with the auth token, of the full URL
 * followed by every POST parameter's name and value, sorted by name.
 * @param {string} authToken
 * @param {string} url
 * @param {Array<[string, string]>} params
 * @returns {Promise<string>}
 */
export async function twilioSignature(authToken, url, params) {
	const sorted = [...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const data = url + sorted.map(([k, v]) => k + v).join("");
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey("raw", enc.encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
	let bin = "";
	for (const b of mac) bin += String.fromCharCode(b);
	return btoa(bin);
}

/** Escapes text for a TwiML reply. */
export function xmlEscape(s) {
	return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}
