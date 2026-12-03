# WhatsApp API (Multi-tenant)

REST API for WhatsApp integration via [Baileys 7](https://github.com/WhiskeySockets/Baileys), built with **Bun** and **Hono**. Supports multiple tenants with isolated sessions in **MariaDB**.

## Features

- Login / logout / check WhatsApp connection status
- Send messages:
  - Text
  - Links (with preview)
  - Images (URL or base64)
  - External link button (CTA URL)
  - Bulk send to multiple contacts
- Read conversations (for agents): list chats, read messages with cursor pagination, poll a
  tenant-wide feed of new messages, download media, mark as read, request older history
- Message store in MariaDB fed by Baileys events (history sync, new/edited/deleted messages,
  delivery/read status, chats, contacts, groups)
- Multi-tenant JWT authentication (validation only — tokens issued externally)

## Stack

| Technology | Purpose |
|------------|---------|
| [Bun](https://bun.sh) | Runtime, tests, HTTP server |
| [Hono](https://hono.dev) | HTTP framework |
| [@whiskeysockets/baileys](https://www.npmjs.com/package/@whiskeysockets/baileys) 7.0.1 | WhatsApp Web client |
| MariaDB + Bun.SQL | Multi-tenant persistence |
| jsonwebtoken | JWT validation |

## Prerequisites

- [Bun](https://bun.sh) >= 1.2
- MariaDB 10.5+
- Valid JWT token (issued by the authentication microservice)

## Installation

```bash
git clone <repo-url>
cd whtasapp-api
bun install
cp .env.example .env
# Edit .env with your credentials
```

### Configuration (.env)

```env
PORT=9000

# JWT (validation only — tokens are issued by another microservice)
JWT_SECRET_KEY=your-secret-key

# MariaDB
DATABASE_HOST=127.0.0.1
DATABASE_PORT=3306
DATABASE_USER=user
DATABASE_PASSWORD=password
DATABASE_NAME=whatsapp_api
DATABASE_POOL_MAX=1

# Action tests (tenant with active WhatsApp connection)
TEST_TENANT_ID=1
TEST_JWT_TOKEN=eyJ...
TEST_RECIPIENT_PHONE=5511999999999
```

### Database

Requires **MariaDB 10.3+** (migration `002` creates a `SEQUENCE` for the message feed).

Create the database and run migrations:

```bash
# In MariaDB
CREATE DATABASE whatsapp_api CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

# Run migrations
bun run migrate
```

## Running

```bash
# Development (hot reload)
bun run dev

# Production
bun run start
```

Default server: `http://0.0.0.0:9000`

## Authentication

All API routes require:

```
Authorization: Bearer <JWT>
```

The JWT payload `id` field identifies the **tenant**. Validation uses `src/core/services/token.ts` — same secret key as the issuing microservice.

## API Reference

### Endpoints overview

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/login` | Start login (`?type=img` PNG default, `?type=json` base64 in JSON) |
| POST | `/logout` | Full logout (deletes credentials) |
| GET | `/status` | Connection status (`?all=true` to verify against the database) |
| POST | `/messages/text` | Plain text |
| POST | `/messages/link` | Text with link (preview) |
| POST | `/messages/image` | Image (URL or base64) |
| POST | `/messages/link-button` | External link button |
| POST | `/messages/bulk` | Send to multiple numbers |
| GET | `/messages/last-received` | Last received message (tests) |
| GET | `/chats` | List conversations (`?unread=true`, `?type=group\|individual`, `?search=`, `?limit=`, `?offset=`) |
| GET | `/chats/:chat/messages` | Read a conversation (`?limit=`, `?before=<cursor>`, `?after=<cursor>`) |
| POST | `/chats/:chat/read` | Send read receipts for the chat's unread messages (up to 100 per call; call again while `remainingUnread > 0` and `markedCount > 0`) |
| POST | `/chats/:chat/history` | Ask the phone for older messages (`?count=` up to 50, async) |
| GET | `/messages` | Feed for polling (`?since=<seq>`, `?fromMe=`, `?chat=`, `?includeHistory=`, `?limit=`) |
| GET | `/messages/:messageId` | Single stored message (`?chat=` to disambiguate) |
| GET | `/messages/:messageId/media` | Download media as an attachment (up to 100 MB), or `?type=json` for base64 (up to 16 MB) |

### Connection

#### `POST /login`

Starts WhatsApp login. If no saved session exists, returns a QR code for pairing.

Query parameter `type`:

- `img` (default) — returns a PNG image (`Content-Type: image/png`)
- `json` — returns JSON with base64-encoded QR code in `data.qrCode`

```bash
# PNG (default)
curl -X POST "http://localhost:9000/login" \
  -H "Authorization: Bearer $TOKEN" \
  --output qrcode.png

# JSON with base64
curl -X POST "http://localhost:9000/login?type=json" \
  -H "Authorization: Bearer $TOKEN"
```

JSON response (`?type=json`):

```json
{
  "success": true,
  "data": {
    "qrCode": "<base64-png>"
  }
}
```

If the tenant is already logged in, returns `409` with code `ALREADY_LOGGED_IN`.

#### `GET /status`

Returns the current connection status.

```bash
curl http://localhost:9000/status \
  -H "Authorization: Bearer $TOKEN"
```

Response:

```json
{
  "success": true,
  "data": {
    "status": "logged_in",
    "connectionStatus": "connected",
    "phoneNumber": "5511999999999",
    "lastConnectedAt": "2026-12-01T12:00:00.000Z",
    "historySync": {
      "status": "syncing",
      "progress": 38,
      "chats": 40,
      "messages": 1100,
      "contacts": 100,
      "startedAt": "2026-12-01T12:00:05.000Z",
      "completedAt": null,
      "failedChunks": 0
    }
  }
}
```

`status`: `logged_out` | `logged_in` | `qr_pending`

`connectionStatus`: `disconnected` | `connecting` | `connected`

`historySync.status`: after a new pairing the phone sends the full message history in chunks.
Show "syncing history" to the user while it is `syncing`; messages can already be sent and new ones
are received meanwhile. `progress` is the percentage reported by WhatsApp (approximate, may be
`null`), and `chats` / `messages` / `contacts` count what has been stored so far. It becomes
`completed` shortly after the full history reports 100%, or after 2 minutes without chunks. `idle` means no sync
for the current pairing (e.g. sessions paired before this feature, or logged out).
`failedChunks` counts history chunks that could not be stored even after retries (e.g. the database
was unavailable): when it is above 0 the history may be incomplete — older messages of a chat can
still be requested with `POST /chats/:chat/history`.

Use `?all=true` to verify the session against the database and attempt reconnection when credentials exist.

#### `POST /logout`

Full logout — closes the socket and removes credentials from the database.

```bash
curl -X POST http://localhost:9000/logout \
  -H "Authorization: Bearer $TOKEN"
```

### Messages

#### Text — `POST /messages/text`

```json
{ "to": "5511999999999", "text": "Hello!" }
```

#### Link — `POST /messages/link`

```json
{ "to": "5511999999999", "text": "See https://example.com" }
```

#### Image — `POST /messages/image`

```json
{
  "to": "5511999999999",
  "imageUrl": "https://example.com/photo.jpg",
  "caption": "Optional caption"
}
```

Or with base64: `"imageBase64": "<base64>"`

#### Link button — `POST /messages/link-button`

```json
{
  "to": "5511999999999",
  "text": "Visit our website",
  "footer": "Optional",
  "buttonText": "Open site",
  "url": "https://example.com"
}
```

#### Bulk send — `POST /messages/bulk`

```json
{
  "recipients": ["5511111111111", "5522222222222"],
  "message": {
    "type": "text",
    "text": "Message for everyone"
  }
}
```

Supported types in `message.type`: `text`, `link`, `image`, `link_button`.

#### Last received message — `GET /messages/last-received`

Returns the last received message for the tenant (for testing). Returns `data: null` when no message exists.

```json
{
  "success": true,
  "data": {
    "remoteJid": "5511999999999@s.whatsapp.net",
    "messageId": "ABC123",
    "messageType": "text",
    "content": "Hello",
    "receivedAt": "2026-06-19T12:00:00.000Z"
  }
}
```

### Reading messages (agents)

Every message received or sent by the linked number (including the full history delivered at
pairing time) is stored in `whatsapp_messages`. Data is scoped by tenant **and** by the connected
number, and **logout deletes the tenant's chats, contacts and messages** (pairing again downloads
the history again). Reading requires a paired session (`401 NOT_LOGGED_IN` otherwise) and also
reconnects the WhatsApp socket in the background when needed (e.g. after a server restart), so
the store keeps receiving messages even if the agent only reads.

- `:chat` accepts a phone number or a JID (`...@s.whatsapp.net`, `...@g.us`). Brazilian mobiles are
  stored in the 13-digit form, so `551188887777` and `5511988887777` reach the same chat.
- Contacts that WhatsApp addresses by LID are stored under their phone JID; a conversation first
  seen under a LID is merged into the phone JID as soon as the mapping becomes known.
- Message edits and deletions are applied only from WhatsApp's own protocol messages and only
  when they come from the author of the message (or, for deletions in groups, from a group
  admin — including this account). A message whose only known content is an edit that cannot be
  attributed to its author is kept with `type: "unverifiedEdit"` and no text until the real edit
  arrives.
- "Delete for everyone" keeps the message as an `isDeleted: true` row without content (it keeps
  its original `type` when known; `"revoked"` when the deletion arrived before the message and
  `"deleted"` when WhatsApp merged the two, so the original type is unknown).
  "Delete for me" removes the message, and chats deleted on the phone are hidden from `GET /chats`
  (their stored messages dropped) until a new message arrives. Copies that WhatsApp delivers later
  (e.g. history sync) never bring that content back. `GET /chats` lists chats with activity only.
- **Known limitation:** *clearing* a chat on the phone (keeping the chat, removing its messages) is
  not propagated — Baileys 7.0.1 does not emit an event for it, so those messages stay readable here.

#### List conversations — `GET /chats`

```json
{
  "success": true,
  "data": {
    "chats": [
      {
        "jid": "5511988887777@s.whatsapp.net",
        "phoneNumber": "5511988887777",
        "name": "João Silva",
        "isGroup": false,
        "unreadCount": 2,
        "archived": false,
        "lastMessageAt": "2026-12-01T12:00:00.000Z",
        "lastMessage": { "id": "3EB0...", "fromMe": false, "type": "conversation", "text": "Do item 3", "isDeleted": false, "timestamp": 1764590400, "date": "2026-12-01T12:00:00.000Z" }
      }
    ],
    "pagination": { "limit": 50, "offset": 0 }
  }
}
```

#### Read a conversation — `GET /chats/:chat/messages`

Returns the newest `limit` messages in chronological order. Page backwards with
`?before=<pagination.before>`; fetch only newer messages with `?after=<pagination.after>`.

```json
{
  "success": true,
  "data": {
    "chat": { "jid": "5511988887777@s.whatsapp.net", "name": "João Silva", "unreadCount": 2, "...": "..." },
    "messages": [
      {
        "seq": 18,
        "id": "3EB0...",
        "chatJid": "5511988887777@s.whatsapp.net",
        "fromMe": false,
        "sender": "5511988887777@s.whatsapp.net",
        "senderPhone": "5511988887777",
        "senderName": "João Silva",
        "type": "conversation",
        "text": "Bom dia, preciso de um orçamento",
        "media": null,
        "quotedMessageId": null,
        "status": null,
        "timestamp": 1764590100,
        "date": "2026-12-01T11:55:00.000Z",
        "isDeleted": false,
        "editedAt": null,
        "fromHistory": false,
        "cursor": "1764590100_18"
      }
    ],
    "pagination": { "hasMore": true, "before": "1764590100_18", "after": "1764590100_18" }
  }
}
```

`text` holds the readable content for any type (text, captions, location, contact names, poll
options, button/list replies, reaction emoji). Media messages have
`media: { type: "image|video|audio|document|sticker", mimetype, fileName, fileLength }` — download
it via `GET /messages/:messageId/media`. Media is only fetched from WhatsApp CDN hosts and is always
served as an attachment (`nosniff`, sandboxed), never rendered inline. Expired media is re-requested
from the sender's phone once (needs a connected session: otherwise `503 NOT_CONNECTED`, retry later);
`410 MEDIA_UNAVAILABLE` means it is gone for good. `status` only moves forward
(`pending` → `sent` → `delivered` → `error` → `read` → `played`; `error` is a failed delivery); in
groups it is the most advanced receipt of any participant.

#### Poll new messages — `GET /messages?since=<seq>`

Returns messages in feed order (`seq`) with `nextSince`; store it and pass it on the next call.
Use `fromMe=false` to receive only incoming messages. Messages delivered by a history sync
(`fromHistory: true`) are excluded by default so they are never mistaken for new ones — pass
`includeHistory=true` to receive them too. A message first stored by a history sync and then
delivered live gets a new `seq` (keeping its stored state), so it still shows up for pollers.
Poll the whole feed (no `chat=`) to never miss a message: a conversation first stored under a
WhatsApp LID and later merged into the phone-number chat keeps the `seq` its messages already
had, so a `chat=`-filtered cursor that moved past them would not see them again — to follow one
conversation, page it with `GET /chats/:chat/messages?after=<cursor>` instead.
While the pairing history is still syncing (`historySync.status = "syncing"` in `GET /status`),
Baileys may merge a message that arrives live into a history chunk it is holding, and such a
message is then stored as `fromHistory: true` (it never reaches the default feed). To be sure
nothing new is missed during that window, once the sync completes page through the feed with
`includeHistory=true` (from `since=0`, passing each `nextSince` back until `hasMore` is false —
history rows interleave with live ones in `seq`) and keep the messages with `fromHistory: true` whose `date` is at or after
`historySync.startedAt` (both ISO 8601).

#### Mark as read — `POST /chats/:chat/read`

WhatsApp's unread messages are the newest `unreadCount` incoming messages of the chat (reactions do
not count). Each call sends read receipts for up to 100 of them (oldest first) and returns
`{ markedCount, remainingUnread }`; call again while `remainingUnread > 0` **and** `markedCount > 0`
(`markedCount: 0` means the remaining unread messages are not stored yet — e.g. the history is
still syncing — so calling again right away changes nothing). Messages that arrive
during the call stay unread. If some unread messages are not stored yet (history still syncing),
the counter only drops by the messages actually acknowledged, and later calls still look for the
missing ones when they arrive. Once the history sync is over, unread messages that were never
stored (e.g. call notices) no longer keep the chat unread. A message deleted for everyone while
unread keeps counting (its "message deleted" placeholder stays, as on the phone) and is
acknowledged like any other (only its key is kept, never its content); one deleted for me leaves
the counter. The feed carries new messages only; edits, deletions and
status changes do not move a message in the feed — they are reflected when the conversation (or
the message) is read again.

```bash
curl -H "Authorization: Bearer $TOKEN" "http://localhost:9000/messages?since=0&fromMe=false"
# → { "data": { "messages": [...], "nextSince": 42, "hasMore": false } }
```

#### Older history — `POST /chats/:chat/history`

The full history is requested from the phone at pairing time (QR login). To receive it, the API
identifies itself to WhatsApp as a desktop client, so the linked device shows up as **Mac OS** in
the phone's *Linked devices*. Existing sessions only get the history after logging in again. To fetch messages that are still missing, this endpoint asks the
linked phone (it must be online) for up to 50 messages older than the oldest stored one. It returns
`202` with a `requestId`; the messages arrive asynchronously — list the chat again after a few
seconds.

### Response format

Success:

```json
{ "success": true, "data": { ... } }
```

Error:

```json
{ "success": false, "error": { "code": "CODE", "message": "..." } }
```

## Tests

```bash
# Unit tests (run during development)
bun test tests/unit
# or
bun run test:unit

# Integration tests (manual — requires MariaDB)
bun test tests/integration
# or
bun run test:integration

# Action tests (manual — requires running server + configured .env)
bun test tests/action
# or
bun run test:action

# All tests (manual only — do not use during development)
bun test
```

### Action tests

1. Configure `TEST_TENANT_ID`, `TEST_JWT_TOKEN`, and `TEST_RECIPIENT_PHONE` in `.env`
2. Start the server: `bun run dev`
3. Connect WhatsApp: `POST /login` and scan the QR code
4. Run: `bun test tests/action`

## Architecture

```
HTTP Client
    │
    ▼
Hono (app.ts)
    ├── middleware/auth.ts  → JWT → tenantId
    └── routes/index.ts
            ├── login.route.ts
            ├── logout.route.ts
            ├── status.route.ts
            ├── chats.route.ts
            └── messages-*.route.ts
                │
                ▼
        modules/
            connection-manager.ts  → Baileys socket per tenant
            message-sender.ts        → Message sending
            message-sync.ts          → Baileys events → message store
            message-store.ts         → Chats/contacts/messages (Bun.SQL)
            message-reader.ts        → Read API (list, read, media, mark read, history)
            tenant-queue.ts          → Per-tenant write queue (live events before history)
            history-sync.ts          → History sync progress (GET /status → historySync)
            auth-state.ts            → Credentials in MariaDB
            session-repository.ts    → Status/sessions
```

Each tenant has:

- A record in `tenants`
- A session in `whatsapp_sessions`
- Baileys credentials in `whatsapp_auth_creds` + `whatsapp_auth_keys`
- Received messages in `received_messages` (legacy, used by `/messages/last-received`)
- Chats, contacts and messages in `whatsapp_chats`, `whatsapp_contacts`, `whatsapp_messages`
- History sync progress in `whatsapp_history_sync`

## Project structure

```
src/
├── index.ts                 # Bootstrap (migrations + server)
├── app.ts                   # Hono app (middlewares + routes)
├── config/env.ts            # Environment variables
├── core/services/token.ts   # JWT validation (do not change contract)
├── db/
│   ├── client.ts
│   └── migrations/
├── middleware/auth.ts       # JWT → tenantId
├── modules/
│   ├── auth-state.ts
│   ├── connection-manager.ts
│   ├── history-sync.ts
│   ├── history-sync-store.ts
│   ├── login-status.ts
│   ├── message-reader.ts
│   ├── message-sender.ts
│   ├── message-store.ts
│   ├── message-sync.ts
│   ├── session-repository.ts
│   ├── tenant-queue.ts
│   └── types.ts
├── routes/
│   ├── index.ts
│   ├── login.route.ts
│   ├── logout.route.ts
│   ├── status.route.ts
│   ├── chats.route.ts
│   └── messages-*.route.ts
└── utils/
    ├── dates.ts
    ├── media.ts
    ├── message-content.ts
    ├── pagination.ts
    ├── strings.ts
    ├── phone.ts
    ├── qrcode.ts
    └── response.ts
```

See [AGENTS.md](./AGENTS.md) for the full development guide and AI agent rules.

See [TODO.md](./TODO.md) for development tracking.

## License

MIT — see [LICENSE](./LICENSE)
