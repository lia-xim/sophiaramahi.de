import assert from "node:assert/strict";
import test from "node:test";
import { handleContactRequest } from "../src/lib/contact-handler.ts";

const now = Date.parse("2026-08-13T12:00:00.000Z");
const submissionId = "123e4567-e89b-42d3-a456-426614174000";
const validData = {
  name: "Release Test",
  email: "release-test@example.com",
  project: "Videoproduktion",
  message: "Das ist eine ausreichend lange und konkrete Projektanfrage.",
  firma: "",
  website: "",
  phoneNumber: "",
  addressLine: "",
  ts: String(now - 10_000),
  submissionId,
  "cf-turnstile-response": "valid-test-token",
};

function request(fields = {}, headers = {}) {
  const body = new URLSearchParams({ ...validData, ...fields });
  return new Request("https://sophiaramahi.de/api/kontakt/", {
    method: "POST",
    headers: {
      Accept: "application/json",
      Origin: "https://sophiaramahi.de",
      "Sec-Fetch-Site": "same-origin",
      "X-Forwarded-For": "203.0.113.7",
      "Content-Type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body,
  });
}

const env = (name) => ({
  TURNSTILE_SECRET_KEY: "test-secret",
  RESEND_API_KEY: "re_test",
  CONTACT_TO: "info@sophiaramahi.de",
  CONTACT_FROM: "Website <website@sophiaramahi.de>",
})[name];

test("validiert und sendet eine Anfrage genau einmal mit Idempotency-Key", async () => {
  const calls = [];
  const response = await handleContactRequest(request(), {
    now: () => now,
    env,
    rateLimit: () => true,
    fetcher: async (url, init) => {
      if (String(url).includes("siteverify")) return verified();
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers["Idempotency-Key"], `contact_${submissionId}`);
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.reply_to, validData.email);
  assert.equal(payload.to[0], "info@sophiaramahi.de");
});

test("beantwortet alle Honeypots und ungültige Zeitnachweise still ohne Versand", async () => {
  let sends = 0;
  const dependencies = {
    now: () => now,
    env,
    rateLimit: () => true,
    fetcher: async () => {
      sends += 1;
      return new Response(null, { status: 200 });
    },
  };
  const traps = [
    { firma: "Spambots GmbH" },
    { website: "https://spam.example" },
    { phoneNumber: "+49 000 000000" },
    { addressLine: "Botstraße 1" },
  ];
  for (const trap of traps) {
    const honeypot = await handleContactRequest(request(trap), dependencies);
    assert.equal(honeypot.status, 200);
  }
  const tooFast = await handleContactRequest(request({ ts: String(now - 500) }), dependencies);
  const missingTimestamp = await handleContactRequest(request({ ts: "" }), dependencies);
  const missingSubmissionId = await handleContactRequest(request({ submissionId: "" }), dependencies);
  const expired = await handleContactRequest(request({ ts: String(now - 24 * 60 * 60 * 1000 - 1) }), dependencies);
  assert.equal(tooFast.status, 200);
  assert.equal(missingTimestamp.status, 200);
  assert.equal(missingSubmissionId.status, 200);
  assert.equal(expired.status, 200);
  assert.equal(sends, 0);
});

test("weist Cross-Site-, falsche Content-Type- und übergroße Requests ab", async () => {
  const crossSite = await handleContactRequest(request({}, { Origin: "https://example.org" }), { now: () => now });
  const wrongType = await handleContactRequest(request({}, { "Content-Type": "application/json" }), { now: () => now });
  const tooLarge = await handleContactRequest(request({}, { "Content-Length": "16001" }), { now: () => now });
  assert.equal(crossSite.status, 400);
  assert.equal(wrongType.status, 415);
  assert.equal(tooLarge.status, 413);
});

test("weist Parameter-Pollution und ungültige Felder ab", async () => {
  const pollutedBody = new URLSearchParams(validData);
  pollutedBody.append("email", "zweite@example.com");
  const polluted = new Request("https://sophiaramahi.de/api/kontakt/", {
    method: "POST",
    headers: {
      Accept: "application/json",
      Origin: "https://sophiaramahi.de",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: pollutedBody,
  });
  const pollutedResponse = await handleContactRequest(polluted, { now: () => now });
  const invalidEmail = await handleContactRequest(request({ email: "keine-mail" }), { now: () => now });
  assert.equal(pollutedResponse.status, 400);
  assert.equal(invalidEmail.status, 400);
});

test("liefert bei Rate-Limit 429 mit Retry-After", async () => {
  const response = await handleContactRequest(request(), {
    now: () => now,
    env,
    rateLimit: () => false,
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "600");
  assert.deepEqual(await response.json(), { ok: false, error: "rate" });
});

test("mappt Resend-Ausfälle und klassische Form-Posts sauber", async () => {
  const resendFailure = await handleContactRequest(request(), {
    now: () => now,
    env,
    rateLimit: () => true,
    fetcher: async (url) => String(url).includes("siteverify") ? verified() : new Response(null, { status: 422 }),
  });
  assert.equal(resendFailure.status, 502);

  const htmlRequest = request({}, { Accept: "text/html" });
  const htmlSuccess = await handleContactRequest(htmlRequest, {
    now: () => now,
    env,
    rateLimit: () => true,
    fetcher: async (url) => String(url).includes("siteverify") ? verified() : new Response(null, { status: 200 }),
  });
  assert.equal(htmlSuccess.status, 303);
  assert.equal(htmlSuccess.headers.get("location"), "https://sophiaramahi.de/kontakt/danke/");
});

function verified(overrides = {}) {
  return new Response(JSON.stringify({ success: true, hostname: "sophiaramahi.de", action: "contact", ...overrides }), { status: 200 });
}

test("fehlende, ungültige und zu lange Nachweise sowie gesperrte Absender versenden nichts", async () => {
  for (const fields of [
    { "cf-turnstile-response": "" },
    { "cf-turnstile-response": "x".repeat(2049) },
    { email: "RRSZTJGS2296@hotmail.com" },
    { email: "robertgulledge51652@aol.com" },
    { email: "extra@example.com" },
  ]) {
    let calls = 0;
    const response = await handleContactRequest(request(fields), {
      now: () => now, env: (name) => name === "CONTACT_BLOCKED_EMAILS" ? "extra@example.com" : env(name), rateLimit: () => true,
      fetcher: async () => { calls++; return verified(); },
    });
    assert.equal(response.status, 403);
    assert.equal(calls, 0);
  }
});

test("falscher Host, falsche Action, Ablauf und Wiederverwendung werden vor Resend abgewiesen", async () => {
  for (const result of [
    { hostname: "attacker.example" }, { hostname: undefined },
    { action: "other" }, { action: undefined },
    { success: false, "error-codes": ["timeout-or-duplicate"] }, { success: "true" },
  ]) {
    const calls = [];
    const response = await handleContactRequest(request(), {
      now: () => now, env, rateLimit: () => true,
      fetcher: async (url) => { calls.push(String(url)); return verified(result); },
    });
    assert.equal(response.status, 403);
    assert.deepEqual(calls, ["https://challenges.cloudflare.com/turnstile/v0/siteverify"]);
  }
});

test("fehlendes Secret und Cloudflare-Ausfälle sperren den Versand", async () => {
  for (const failure of ["secret", "http", "network", "json", "invalid-secret"]) {
    const calls = [];
    const response = await handleContactRequest(request(), {
      now: () => now, env: (name) => failure === "secret" && name === "TURNSTILE_SECRET_KEY" ? undefined : env(name), rateLimit: () => true,
      fetcher: async (url) => {
        calls.push(String(url));
        if (failure === "network") throw new Error("offline");
        if (failure === "http") return new Response(null, { status: 503 });
        if (failure === "json") return new Response("invalid json");
        return verified({ success: false, "error-codes": ["invalid-input-secret"] });
      },
    });
    assert.equal(response.status, 503);
    assert.ok(calls.every((url) => url.includes("siteverify")));
  }
});

test("prüft den Nachweis vor Resend und übermittelt keine Formulardaten an Cloudflare", async () => {
  const calls = [];
  const response = await handleContactRequest(request(), {
    now: () => now, env, rateLimit: () => true,
    fetcher: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return String(url).includes("siteverify") ? verified() : new Response(JSON.stringify({ id: "email_1" }));
    },
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { secret: "test-secret", response: "valid-test-token" });
  assert.equal(calls[1].url, "https://api.resend.com/emails");
});
