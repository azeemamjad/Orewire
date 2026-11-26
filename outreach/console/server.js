/* Outreach Console — SMTP rotation proxy
 * Listmonk -> this proxy (port 2526) -> rotated mailboxes -> Postal (2525)
 * Features: per-mailbox daily caps, warmup curves, paced queue, reply-watch (IMAP), web UI.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { SMTPServer } = require("smtp-server");
const nodemailer = require("nodemailer");

const PORT = process.env.CONSOLE_PORT || 8018;
const STATE_FILE = path.join(process.env.STATE_DIR || __dirname, "state.json");
const UPSTREAM = { host: process.env.POSTAL_SMTP_HOST || "localhost", port: Number(process.env.POSTAL_SMTP_PORT || 2525), secure: false }; // Postal SMTP

// ---------- state ----------
function today() { return new Date().toISOString().slice(0, 10); }

function defaultMailboxes() {
  const boxes = [];
  for (let i = 1; i <= 9; i++) {
    boxes.push({
      id: "mb" + i,
      email: `box${i}@getorewire.co`,        // rename in UI when real domains connect
      display_name: "OreWire",
      host: UPSTREAM.host, port: UPSTREAM.port,
      user: "2r3Fgs3I5XZupWRIm76JxIyl",      // local Postal credential (server-wide for now)
      pass: "2r3Fgs3I5XZupWRIm76JxIyl",
      imap: { host: "imap.gmail.com", port: 993, secure: true, user: "", pass: "" },
      daily_cap: 5,
      enabled: true,
      warmup: { active: false, start: today(), start_per_day: 2, increment: 2, max_per_day: 30 },
      sent_today: 0, sent_date: today(), total_sent: 0,
    });
  }
  return boxes;
}

let state = {
  mailboxes: defaultMailboxes(),
  settings: {
    pace_seconds: 300, reply_check_minutes: 0,
    imap: { host: "", port: 993, secure: true, user: "", pass: "", mailbox: "INBOX" },
    links: { lists: "", postal: "" },
    autoReply: {
      enabled: false,
      checkMinutes: 10,
      videoUrl: "",
      bookingUrl: "",
      interestOnly: true,
      template: "<p>Thanks for getting back to me!</p><p>Here's the quick walkthrough: <a href=\"{{video}}\">{{video}}</a></p><p>Or grab a slot that suits you: <a href=\"{{booking}}\">{{booking}}</a></p><p>Best,</p>",
    },
    postalApi: { url: "http://postal-web:5000", key: "" },
  },
  queue: [],        // {id, mailbox_id, mail_from, rcpt_to, raw, attempts, queued_at}
  replied: [],      // {from, subject, seen_at, mailbox, purged, autoReplied}
  inbox: [],        // {key, mailbox, from, subject, date, uid}
  inbound: [],      // {id, received_at, from, to, subject, text, html, message_id, references}
  sent: [],         // {at, to, subject, from}
  log: [],
};
if (fs.existsSync(STATE_FILE)) {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  state = {
    ...state,
    ...saved,
    settings: {
      ...state.settings,
      ...(saved.settings || {}),
      imap: { ...state.settings.imap, ...((saved.settings || {}).imap || {}) },
      links: { ...state.settings.links, ...((saved.settings || {}).links || {}) },
      autoReply: { ...state.settings.autoReply, ...((saved.settings || {}).autoReply || {}) },
    },
    mailboxes: (saved.mailboxes || []).map(m => ({
      ...m,
      imap: { host: "imap.gmail.com", port: 993, secure: true, user: "", pass: "", ...(m.imap || {}) },
    })),
  };
}
function save() { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); }
function log(msg) {
  const line = { at: new Date().toISOString(), msg };
  state.log.unshift(line); state.log = state.log.slice(0, 200);
  console.log("[console]", msg); save();
}
if (!fs.existsSync(STATE_FILE)) { save(); log("state initialised with 9 mailboxes"); }
if (process.env.POSTAL_API_URL) {
  state.settings.postalApi.url = process.env.POSTAL_API_URL;
}
if (process.env.POSTAL_API_KEY) {
  state.settings.postalApi.key = process.env.POSTAL_API_KEY;
}
if (process.env.POSTAL_API_URL || process.env.POSTAL_API_KEY) save();

// ---------- caps & warmup ----------
function capFor(mb) {
  if (mb.sent_date !== today()) { mb.sent_today = 0; mb.sent_date = today(); }
  if (!mb.enabled) return 0;
  if (mb.warmup && mb.warmup.active) {
    const days = Math.floor((Date.now() - new Date(mb.warmup.start + "T00:00:00Z")) / 86400000);
    return Math.min(mb.warmup.start_per_day + days * mb.warmup.increment, mb.warmup.max_per_day);
  }
  return mb.daily_cap;
}
function pickMailbox() {
  const avail = state.mailboxes.filter(mb => capFor(mb) > mb.sent_today);
  if (!avail.length) return null;
  return avail[Math.floor(Math.random() * avail.length)]; // random rotation
}

// ---------- outbound (to Postal via nodemailer) ----------
const transports = new Map();
function transportFor(mb) {
  if (!transports.has(mb.id)) {
    transports.set(mb.id, nodemailer.createTransport({
      host: mb.host, port: mb.port, secure: false,
      tls: { rejectUnauthorized: false },
      auth: { user: mb.user, pass: mb.pass },
      pool: true, maxConnections: 1,
    }));
  }
  return transports.get(mb.id);
}

async function releaseOne(item) {
  const mb = state.mailboxes.find(m => m.id === item.mailbox_id);
  if (!mb) { item.attempts = 99; return "mailbox-gone"; }
  if (capFor(mb) <= mb.sent_today) return "cap-reached"; // re-queue for tomorrow's window
  try {
    await transportFor(mb).sendMail({ from: `${mb.display_name} <${mb.email}>`, to: item.rcpt_to.join(", "), raw: item.raw });
    mb.sent_today += 1; mb.total_sent += 1;
    log(`sent -> ${item.rcpt_to} via ${mb.email} (${mb.sent_today}/${capFor(mb)} today)`);
    return "sent";
  } catch (e) {
    item.attempts = (item.attempts || 0) + 1;
    log(`send FAILED via ${mb.email}: ${String(e.message).slice(0, 120)} (attempt ${item.attempts})`);
    return item.attempts >= 3 ? "dead" : "retry";
  }
}

let lastRelease = 0;
let lastStatsSync = 0;

// ---------- stats sync from Postal message DB (source of truth) ----------
// Counts today's outgoing messages per mail_from across all postal-server-* DBs,
// including sends made directly through the Postal API (bypassing this proxy).
async function syncSentCounts() {
  if (Date.now() - lastStatsSync < 60000) return;
  lastStatsSync = Date.now();
  let mysql;
  try { mysql = require("mysql2/promise"); } catch (e) { return log("[stats] mysql2 not loadable: " + e.message); }
  const host = process.env.POSTAL_MESSAGE_DB_HOST || "postal-mariadb";
  let conn;
  try {
    conn = await mysql.createConnection({
      host, port: 3306,
      user: process.env.POSTAL_DB_USER || "root",
      password: process.env.POSTAL_DB_PASSWORD || "",
      connectTimeout: 8000,
    });
  } catch (e) { return log("[stats] DB connect failed: " + String(e.message).slice(0, 100)); }
  try {
    const [dbs] = await conn.query("SHOW DATABASES");
    const prefix = process.env.POSTAL_DB_PREFIX || "postal-server-";
    const list = dbs.map(d => d.Database).filter(n => n && String(n).startsWith(prefix));
    if (!list.length) return log(`[stats] no ${prefix}* DBs found (total dbs=${dbs.length})`);
    const parts = list.map(n => `SELECT mail_from, COUNT(*) c FROM \`${n}\`.messages WHERE scope = 'outgoing' AND mail_from IS NOT NULL AND timestamp >= UNIX_TIMESTAMP(CURDATE()) GROUP BY mail_from`);
    const [rows] = await conn.query(parts.join(" UNION ALL "));
    const counts = {};
    let total = 0;
    for (const row of rows) {
      const k = String(row.mail_from).toLowerCase();
      counts[k] = (counts[k] || 0) + Number(row.c);
      total += Number(row.c);
    }
    let changed = false; let matched = 0;
    for (const mb of state.mailboxes) {
      const c = counts[mb.email.toLowerCase()] || 0;
      if (mb.sent_date !== today()) { mb.sent_today = 0; mb.sent_date = today(); }
      if (c > 0) matched++;
      if (c !== mb.sent_today) { mb.sent_today = c; changed = true; }
    }
    log(`[stats] synced: dbs=${list.length} rows=${rows.length} total=${total} mailboxes-with-sends=${matched} changed=${changed}`);
    try {
      const [inc] = await conn.query(`SELECT COUNT(*) c FROM \`${list[0]}\`.messages WHERE scope = 'incoming'`);
      log(`[stats] incoming_total=${inc[0].c}`);
    } catch (e) { log(`[stats] incoming probe failed: ${String(e.message).slice(0, 80)}`); }
    try {
      const [qd] = await conn.query("SELECT COUNT(*) c, COALESCE(SUM(locked_at IS NOT NULL),0) locked, COALESCE(MAX(attempts),0) maxatt FROM postal.queued_messages");
      const [role] = await conn.query("SELECT COUNT(*) c FROM postal.worker_roles");
      const [dv] = await conn.query(`SELECT status, COUNT(*) c FROM \`${list[0]}\`.deliveries GROUP BY status`);
      const [d2] = await conn.query(`SELECT details FROM \`${list[0]}\`.deliveries ORDER BY id DESC LIMIT 1`);
      const lastDetail = d2[0] && d2[0].details ? String(d2[0].details).slice(0, 160) : "none";
      log(`[stats] queued=${qd[0].c} locked=${qd[0].locked} max_attempts=${qd[0].maxatt} roles=${role[0].c} deliveries=${dv.map(r => r.status + ":" + r.c).join(",")} last=${lastDetail}`);
    } catch (e) { log(`[stats] queued probe failed: ${String(e.message).slice(0, 80)}`); }
    try {
      const [tr] = await conn.query(`SELECT COUNT(*) total, COALESCE(SUM(tracked_images),0) px, COALESCE(SUM(tracked_links),0) links, COALESCE(SUM(loaded IS NOT NULL),0) opened, COALESCE(SUM(clicked IS NOT NULL),0) clicked FROM \`${list[0]}\`.messages WHERE scope = 'outgoing'`);
      const t = tr[0];
      log(`[track] messages=${t.total} pixels_inserted=${t.px} links_inserted=${t.links} opened=${t.opened} clicked=${t.clicked}`);
    } catch (e) { log(`[track] probe failed: ${String(e.message).slice(0, 80)}`); }
    if (changed) save();
  } finally {
    await conn.end();
  }
}

async function tick() {
  // daily reset happens inside capFor
  await syncSentCounts().catch(e => log("stats sync error: " + e.message));
  if (!state.queue.length) return;
  const now = Date.now();
  if (now - lastRelease < state.settings.pace_seconds * 1000) return;
  lastRelease = now;
  const item = state.queue.shift();
  const res = await releaseOne(item);
  if (res === "retry" || res === "cap-reached") state.queue.push(item);
  save();
}

// ---------------- TrackDomain self-heal ----------------
// Postal only inserts the tracking pixel when track_domains.dns_status is "OK",
// and check_dns runs only on create or on a redeploy of postal-init. One
// transient DNS miss during a deploy therefore leaves the column "Missing"
// forever and every later message goes out with no pixel (that is exactly what
// happened on 2026-11-15: 24 tracked messages, then nothing for 9 days).
// The console runs continuously and already has the Postal DB, so re-check the
// CNAMES here and repair the column.
const TRACK_CNAME_TARGET = String(process.env.TRACK_CNAME_TARGET || "postal.emails.orewire.com").toLowerCase();
const dnsResolver = require("dns");
async function resolveCnames(host) {
  const attempts = [
    () => dnsResolver.promises.resolveCname(host),
    () => {
      const r = new dnsResolver.promises.Resolver({ timeout: 4000, tries: 2 });
      r.setServers(["1.1.1.1", "8.8.8.8"]);
      return r.resolveCname(host);
    },
  ];
  for (const attempt of attempts) {
    try {
      const a = await attempt();
      if (a && a.length) return a.map(x => String(x).replace(/\.$/, "").toLowerCase());
    } catch {}
  }
  return [];
}

async function healTrackDomains(reason = "periodic") {
  let mysql;
  try { mysql = require("mysql2/promise"); } catch { return []; }
  let conn;
  const out = [];
  try {
    conn = await mysql.createConnection({
      host: process.env.POSTAL_MESSAGE_DB_HOST || "postal-mariadb", port: 3306,
      user: process.env.POSTAL_DB_USER || "root",
      password: process.env.POSTAL_DB_PASSWORD || "",
      connectTimeout: 8000,
    });
    const [rows] = await conn.query(
      "SELECT t.id, t.name, t.dns_status, d.name AS sending_domain FROM postal.track_domains t JOIN postal.domains d ON d.id = t.domain_id"
    );
    for (const r of rows) {
      const full = `${r.name}.${r.sending_domain}`.toLowerCase();
      const cnames = await resolveCnames(full);
      let status, err = null;
      if (!cnames.length) {
        status = "Missing";
        err = `no CNAME record at ${full}`;
      } else if (cnames.includes(TRACK_CNAME_TARGET)) {
        status = "OK";
      } else {
        status = "Invalid";
        err = `CNAME ${cnames.join(",")} should point to ${TRACK_CNAME_TARGET}`;
      }
      if (status !== r.dns_status) {
        await conn.query(
          "UPDATE postal.track_domains SET dns_status = ?, dns_error = ?, dns_checked_at = NOW() WHERE id = ?",
          [status, err, r.id]
        );
        log(`[track-heal] ${full}: ${r.dns_status} -> ${status} (${reason})`);
      }
      out.push({ domain: full, previous: r.dns_status, status, cnames, error: err });
    }
  } catch (e) {
    log("[track-heal] failed: " + String(e.message).slice(0, 140));
  } finally {
    try { await conn.end(); } catch {}
  }
  return out;
}

// ---------- inbound SMTP proxy (listmonk connects here) ----------
function rewriteFrom(raw, mb) {
  const fromLine = `From: ${mb.display_name} <${mb.email}>`;
  if (/^from:\s/im.test(raw)) return raw.replace(/^from:.*$/im, fromLine);
  return fromLine + "\r\n" + raw;
}

const proxy = new SMTPServer({
  authOptional: true,
  banner: "Outreach Console proxy",
  onConnect(session, cb) { log(`SMTP CONNECT from ${session.remoteAddress}`); cb(); },
  onAuth(auth, session, cb) { cb(null, { user: auth.username || "anonymous" }); }, // accept listmonk's auth, we auth upstream ourselves
  onData(stream, session, cb) {
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const mb = pickMailbox();
      if (!mb) {
        log("INBOUND REJECTED: all mailboxes at daily cap (listmonk will retry)");
        return cb(new Error("451 4.4.1 all mailboxes at daily cap - try later"));
      }
      const item = {
        id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
        mailbox_id: mb.id,
        mail_from: mb.email,
        rcpt_to: session.envelope.rcptTo.map(r => r.address),
        raw: rewriteFrom(raw, mb),
        attempts: 0,
        queued_at: new Date().toISOString(),
      };
      state.queue.push(item); save();
      log(`queued for ${item.rcpt_to} via ${mb.email} (queue=${state.queue.length})`);
      cb();
    });
  },
});
proxy.on("error", (e) => log("proxy error: " + e.message));
proxy.listen(2526, () => log("SMTP proxy listening on 2526"));

// ---------- reply watch (IMAP) + unified inbox ----------
const OWN_DOMAINS = /@(?:orewire|getorewire|orewiredata|orewirehq)\.com$/i;

async function sendAutoReply(mb, to, subject) {
  const ar = state.settings.autoReply || {};
  const html = String(ar.template || "")
    .replaceAll("{{video}}", ar.videoUrl || "")
    .replaceAll("{{booking}}", ar.bookingUrl || "");
  const t = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: mb.email, pass: mb.imap.pass } });
  await t.sendMail({ from: mb.email, to, subject: "Re: " + String(subject || "").replace(/^(re:\s*)+/i, ""), html });
}

async function checkMailboxReplies(mb) {
  if (!mb.imap || !mb.imap.pass) return;
  let ImapFlow;
  try { ImapFlow = require("imapflow").ImapFlow; } catch { return; }
  const client = new ImapFlow({ host: mb.imap.host || "imap.gmail.com", port: mb.imap.port || 993, secure: true, auth: { user: mb.imap.user || mb.email, pass: mb.imap.pass }, logger: false });
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const since = new Date(Date.now() - 5 * 86400000);
      const uids = (await client.search({ since })) || [];
      const recent = uids.slice(-30);
      if (!recent.length) return;
      const msgs = await client.fetch(recent, { envelope: true, uid: true });
      const inbox = state.inbox || [];
      for (const msg of msgs) {
        const f = msg.envelope && msg.envelope.from && msg.envelope.from[0];
        const from = f ? `${f.mailbox}@${f.host}` : "";
        const subject = (msg.envelope && msg.envelope.subject) || "";
        const when = msg.envelope && msg.envelope.date ? new Date(msg.envelope.date).toISOString() : new Date().toISOString();
        if (!from) continue;
        const key = mb.email + "|" + msg.uid;
        if (!inbox.some(x => x.key === key)) {
          inbox.push({ key, mailbox: mb.email, from, subject, date: when, uid: msg.uid });
        }
        const isOurs = OWN_DOMAINS.test(from);
        if (isOurs) continue;
        if (state.replied.some(r => r.from === from)) continue;
        // stop-on-reply: purge any pending sends addressed to this lead
        const before = state.queue.length;
        state.queue = state.queue.filter(it => !(it.rcpt_to || []).map(a => String(a).toLowerCase()).includes(from.toLowerCase()));
        const purged = before - state.queue.length;
        let autoReplied = false;
        const ar = state.settings.autoReply || {};
        if (ar.enabled && (ar.videoUrl || ar.bookingUrl)) {
          try { await sendAutoReply(mb, from, subject); autoReplied = true; }
          catch (e) { log(`auto-reply failed to ${from}: ${String(e.message).slice(0, 120)}`); }
        }
        state.replied.unshift({ from, subject, seen_at: new Date().toISOString(), mailbox: mb.email, purged, autoReplied });
        log(`REPLY from ${from} to ${mb.email} — purged ${purged} queued`);
      }
      state.inbox = inbox.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 300);
      save();
    } finally { lock.release(); }
    await client.logout();
  } catch (e) {
    log(`reply watch ${mb.email} failed: ${String(e.message).slice(0, 140)}`);
  }
}

async function checkReplies() {
  for (const mb of state.mailboxes) await checkMailboxReplies(mb);
  state.replied = state.replied.slice(0, 200);
  save();
}

// ---------- scheduler ----------
setInterval(() => { tick().catch(e => log("tick error: " + e.message)); }, 20000);
let lastReplyCheck = 0;
setInterval(() => {
  const ar = state.settings.autoReply || {};
  const mins = Number(ar.checkMinutes || state.settings.reply_check_minutes || 0);
  if (mins > 0 && Date.now() - lastReplyCheck > mins * 60000) { lastReplyCheck = Date.now(); checkReplies(); }
}, 60000);
// keep the track domains self-healed (see healTrackDomains) — every 30 min
setTimeout(() => { healTrackDomains("startup").catch(() => {}); }, 15000);
setInterval(() => { healTrackDomains("periodic").catch(() => {}); }, 30 * 60 * 1000);

// ---------- web UI + API ----------
const crypto = require("crypto");
const CONSOLE_PASSWORD = process.env.CONSOLE_PASSWORD || "";
const SESSION_TOKEN = CONSOLE_PASSWORD
  ? crypto.createHmac("sha256", CONSOLE_PASSWORD).update("orewire-console-session-v1").digest("hex")
  : null;

function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie || "";
  for (const part of h.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function isAuthed(req) {
  if (!SESSION_TOKEN) return true; // password not configured (dev)
  return parseCookies(req).console_auth === SESSION_TOKEN;
}

const LOGIN_PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Outreach Console — Login</title>
<style>body{margin:0;font-family:'Segoe UI',system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:flex;align-items:center;justify-content:center;height:100vh}
.card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:28px 30px;width:340px}
h1{font-size:17px;margin:0 0 16px}input{width:100%;box-sizing:border-box;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:9px;font-size:14px;margin-bottom:14px}
button{width:100%;background:#238636;color:#fff;border:0;border-radius:6px;padding:10px;font-size:14px;font-weight:600;cursor:pointer}
.err{color:#f85149;font-size:13px;margin-bottom:10px}</style></head>
<body><form class="card" method="POST" action="/api/login"><h1>📨 Outreach Console</h1>
<div class="err" id="err"></div>
<input type="password" name="password" placeholder="Password" autofocus autocomplete="current-password">
<button type="submit">Sign in</button></form>
<script>if(location.search.indexOf('err=1')>=0)document.getElementById('err').textContent='Wrong password.';</script>
</body></html>`;

const ui = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  // ---- auth ----
  if (req.method === "POST" && url.pathname === "/api/login") {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      let pass = "";
      try { pass = (JSON.parse(body).password || ""); } catch { const m = body.match(/(?:^|&)password=([^&]*)/); pass = m ? decodeURIComponent(m[1]) : ""; }
      if (SESSION_TOKEN && pass === CONSOLE_PASSWORD) {
        res.writeHead(302, { "Set-Cookie": `console_auth=${SESSION_TOKEN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 7}`, Location: "/" });
        return res.end();
      }
      res.writeHead(302, { Location: "/login?err=1" }); res.end();
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/login") {
    res.writeHead(200, { "Content-Type": "text/html" }); return res.end(LOGIN_PAGE);
  }
  if (!isAuthed(req) && !(req.method === "POST" && url.pathname === "/api/inbound")) {
    if (url.pathname.startsWith("/api/")) { res.writeHead(401, { "Content-Type": "application/json" }); return res.end('{"error":"auth required"}'); }
    res.writeHead(302, { Location: "/login" }); return res.end();
  }

  // ---- inbound mail from Postal routes (POST /api/inbound?key=...) ----
  if (req.method === "POST" && url.pathname === "/api/inbound") {
    const key = process.env.INBOUND_KEY || "inbound-8x3k";
    if (url.searchParams.get("key") !== key) { res.writeHead(403); return res.end("forbidden"); }
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      try {
        const b = JSON.parse(body);
        const headers = b.headers || {};
        const item = {
          id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
          received_at: new Date().toISOString(),
          from: typeof b.from === "string" ? b.from : (b.from && b.from.address) || "",
          to: typeof b.to === "string" ? b.to : (b.to && b.to.address) || "",
          subject: b.subject || "",
          text: b.text || "",
          html: b.html || "",
          message_id: b.message_id || headers["message-id"] || "",
          references: headers["references"] || "",
          spam_status: typeof b.spam_status === "string" ? b.spam_status : "",
          spam_score: (b.spam_score === undefined || b.spam_score === null || b.spam_score === "") ? null : Number(b.spam_score),
        };
        state.inbound = [item, ...(state.inbound || [])].slice(0, 500);
        save();
        log(`INBOUND from ${item.from} to ${item.to}: ${item.subject.slice(0, 60)}`);
        res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}');
      } catch (e) {
        res.writeHead(400); res.end("bad json");
      }
    });
    return;
  }

  // ---- send a manual reply through Postal (from the mailbox that received it) ----
  if (req.method === "POST" && url.pathname === "/api/reply") {
    let body = ""; req.on("data", c => body += c); req.on("end", async () => {
      try {
        const b = JSON.parse(body);
        const msg = (state.inbound || []).find(x => x.id === b.inbound_id);
        if (!msg) { res.writeHead(404); return res.end('{"error":"message not found"}'); }
        const api = state.settings.postalApi || {};
        const from = msg.to;
        const to = msg.from;
        const headers = {};
        if (msg.message_id) {
          headers["In-Reply-To"] = msg.message_id;
          headers["References"] = (msg.references ? msg.references + " " : "") + msg.message_id;
        }
        const htmlBody = "<p>" + String(b.body || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>") + "</p>";
        const payload = JSON.stringify({
          to: [to], from, subject: "Re: " + String(msg.subject || "").replace(/^(re:\s*)+/i, ""),
          html_body: htmlBody, plain_body: String(b.body || ""), headers,
        });
        const pr = await fetch((api.url || "http://postal-web:5000") + "/api/v1/send/message", {
          method: "POST", headers: { "Content-Type": "application/json", "X-Server-API-Key": api.key || "" },
          body: payload, signal: AbortSignal.timeout(30000),
        });
        if (!pr.ok) throw new Error("Postal send failed: " + pr.status);
        state.sent = [{ at: new Date().toISOString(), to, subject: "Re: " + msg.subject, from }, ...(state.sent || [])].slice(0, 200);
        save(); log(`REPLY SENT to ${to} from ${from}`);
        res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}');
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: String(e.message).slice(0, 200) }));
      }
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html" }); return res.end(ui);
  }
  if (url.pathname === "/api/state") {
    // Never ship the queue's full raw bodies: a 500-message backlog is multi-MB and
    // the UI polls this every 5s. Metadata only (the raw stays server-side).
    const view = {
      today: today(),
      mailboxes: state.mailboxes.map(mb => ({ ...mb, cap_now: capFor(mb) })),
      settings: state.settings,
      queue: (state.queue || []).map(it => ({
        id: it.id, mail_from: it.mail_from, rcpt_to: it.rcpt_to,
        queued_at: it.queued_at, attempts: it.attempts,
      })),
      queue_len: (state.queue || []).length,
      replied: state.replied,
      inbox: state.inbox || [],
      inbound: state.inbound || [],
      sent: state.sent || [],
      log: state.log.slice(0, 60),
      sent_today: state.mailboxes.reduce((a, m) => a + (m.sent_date === today() ? m.sent_today : 0), 0),
    };
    res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(view));
  }
  if (url.pathname === "/api/dns-records") {
    const f = path.join(process.env.STATE_DIR || __dirname, "dns-records.txt");
    if (fs.existsSync(f)) { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end(fs.readFileSync(f, "utf8")); }
    res.writeHead(404, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "no dns-records.txt yet — redeploy the email stack to generate it" }));
  }
  if (url.pathname === "/api/sent-messages") {
    (async () => {
      let mysql;
      try { mysql = require("mysql2/promise"); } catch (e) { res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "mysql2 not loadable" })); }
      let conn;
      try {
        conn = await mysql.createConnection({
          host: process.env.POSTAL_MESSAGE_DB_HOST || "postal-mariadb", port: 3306,
          user: process.env.POSTAL_DB_USER || "root",
          password: process.env.POSTAL_DB_PASSWORD || "",
          connectTimeout: 8000,
        });
        const prefix = process.env.POSTAL_DB_PREFIX || "postal-server-";
        const [dbs] = await conn.query("SHOW DATABASES");
        const list = dbs.map(d => d.Database).filter(n => n && String(n).startsWith(prefix));
        if (!list.length) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ rows: [] })); }
        const parts = list.map(n =>
          `SELECT mail_from, rcpt_to, subject, timestamp, status, COALESCE(tracked_images,0) AS tracked_images, (loaded IS NOT NULL) AS opened, (clicked IS NOT NULL) AS clicked, (SELECT COUNT(*) FROM \`${n}\`.loads l WHERE l.message_id = m.id) AS open_events FROM \`${n}\`.messages m WHERE m.scope = 'outgoing' AND m.mail_from IS NOT NULL`
        );
        const q = `SELECT * FROM (${parts.join(" UNION ALL ")}) u ORDER BY u.timestamp DESC LIMIT 300`;
        const [rows] = await conn.query(q);
        const mapped = rows.map(r => ({
          sent_at: new Date(Number(r.timestamp) * 1000).toISOString(),
          to: r.rcpt_to, mailbox: r.mail_from, subject: r.subject,
          status: r.status, opened: !!r.opened, clicked: !!r.clicked, open_events: Number(r.open_events || 0),
          // Messages sent before the track domains existed carry no pixel, so they
          // can never record an open — exclude them from the open-rate denominator.
          tracked: Number(r.tracked_images || 0) > 0,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ rows: mapped }));
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message).slice(0, 180) }));
      } finally { try { await conn.end(); } catch {} }
    })();
    return;
  }
  // ---- Postal tracking diagnostics: why a message did/didn't get a pixel ----
  if (url.pathname === "/api/track-heal") {
    (async () => {
      const results = await healTrackDomains("manual");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ target: TRACK_CNAME_TARGET, checked_at: new Date().toISOString(), results }));
    })();
    return;
  }
  if (url.pathname === "/api/postal-diag") {
    (async () => {
      let mysql;
      try { mysql = require("mysql2/promise"); } catch (e) { res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "mysql2 not loadable" })); }
      let conn;
      try {
        conn = await mysql.createConnection({
          host: process.env.POSTAL_MESSAGE_DB_HOST || "postal-mariadb", port: 3306,
          user: process.env.POSTAL_DB_USER || "root",
          password: process.env.POSTAL_DB_PASSWORD || "",
          connectTimeout: 8000,
        });
        const out = { track_domains: [], domains: [], pixels_by_day: [], now: new Date().toISOString() };
        try {
          const [td] = await conn.query(
            "SELECT t.id, t.server_id, t.domain_id, t.name, t.dns_status, t.dns_error, t.dns_checked_at, t.ssl_enabled, t.track_clicks, t.track_loads, d.name AS sending_domain, d.verified_at FROM postal.track_domains t LEFT JOIN postal.domains d ON d.id = t.domain_id ORDER BY t.id"
          );
          out.track_domains = td.map(r => ({
            id: r.id, sending_domain: r.sending_domain, full_domain: `${r.name}.${r.sending_domain}`,
            dns_status: r.dns_status, dns_error: r.dns_error, dns_checked_at: r.dns_checked_at,
            ssl_enabled: !!r.ssl_enabled, track_clicks: !!r.track_clicks, track_loads: !!r.track_loads,
            domain_verified_at: r.verified_at,
          }));
          const [dom] = await conn.query(
            "SELECT id, name, verified_at, spf_status, dkim_status, mx_status, return_path_status FROM postal.domains ORDER BY id"
          );
          out.domains = dom;
        } catch (e) {
          out.main_db_error = String(e.message).slice(0, 200);
        }
        const prefix = process.env.POSTAL_DB_PREFIX || "postal-server-";
        const [dbs] = await conn.query("SHOW DATABASES");
        const list = dbs.map(d => d.Database).filter(n => n && String(n).startsWith(prefix));
        for (const n of list) {
          try {
            const [rows] = await conn.query(
              `SELECT DATE(FROM_UNIXTIME(timestamp)) AS day, COUNT(*) AS total, SUM(COALESCE(tracked_images,0) > 0) AS with_pixel, SUM(loaded IS NOT NULL) AS opened FROM \`${n}\`.messages WHERE scope = 'outgoing' GROUP BY day ORDER BY day DESC LIMIT 20`
            );
            out.pixels_by_day = rows.map(r => ({ day: String(r.day), total: Number(r.total), with_pixel: Number(r.with_pixel || 0), opened: Number(r.opened || 0) }));
          } catch (e) {
            out.message_db_error = String(e.message).slice(0, 200);
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message).slice(0, 200) }));
      } finally { try { await conn.end(); } catch {} }
    })();
    return;
  }
  // ---- email verification (Reacher, self-hosted on the VPS: port 25 is open there) ----
  // Used by the lead-enrichment pipeline before a guessed address is ever mailed.
  if (req.method === "POST" && url.pathname === "/api/verify-email") {
    let body = ""; req.on("data", c => body += c); req.on("end", async () => {
      try {
        const b = JSON.parse(body || "{}");
        const email = String(b.email || "").trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end('{"error":"invalid email argument"}');
        }
        const base = process.env.EMAIL_VERIFIER_URL || "http://email-verifier:8080";
        const pr = await fetch(base.replace(/\/$/, "") + "/v0/check_email", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ to_email: email }),
          signal: AbortSignal.timeout(50000),
        });
        const text = await pr.text();
        let result;
        try { result = JSON.parse(text); } catch { result = { raw: text.slice(0, 500) }; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ email, upstream_status: pr.status, result }));
      } catch (e) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message).slice(0, 200) }));
      }
    });
    return;
  }
  if (url.pathname === "/api/selftest") {
    (async () => {
      const out = { steps: [] };
      try {
        const t = nodemailer.createTransport({ host: "127.0.0.1", port: 2526, secure: false, tls: { rejectUnauthorized: false } });
        const info = await t.sendMail({ from: "selftest@orewire.com", to: "selftest@example.com", subject: "console selftest", text: "selftest" });
        out.steps.push({ step: "client->proxy", ok: true, resp: info.response });
      } catch (e) { out.steps.push({ step: "client->proxy", ok: false, error: String(e.message).slice(0, 200) }); }
      try {
        const mb = state.mailboxes.find(m => m.enabled) || state.mailboxes[0];
        const info = await transportFor(mb).sendMail({ from: "selftest@getorewire.com", to: "selftest@example.com", subject: "console selftest upstream", text: "selftest" });
        out.steps.push({ step: "proxy->postal", ok: true, resp: info.response });
      } catch (e) { out.steps.push({ step: "proxy->postal", ok: false, error: String(e.message).slice(0, 200) }); }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    })();
    return;
  }
  if (url.pathname === "/api/queue-sample") {
    // ?rcpt=addr returns the queued MIME for that recipient (first 4 KB, headers
    // and text part) so the rendered copy can be inspected before it is released.
    const wantRcpt = (url.searchParams.get("rcpt") || "").toLowerCase();
    const item = wantRcpt
      ? state.queue.find((it) => (it.rcpt_to || []).map((a) => String(a).toLowerCase()).includes(wantRcpt))
      : state.queue[0];
    let sigContext = null;
    if (item) {
      const m = item.raw.search(/Azeem/i);
      if (m >= 0) sigContext = item.raw.slice(Math.max(0, m - 200), m + 300);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      len: state.queue.length,
      rcpt: wantRcpt || null,
      found: !!item,
      queued_at: item ? item.queued_at : null,
      mail_from: item ? item.mail_from : null,
      sample: item ? item.raw.slice(0, 4096) : null,
      sigContext,
    }));
  }
  if (req.method === "POST" && url.pathname === "/api/queue-drop") {
    // Remove queued (not yet released) messages by recipient. Used when a batch is
    // split or a segment's copy changes after Listmonk already handed everything to
    // this proxy — the queue holds rendered MIME, so re-sending needs it gone first.
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const b = JSON.parse(body || "{}");
        const targets = new Set((b.emails || []).map((e) => String(e).toLowerCase()));
        const domainMatch = b.domain ? String(b.domain).toLowerCase() : null;
        const dryRun = b.dryRun === true;
        let dropped = 0;
        const kept = [];
        for (const item of state.queue) {
          const rcpts = (item.rcpt_to || []).map((a) => String(a).toLowerCase());
          const hit = targets.size || domainMatch
            ? rcpts.some((r) => targets.has(r) || (domainMatch && r.endsWith("@" + domainMatch)))
            : b.all === true;
          if (hit) dropped++;
          else kept.push(item);
        }
        if (dropped && !dryRun) {
          state.queue = kept;
          save();
          log(`queue-drop: removed ${dropped} queued message(s), ${kept.length} left`);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ dryRun, dropped, queue_len: (dryRun ? state.queue.length : kept.length) }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message).slice(0, 200) }));
      }
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/sanitize-queue") {
    // Tolerant matcher: allow quoted-printable soft breaks (=CRLF) between any two characters.
    function tolerant(str) {
      const esc = [...str].map(ch => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      return new RegExp(esc.join("(?:=\\r?\\n)?"), "gi");
    }
    const sigs = [
      tolerant("<p>-- Azeem Amjad<br>OreWire</p>"),
      tolerant("<p>-- Azeem Amjad<br />OreWire</p>"),
      tolerant("-- Azeem Amjad\r\nOreWire"),
      tolerant("-- Azeem Amjad\nOreWire"),
    ];
    const localhostUrl = tolerant("http://localhost:9000");
    const loneLines = /(^|\r?\n)[ \t]*(?:--\s*Azeem Amjad|OreWire)[ \t]*(\r?\n|$)/g;
    const emptyP = /<p>\s*<\/p>/gi;
    let n = 0;
    for (const item of state.queue) {
      if (!item.raw) continue;
      const before = item.raw;
      let raw = before;
      for (const re of sigs) raw = raw.replace(re, "");
      raw = raw.replace(localhostUrl, "https://lists.emails.orewire.com");
      raw = raw.replace(loneLines, "$1").replace(emptyP, "");
      if (raw !== before) { item.raw = raw; n++; }
    }
    save();
    log(`sanitized ${n} queued messages (signature removed)`);
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ sanitized: n, queue: state.queue.length }));
  }
  if (req.method === "POST" && url.pathname === "/api/mailbox") {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      const b = JSON.parse(body);
      const mb = state.mailboxes.find(m => m.id === b.id);
      if (mb) {
        if (typeof b.enabled === "boolean") mb.enabled = b.enabled;
        if (b.email) mb.email = b.email;
        if (b.display_name !== undefined) mb.display_name = b.display_name;
        if (b.daily_cap !== undefined) mb.daily_cap = Math.max(0, Number(b.daily_cap));
        if (b.warmup) mb.warmup = { ...mb.warmup, ...b.warmup };
        if (b.user) mb.user = b.user;
        if (b.pass) mb.pass = b.pass;
        if (b.imap) mb.imap = { ...(mb.imap || {}), ...b.imap };
        if (b.host) { mb.host = b.host; transports.delete(mb.id); }
        if (b.port !== undefined) { mb.port = Number(b.port); transports.delete(mb.id); }
        save(); log(`mailbox updated: ${mb.email}`);
      }
      res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}');
    }); return;
  }
  if (req.method === "POST" && url.pathname === "/api/settings") {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      const b = JSON.parse(body);
      if (b.pace_seconds !== undefined) state.settings.pace_seconds = Math.max(10, Number(b.pace_seconds));
      if (b.reply_check_minutes !== undefined) state.settings.reply_check_minutes = Number(b.reply_check_minutes);
      if (b.imap) state.settings.imap = { ...state.settings.imap, ...b.imap };
      if (b.links) state.settings.links = { ...state.settings.links, ...b.links };
      if (b.autoReply) state.settings.autoReply = { ...state.settings.autoReply, ...b.autoReply };
      save(); log("settings updated");
      res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}');
    }); return;
  }
  if (req.method === "POST" && url.pathname === "/api/check-replies") {
    checkReplies().then(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ replied: state.replied })); });
    return;
  }
  res.writeHead(404); res.end("not found");
});

server.listen(PORT, () => log(`Outreach Console UI on http://localhost:${PORT}`));
