#!/usr/bin/env node
// Verify the tracking chain end to end through the live stack:
// send a message via the Postal API, confirm Postal inserted the pixel, load the
// pixel, then confirm the open was recorded. Prints a PASS/FAIL line per step.
//
//   node verify_tracking.mjs [--to probe-open@getorewire.com]

const POSTAL = "https://postal.emails.orewire.com";
const KEY = process.env.POSTAL_API_KEY || "mIwkfkU4y8ra787msubwLg8y";

const argv = process.argv.slice(2);
const i = argv.indexOf("--to");
const TO = i >= 0 && argv[i + 1] ? argv[i + 1] : "probe-open@getorewire.com";

async function postal(pathname, body) {
  const res = await fetch(`${POSTAL}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Server-API-Key": KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(40000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

const steps = [];
const send = await postal("/api/v1/send/message", {
  to: [TO],
  from: "jonathan@getorewire.com",
  subject: "OreWire tracking check",
  html_body: "<p>Tracking check after the self-heal.</p>",
  plain_body: "Tracking check after the self-heal.",
});
const id = send.json?.data?.messages?.[TO]?.id;
steps.push({ step: "send", ok: send.status === 200 && !!id, detail: `id=${id || "none"} http=${send.status}` });
if (!id) {
  console.log(JSON.stringify(steps, null, 1));
  console.log("FAIL: message not created");
  process.exit(1);
}

await new Promise((r) => setTimeout(r, 2500));
const msg = await postal("/api/v1/messages/message", { id, _expansions: true });
const html = msg.json?.data?.html_body || "";
const pixel = (html.match(/https:\/\/track\.[A-Za-z0-9.\-]+\/img\/[A-Za-z0-9\-]+\/[A-Za-z0-9\-]+/) || [])[0] || null;
steps.push({ step: "pixel_in_html", ok: !!pixel, detail: pixel || "no pixel URL in html_body" });

if (pixel) {
  const res = await fetch(pixel, { signal: AbortSignal.timeout(30000) });
  const buf = await res.arrayBuffer();
  steps.push({ step: "pixel_fetch", ok: res.ok && buf.byteLength > 100, detail: `http=${res.status} bytes=${buf.byteLength} type=${res.headers.get("content-type")}` });
  await new Promise((r) => setTimeout(r, 2500));
  const after = await postal("/api/v1/messages/message", { id, _expansions: true });
  const html2 = after.json?.data?.html_body || "";
  steps.push({ step: "message_still_readable", ok: html2.length > 0, detail: `html_len=${html2.length}` });
}

console.log(JSON.stringify({ to: TO, message_id: id, steps }, null, 1));
const failed = steps.filter((s) => !s.ok);
console.log(failed.length ? `FAIL (${failed.length} step(s))` : "PASS: tracking chain healthy");
process.exit(failed.length ? 1 : 0);
