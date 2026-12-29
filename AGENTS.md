# AGENTS.md — Guide for AI Agents

This document guides AI agents (Cursor, Copilot, etc.) when working in this repository.

## Overview

Multi-tenant WhatsApp API built with **Bun**, **Hono**, and **Baileys 7** (`@whiskeysockets/baileys@7.3.1`). Each tenant is identified by the JWT `id` field (validated in `src/core/services/token.ts`). **This API does not issue tokens** — it only validates tokens issued by another microservice.

## Mandatory rules

### Code and architecture

1. **Always follow best practices** — readable, typed code with clear responsibilities and easy maintenance.
2. **Module separation** — each domain in its own folder (`src/modules/whatsapp/`, `src/db/`, etc.).
3. **Routes in separate files** — one route file per domain in `src/routes/` (e.g. `whatsapp.routes.ts`, `health.routes.ts`).
4. **Utilities grouped by type** — helper functions in `src/utils/` by category:
   - `utils/strings.ts` — string manipulation
   - `utils/phone.ts` — phone/JID normalization
   - `utils/response.ts` — standardized HTTP responses
   - New helpers: create a file per type (`utils/dates.ts`, `utils/validation.ts`, etc.), **not** a generic `helpers.ts`.
5. **Multi-tenant everywhere** — every query and business logic must filter/isolate by `tenantId`.
6. **Do not create JWT tokens** — use only `Token.verify()` from the existing service.
7. **Minimal scope** — change only what is necessary; do not refactor unrelated code.

### Database

- Use native **Bun.SQL** (`import { SQL } from 'bun'`) via `src/db/client.ts`.
- New tables/columns: add a numbered migration in `src/db/migrations/`.
- Run migrations: `bun run migrate`.

### WhatsApp / Baileys

- Version: `@whiskeysockets/baileys@7.3.1` (Baileys 7). `sharp` is a direct dependency (Baileys made it
  optional in 7.1.1): it generates image and link-preview thumbnails.
- Sessions persisted in MariaDB (`auth-state.ts`), not loose files in production. The key store accepts any
  key type (Baileys 7.2 stores message secrets under `message-secret`) and implements `listIds`, which
  Baileys uses to drop the secrets of deleted/cleared chats.
- Interactive link button: `cta_url` via `nativeFlowMessage` + `relayMessage`.
- Message receiving: legacy minimal table for tests (`connection-manager.ts` → `received_messages`).
- Message store for reading (agents): `message-sync.ts` subscribes to Baileys events and persists into
  `whatsapp_chats` / `whatsapp_contacts` / `whatsapp_messages` via `message-store.ts` (Bun.SQL);
  `message-reader.ts` holds the read logic used by `chats.route.ts` and `messages-read.route.ts`.
  Chats are keyed by phone JID when the LID→PN mapping is known; the raw `WAMessage` is kept
  (`BufferJSON`) for media download, read receipts and on-demand history anchors.
- Store rows are scoped by `tenant_id` **and** `account` (canonical digits of the connected number);
  logout/invalid session wipes the tenant's store (`clearTenantStore`). Message identity is
  `(chat_jid, message_id, from_me)`. Edits/deletes are applied ONLY from raw protocol messages
  (`messages.upsert`), never from `messages.update` payloads (Baileys' event buffer can pair one
  member's key with another's content), and only for the original author (group admins may delete).
  Brazilian mobiles are stored in the 13-digit form (`canonicalJid` / `resolveChatJid`).
- Feed order is `feed_seq` (MariaDB SEQUENCE `whatsapp_feed_seq`, MariaDB 10.3+), assigned after
  each write and re-assigned when a history message arrives live.
- `changed_at` (ms) drives `GET /chats/changes`: any write that changes what a reader sees sets it to
  NULL, and `assignChangedAt` stamps it right after. New store writes must do the same. Delivery/read
  status is not a change. The reader skips the last `CHANGE_SETTLE_MS` so a poller never passes a row
  still being written.
- Scheduled messages arrive first as an encrypted `conditionalRevealMessage`, which is ignored; Baileys
  delivers the real message (same id) at its time.
- Store writes run in `tenant-queue.ts`: one task at a time per tenant, realtime events before
  history chunks; the logout wipe drops pending history. A revoke/edit whose target is not stored
  leaves a tombstone / an editor-attributed row (`insertMessagesIfAbsent`, never overwrites).
  Delete-for-me stores the key in `whatsapp_deleted_keys`; deleting a chat stores `cleared_at`
  (newest stored row) and `history_cleared_at` (processing time, history copies only). Both are
  enforced in the same per-batch transaction as every insert, which also recomputes the chat's
  `last_message_at` from the rows that remain, so late copies never resurrect content.
- `realtime.ts`: `GET /events` WebSocket, handled in `index.ts` before Hono. It only says that an
  individual conversation of the tenant changed; never add content to it (any employee's browser holds
  the JWT). `MessageSync.enqueue` announces after the task, from the chats passed to it.
- `session-guard.ts`: logout/invalidation bumps a per-tenant generation; a connection attempt that
  started earlier never opens a socket nor saves credentials.
  Clearing a chat on the phone is NOT propagated (Baileys 7.3.1 emits no event for it — see TODO).
  The chat unread baseline comes only from history snapshots (`unread_initialized`; a read on the
  phone also sets it, an API mark-read never does — while the snapshot may still come, the rows it
  reads stay acknowledged so the snapshot's older unread messages remain reachable).
  Mark-read window = `unread_count + unread_acknowledged` (rows read through the API while other
  unread messages were missing); any absolute unread value resets `unread_acknowledged`.
  Deleted-for-everyone placeholders keep their slot and only their key (`raw` = key + time), so
  mark-read still acknowledges them; a tombstone (`revoked`) has no slot until its original arrives; a row
  deleted for me inside the window lowers the matching counter, once per key (`unread_released`,
  also applied when a history copy of an already deleted key arrives).
  History chunks never override a chat name / archived state or contact names already set live
  (per field: `name_live`, `archived_live`; contacts `meta_live`) but fill fields still empty.
  A LID chat folded into its phone chat adds both unread counters minus the messages unread in both.
- `connection-manager.ts`: sockets closed on purpose are tracked per socket (`retiredSockets`);
  their late events are ignored, and a logged-out session's socket never feeds `MessageSync`
  (`isSessionCurrent`). Collaborators are injectable (`ConnectionDeps`) for unit tests.
  Only 401/403 invalidate the session (and wipe the store); other closes reconnect with backoff
  (3 s → 5 min), except 440 (`connectionReplaced`: another client took over). Reads only call
  `reconnectInBackground` (never bypasses the backoff nor a 440 stop); explicit actions use
  `ensureConnected`.
- Full history is always requested at pairing (`syncFullHistory: true` + `Browsers.windows('Desktop')`,
  required by WhatsApp for FULL history; `Browsers.macOS('Desktop')` is closed with 428 before the
  QR, Baileys issue #2880). Its progress is tracked by `history-sync.ts`
  (`whatsapp_history_sync`) and exposed as `historySync` in `GET /status`; completion is inferred
  (FULL at 100% + short pause, or 2 min without chunks).
- The WhatsApp Web revision comes from `fetchLatestWaWebVersion` (asks WhatsApp), not from
  `fetchLatestBaileysVersion` (Baileys' repository; a lagging revision is refused with 405).
- `status@broadcast` (contacts' stories) is never stored, neither in `received_messages` nor in the store.
- Media downloads only contact `*.whatsapp.net` hosts (`utils/media.ts`), check the media MAC
  (a mismatch errors the stream: `MEDIA_DOWNLOAD_FAILED`) and are size-capped.

### Tests

- Framework: **Bun test** (`bun test`).
- After each implementation, run **only unit tests** (`bun test tests/unit`) and fix failures.
- **Do not run integration or action tests during development** — they hang or depend on external services (MariaDB, running server, WhatsApp). Run them **manually** when needed.
- Structure:
  - `tests/unit/` — pure functions and isolated modules (mocks). **Run automatically after changes.**
  - `tests/integration/` — HTTP routes with Hono app. **Manual only** (`bun test tests/integration`).
  - `tests/action/` — real tests (requires `.env` with `TEST_TENANT_ID`, `TEST_JWT_TOKEN`, `TEST_RECIPIENT_PHONE`). **Manual only** (`bun test tests/action`).
- New modules must have corresponding **unit** tests.

## Folder structure

```
src/
├── index.ts                 # Bootstrap (migrations + server)
├── app.ts                   # Hono app (middlewares + routes)
├── config/env.ts            # Environment variables
├── core/services/token.ts   # JWT validation (do not change contract)
├── db/
│   ├── client.ts
│   └── migrations/
├── middleware/
│   ├── auth.ts              # JWT → tenantId
│   └── service-key.ts       # X-Service-Key (reading conversations)
├── modules/whatsapp/
│   ├── auth-state.ts        # Baileys auth in MariaDB
│   ├── connection-manager.ts
│   ├── message-sender.ts
│   ├── session-repository.ts
│   └── types.ts
├── routes/
│   ├── health.routes.ts
│   └── whatsapp.routes.ts
└── utils/
    ├── strings.ts
    ├── phone.ts
    └── response.ts
tests/
├── unit/
├── integration/
├── action/
└── helpers/
```

## Main endpoints

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/whatsapp/login` | Start login (`?type=img` PNG default, `?type=json` base64 in JSON) |
| POST | `/whatsapp/logout` | Full logout (deletes credentials) |
| GET | `/whatsapp/status` | Connection status |
| POST | `/whatsapp/messages/text` | Plain text |
| POST | `/whatsapp/messages/link` | Text with link (preview) |
| POST | `/whatsapp/messages/image` | Image (URL or base64) |
| POST | `/whatsapp/messages/media` | Image, audio, voice message or any document (base64) |
| POST | `/whatsapp/messages/link-button` | External link button |
| POST | `/whatsapp/messages/bulk` | Send to multiple numbers |
| GET | `/whatsapp/messages/last-received` | Last received message (tests) |
| GET | `/whatsapp/chats` | List conversations (unread/type/search filters) |
| GET | `/whatsapp/chats/changes` | Conversations changed since a date (`since`, `chat` list, `from`, `until`) |
| GET | `/whatsapp/chats/:chat/messages` | Read a conversation (cursor pagination `before`/`after`) |
| POST | `/whatsapp/chats/:chat/read` | Mark chat as read (read receipts) |
| POST | `/whatsapp/chats/:chat/history` | Request older messages from the phone (async) |
| GET | `/whatsapp/messages` | Tenant-wide feed for polling (`since=<seq>`) |
| GET | `/whatsapp/messages/:messageId` | Single stored message |
| GET | `/whatsapp/messages/:messageId/media` | Download message media |
| GET | `/health/health` | Health check |

All `/whatsapp/*` routes require the `Authorization: Bearer <JWT>` header. Reading conversations
(`/chats/*` and `GET /messages*`) also requires `X-Service-Key` (`SERVICE_API_KEY`), because the JWT
reaches browsers. There is no public route and no route that issues tokens.

`read-token.ts` validates the read token the calling backend signs for an AI agent (key derived from
`SERVICE_API_KEY`, one tenant, one chat, short life; README "Conversation read token"). `authMiddleware`
accepts it only for the paths in `readTokenAllows` and sets `readChatJid`; reading handlers must use that
chat. A new reading route stays closed to read tokens unless it is added there with its chat check.

## Useful commands

```bash
bun install          # Install dependencies
bun run dev          # Development with watch
bun run start        # Production
bun run migrate      # Run migrations
bun test tests/unit          # Unit tests (run after changes)
bun test tests/integration   # Integration tests (manual only)
bun test tests/action        # Action tests (manual only)
bun test                     # All tests (manual only — do not use during development)
```

## Deploy

Push to the `release` branch runs `.github/workflows/deploy-release.yml`: unit tests, then
`scripts/deploy-release.sh` (rsync to `~/whatsapp` on bg-api-us with a backup in
`~/backups/whatsapp1`, `bun install`, `bun run migrate`, recreate the `whatsapp-api` container).
Secrets: `DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_PORT`, `DEPLOY_KNOWN_HOSTS`.
The server's `.env` is never overwritten.

## API response conventions

Success:
```json
{ "success": true, "data": { ... } }
```

Error:
```json
{ "success": false, "error": { "code": "CODE", "message": "..." } }
```

## What NOT to do

- Do not commit `.env` or credentials.
- Do not use `useMultiFileAuthState` in production (use `auth-state.ts` with MariaDB).
- Do not add JWT creation/refresh endpoints.
- Do not mix business logic inside route handlers — delegate to modules.
- Do not skip unit tests after implementations.
- Do not run `tsc` (nor `bunx tsc`): Bun runs TypeScript directly. Validate changes with `bun test tests/unit`.
- Do not run `bun test`, `bun test tests/integration`, or `bun test tests/action` during development — they hang or require external dependencies.
