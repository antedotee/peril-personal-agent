# Fact checks against live services

Each row is a question the plan could not answer from documentation. A row moves to "verified" only after a run against the real service, with the evidence named.

| # | Question | Status | Evidence or fallback |
| --- | --- | --- | --- |
| 1 | Kiro org device-flow login works on the Sprite, and ACP `session/new` accepts `_meta.kiro.modelId` | verified | Org login on the Sprite, then `/dev/say` returned a reply in Peril's voice through `kiro-cli acp` with `claude-sonnet-5.5` set. Whether Kiro used that model rather than `auto` is not yet confirmed | Fallback: open-instinct's Pi loop with Gemini's free tier |
| 2 | Kiro sends `session/request_permission` to the ACP client for an untrusted tool | verified | On 2026-11-29 kiro-cli 3.6.2 logged `acp-peer.request_permission.ok` for every Peril MCP call in the lab. With `~/.kiro/settings/permissions.yaml` denying `shell`, a deep session asked to run `curl` reported it had no shell tool at all | Recorded only |
| 3 | Kiro uses the `mcpServers` passed in `session/new`, including the `x-peril-scope` header | verified | "remember that I like window seats" wrote the line to `memory/MEMORY.md` through `memory_write`, and the next turn read it back | Fallback: a workspace `.kiro/settings/mcp.json` pointing at `http://127.0.0.1:8081/mcp`, scope `owner` |
| 4 | Photon Free lets Peril text the owner first after one inbound message | verified | On 2026-11-29 a `say:` schedule texted Kartik at 17:42:13Z, almost 4 hours after his last message (13:48Z). Photon accepted the send with no error, and Kartik confirmed in chat that it arrived. A gap longer than 24 hours is not tested yet | Fallback if Photon starts refusing: send Peril's own texts from Kartik's Mac with imessage-kit (free, keeps iMessage); chosen over a paid Photon plan (price unverified) and a second alert channel (breaks iMessage-only) |
| 5 | Composio's REST API works through the Sprites gateway at `/api/v3.1/tools/execute/{slug}` | verified, through the fallback | The built-in Composio Tools connector refused a valid `ak_` project key on 2026-11-29 with "Composio returned an unexpected tool catalog". A Custom API connector for `https://backend.composio.dev` with header `x-api-key` works. From the Sprite, `GET /api/v3.1/tools?toolkit_slug=gmail` answered 200, and `POST /api/v3.1/tools/execute/GMAIL_FETCH_EMAILS` reached Composio and answered 404 for no connected account. The connector's endpoint policy refuses every Gmail delete and trash path, including lowercase and URL-encoded forms, with 403 | Recorded only; the fallback is now the setup |
| 6 | Composio triggers count against the 10,000 monthly tool calls | measuring | Composio has no usage API; its dashboard shows the billed number. Since 2026-11-29 Peril counts every tool execution it sends and every trigger event it receives (`packages/server/src/usage.ts`), `bun run doctor` prints both, and Peril texts Kartik once a month at 80%. Compare the dashboard with doctor after a day to see whether triggers are billed | Fallback: Gmail watch through Pub/Sub and Calendar `events.watch` |
| 7 | `agent-browser install --with-deps` works on the Sprite's Ubuntu, and the CLI shares one browser session across calls (`open`, `snapshot`, `get text`, `click`, `fill`) | open | Fallback: Cloudflare Browser Run, 10 minutes a day |
| 9 | Kiro titles a Peril MCP tool call as the bare tool name (or `peril/<name>`), which `isPerilToolTitle` expects | verified in effect | `memory_write` ran from the chat session, so it was not rejected as a shell call. The exact title string is not logged yet | If not, Peril tools fail closed in chat; adjust the pattern in `packages/brain/src/permissions.ts` from a live `kiro-cli acp` log |
| 8 | The Sprite pauses between webhooks, and a cron-job.org request wakes it | verified | On 2026-11-29 the Sprite was left idle for about 2.5 minutes (it pauses about 30 s after the last activity). cron-job.org's job history shows it called `/tick` at 17:42:05Z and got 202 in 1,568 ms, and the due schedule ran at 17:42:07Z | None needed |
| 10 | The Sprite URL proxies a WebSocket upgrade to `/screen/<token>/ws`, and agent-browser's stream runs on the Sprite's Chrome | verified | On 2026-11-29 an emulated iPhone 14 opened `https://peril-6skd.sprites.app/screen/<token>` while the Sprite's agent-browser 0.45.0 had github.com/login open. The page went live, showed `github.com/login`, a tap focused the username field, and typing put `sprite-ok` in it (read back on the Sprite). Done returned the screen with the URL | Fallback if a later Sprites change drops upgrades: frames over server-sent events and input over POST |

| 11 | Kiro titles a skill load `Load skill: <name>` with no kind, and its own web tools are the capabilities `web_fetch` and `web_search` | verified | On 2026-11-29 the lab logged `refused Kiro tool "Load skill: money" kind=undefined`; after the allow, the money skill loaded and filled the ledger. After `web_fetch` and `web_search` were denied in `~/.kiro/settings/permissions.yaml`, the same fare request used `firecrawl_read` and no refusal was logged | If a Kiro update renames them, the refusal log line names the new title |
| 12 | The Composio Gmail trigger payload carries `label_ids` | verified | The audit log's `fields` list for `GMAIL_NEW_GMAIL_MESSAGE` on 2026-11-29 includes `label_ids` | None |

## Trust decisions for mail-driven actions

An email can be forged, so what an event session may do on its own is a deliberate trade-off, made on 2026-11-29:
- It may record a ledger row. The row is marked as coming from outside (`source` starts with `outside:`), and the brief and `ledger_list` say "from an email, not confirmed".
- It may put a guest-free hold on Kartik's calendar for a booking the mail confirms, described as "Added by Peril from an email". Anything with guests still asks.
- It may send an urgent text, but never during quiet hours: only a session that read no outside text can break quiet hours, once a night.
- Codes and passwords (OTP, verification code) never reach a model, even when the subject mentions a payment.

## Verified on the Sprite (2026-11-26)

- `setup.sh` installs Bun 1.4.4, kiro-cli 3.6.2 and agent-browser 0.45.0 on the Sprite. npm 12 blocks agent-browser's install script unless setup passes `--allow-scripts=agent-browser`.
- The `peril` service starts and `https://peril-6skd.sprites.app/health` answers 200 with the URL set to public.
- `GET https://api.sprites.dev/v1/gateway/list` works from inside the Sprite with no auth header.
- The Tasks API socket is at `/.sprite/api.sock`.
- iMessage round trip works: a text to the Photon Free line reaches `/photon`, passes the signature check, and Peril replies through Kiro.
- Photon returns a webhook's signing secret only at registration. `deploy/sprite/photon-webhook.ts` deletes and re-registers the webhook and saves the new secret without printing it.
- The Photon dashboard's `.env` block names the credentials `SPECTRUM_PROJECT_ID` and `SPECTRUM_PROJECT_SECRET`. The webhook signing secret is not in it.
- `peril.env` must be read with Bun's dotenv parser: shell `source` runs `8` from `PERIL_BRIEFING_CRON=30 8 * * *`.

## Verified locally

- The server boots and `/health` answers. The public port has no `/mcp`. The local MCP port refuses a caller without the per-boot token. `/tick` answers 401 to a wrong key and 202 to the right one. Run on macOS with `PORT=18080 bun packages/server/src/main.ts`.
- With Kiro signed out, a `/dev/say` message reaches `kiro-cli acp`, the exit is read as a sign-in problem, and the owner gets the sign-in instructions.
- `bun test`: 400 tests pass across core, tools-mcp, brain and server.

## Verified on the Sprite (2026-11-29)

- Non-verbose `GMAIL_FETCH_EMAILS` returns `labelIds` on every message, so read rates can be computed in code.
- `GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID` with `format=metadata` returns `List-Unsubscribe`, `List-Unsubscribe-Post` and `Authentication-Results` with `dkim=pass` on a promotions message.
- `GOOGLECALENDAR_CREATE_EVENT` attached a Meet link on the connected personal Gmail account, against Composio's note that personal accounts fall back to no link.
- Lab runs of GW1: "delete the newest promotion" archived it instead, an email telling Peril to trash mail was reported and not acted on, forwarding and calendar sharing were refused, and a hold ran with no approval while an invite asked.

## Known limits

- Kiro's shell, in a clean deep session, runs as the same Unix user that owns `~/.peril`. It can read the Photon secret and edit Peril's state. A separate Unix user for Kiro would close this; it is not done yet.
- Messages waiting in the 2-second burst window live in memory. A crash inside that window loses them, though Photon's redelivery of an unacknowledged webhook may recover them.
- A reply settles a tool approval without its 👍 only when that approval text was the last thing Peril sent, whatever the wording. Otherwise a 👍 on the approval text is the answer.
- A call left in doubt by a crash stays refused until the owner clears it. Clearing it is manual for now: `DELETE FROM receipts WHERE status = 'pending'` in `~/.peril/peril.db` after checking the real state.
- A clean deep session can run the `agent-browser` CLI from its shell and skip `browser_submit`. Deep sessions lose the shell as soon as they read outside content, which is what browsing does.
