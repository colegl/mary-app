import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyReply, fillText, normalizeUsNumber, prettyNumber, twilioSignature, xmlEscape } from "../src/smstext.js";

test("phone numbers in the ways people type them", () => {
	assert.equal(normalizeUsNumber("(555) 234-5678"), "+15552345678");
	assert.equal(normalizeUsNumber("555.234.5678"), "+15552345678");
	assert.equal(normalizeUsNumber("1 555 234 5678"), "+15552345678");
	assert.equal(normalizeUsNumber("+1 (555) 234-5678"), "+15552345678");
	assert.equal(normalizeUsNumber("234-5678"), null);
	assert.equal(normalizeUsNumber("155-234-5678"), null);
	assert.equal(normalizeUsNumber(""), null);
	assert.equal(prettyNumber("+15552345678"), "(555) 234-5678");
});

test("message wording", () => {
	assert.equal(fillText("Time for your {dose} ({time}).", { dose: "noon pills", time: "12 noon" }), "Time for your noon pills (12 noon).");
});

test("replies that mean she took them", () => {
	for (const r of ["OK", "ok", "Ok.", "okay", "K", "Yes", "yes!", "Yep", "Done", "I took them", "took them", "Taken", "I did", "Got it thanks", "👍", "✅", "ok love you", "Liked “Hi Mary, it's time…”", "Loved \"Hi Mary\""]) {
		assert.equal(classifyReply(r), "yes", r);
	}
});

test("replies that don't count", () => {
	for (const r of ["No", "not yet", "I didn't", "I haven't yet", "ok but where are they?", "Which pills?", "what", "later", "Love you", "Who is this", "", "Disliked “Hi Mary”"]) {
		assert.equal(classifyReply(r), "other", r);
	}
});

test("Twilio keywords", () => {
	assert.equal(classifyReply("STOP"), "stop");
	assert.equal(classifyReply("Stop."), "stop");
	assert.equal(classifyReply("unsubscribe"), "stop");
	assert.equal(classifyReply("START"), "start");
	assert.equal(classifyReply("HELP"), "help");
	// "Stop sending these" isn't the keyword; Twilio only acts on the bare word, and so do we.
	assert.equal(classifyReply("please stop texting me"), "other");
});

test("Twilio request signature matches Twilio's documented example", async () => {
	const sig = await twilioSignature("12345", "https://example.com/myapp.php?foo=1&bar=2", [
		["CallSid", "CA1234567890ABCDE"],
		["Caller", "+14158675310"],
		["Digits", "1234"],
		["From", "+14158675310"],
		["To", "+18005551212"],
	]);
	assert.equal(sig, "L/OH5YylLD5NRKLltdqwSvS0BnU=");
});

test("TwiML escaping", () => {
	assert.equal(xmlEscape(`Tom & "Jerry" <3`), "Tom &amp; &quot;Jerry&quot; &lt;3");
});
