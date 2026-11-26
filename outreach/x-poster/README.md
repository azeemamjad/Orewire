# @orewirehq — X posting via webhook

The Cursor automation at `api2.cursor.sh/automations/webhook/<uuid>` accepts a JSON
`POST` and creates a **draft card** for `@orewirehq`. Nothing is published until a
human clicks **Post** in the chat, so it is safe to call from scripts, cron jobs or
the OreWire backend.

```
Authorization: Bearer <webhook key>
Content-Type: application/json

{ "text": "Your post text" }                 // 1 post
{ "text": "...", "reply_to": "<tweet_id>" }   // reply
{ "text": "...", "quote_tweet_id": "<id>" }   // quote tweet
{ "markdown": "...", "sources": [ ... ] }     // raw news/filing data -> routine writes the post
```

A successful call returns `{"success":true,"runUuid":"..."}`.

## Setup

`outreach/x-poster/.env` (gitignored, never commit the key):

```env
X_WEBHOOK_URL=https://api2.cursor.sh/automations/webhook/f3a12061-0298-58d3-9951-27ae229d9a4b
X_WEBHOOK_KEY=crsr_...
```

## Usage

```powershell
node outreach\x-poster\post.mjs --text "3 new TSX-V gold PEA filings decoded on OreWire today"
node outreach\x-poster\post.mjs --text "Reply text" --reply-to 1860000000000000000
node outreach\x-poster\post.mjs --payload outreach\x-poster\examples\filing-digest.json
node outreach\x-poster\post.mjs --dry-run --text "check payload only"
```

`--thread file.txt` posts one draft per line (each line becomes its own webhook call,
so each shows up as a separate draft card).

## Wiring from another app

Any service that can make one HTTP request can use it. From the OreWire backend, add
an env pair (`X_WEBHOOK_URL`, `X_WEBHOOK_KEY`) and POST the JSON above — no SDK, no
X API keys, no OAuth tokens to rotate.

## Notes

- Draft cards are reviewed in chat; this tool cannot publish silently. That is a
  webhook-side guarantee, not a client setting.
- Keep the call inside a try/catch and retry once on 5xx; the endpoint returns
  `{"success":true,...}` on acceptance, `runUuid` identifies the run.
- Content rules: keep under 280 characters per `text`, put links last, one idea per
  post.
