#!/usr/bin/env node
// Post to @orewirehq on X through the Cursor automation webhook.
//
// The webhook never publishes on its own: it creates a draft card in the chat
// where a human clicks "Post". So this is safe to call from any automation.
//
//   node post.mjs --text "TSX-V gold names are waking up: 3 new PEA filings today"
//   node post.mjs --text "..." --quote 1860000000000000000
//   node post.mjs --text "..." --reply-to 1860000000000000000
//   node post.mjs --payload ./post.json           # raw news/filing data for the routine to turn into a post
//   node post.mjs --text "..." --dry-run
//
// Config (first match wins): CLI flag, environment, outreach/x-poster/.env
//   X_WEBHOOK_URL=https://api2.cursor.sh/automations/webhook/<uuid>
//   X_WEBHOOK_KEY=crsr_...
//
// Exit codes: 0 delivered, 1 request failed, 2 bad usage.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFile() {
  const file = path.join(HERE, ".env");
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const fileEnv = loadEnvFile();
const WEBHOOK_URL = process.env.X_WEBHOOK_URL || fileEnv.X_WEBHOOK_URL || "";
const WEBHOOK_KEY = process.env.X_WEBHOOK_KEY || fileEnv.X_WEBHOOK_KEY || "";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name) => process.argv.includes(`--${name}`);

async function main() {
  if (has("help") || process.argv.length <= 2) {
    console.log(`Usage:
  node post.mjs --text "post text" [--quote <tweet_id>] [--reply-to <tweet_id>] [--dry-run]
  node post.mjs --payload <file.json> [--dry-run]
  node post.mjs --thread file-with-one-post-per-line.txt [--dry-run]

Config: X_WEBHOOK_URL + X_WEBHOOK_KEY (env or outreach/x-poster/.env)`);
    process.exit(process.argv.length <= 2 ? 1 : 0);
  }

  if (!WEBHOOK_URL || !WEBHOOK_KEY) {
    console.error("[x] missing X_WEBHOOK_URL / X_WEBHOOK_KEY (env or outreach/x-poster/.env)");
    process.exit(2);
  }

  const payloads = [];
  const text = arg("text");
  if (text) payloads.push({ text });
  const payloadFile = arg("payload");
  if (payloadFile) payloads.push(JSON.parse(fs.readFileSync(payloadFile, "utf8")));
  const threadFile = arg("thread");
  if (threadFile) {
    const lines = fs
      .readFileSync(threadFile, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) payloads.push({ text: line });
  }
  const quote = arg("quote");
  const replyTo = arg("reply-to");
  for (const p of payloads) {
    if (quote && !p.quote_tweet_id) p.quote_tweet_id = quote;
    if (replyTo && !p.reply_to) p.reply_to = replyTo;
  }

  if (!payloads.length) {
    console.error("[x] nothing to post (use --text / --payload / --thread)");
    process.exit(2);
  }

  const results = [];
  for (const [i, p] of payloads.entries()) {
    const label = (p.text || JSON.stringify(p)).slice(0, 80).replace(/\s+/g, " ");
    if (has("dry-run")) {
      console.log(`[x] dry-run ${i + 1}/${payloads.length}: ${label}`);
      results.push({ dry_run: true, payload: p });
      continue;
    }
    const res = await fetch(WEBHOOK_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WEBHOOK_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(p),
      signal: AbortSignal.timeout(45000),
    });
    const body = await res.text();
    if (!res.ok) {
      console.error(`[x] ${i + 1} FAILED HTTP ${res.status}: ${body.slice(0, 300)}`);
      results.push({ ok: false, status: res.status, body });
      process.exitCode = 1;
      break;
    }
    console.log(`[x] ${i + 1}/${payloads.length} queued: ${label}`);
    console.log(`    ${body.slice(0, 300)}`);
    results.push({ ok: true, status: res.status, body });
    if (i < payloads.length - 1) await new Promise((r) => setTimeout(r, 1200));
  }
  if (has("json-out")) fs.writeFileSync(arg("json-out"), JSON.stringify(results, null, 2), "utf8");
}

main().catch((e) => {
  console.error(`[x] error: ${String(e.message || e)}`);
  process.exit(1);
});
