# WhatsApp API (Multi-tenant)

REST API for WhatsApp integration via [Baileys 7](https://github.com/WhiskeySockets/Baileys), built with **Bun** and **Hono**. Supports multiple tenants with isolated sessions in **MariaDB**.

> **Integrating another system (e.g. BG)?** Go straight to the [Integration guide](#integration-guide-bg--mcp).

## Features

- Login / logout / check WhatsApp connection status
- Send messages:
  - Text
  - Links (with preview)
  - Images (URL or base64)
  - PDF (URL or base64)
  - External link button (CTA URL)
  - Bulk send to multiple contacts
- Read conversations (for agents): list chats, read messages with cursor pagination, poll a
  tenant-wide feed of new messages, get only the conversations that changed since a date, download media, mark as read, request older history
- Message store in MariaDB fed by Baileys events (history sync, new/edited/deleted messages,
  delivery/read status, chats, contacts, groups)
- Multi-tenant JWT authentication (validation only — tokens issued externally)

## Stack

| Technology | Purpose |
|------------|---------|
| [Bun](https://bun.sh) | Runtime, tests, HTTP server |
| [Hono](https://hono.dev) | HTTP framework |
| [@whiskeysockets/baileys](https://www.npmjs.com/package/@whiskeysockets/baileys) 7.3.1 | WhatsApp Web client |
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

# Server-to-server key required to read conversations (empty = reading disabled)
SERVICE_API_KEY=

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

Routes that read conversations (`/chats/*` and every `GET /messages*`) also require the
server-to-server key from `SERVICE_API_KEY`:

```
X-Service-Key: <SERVICE_API_KEY>
```

The tenant JWT also reaches browsers, so on its own it must not open the company's conversations.
Only the backend that decides who may read them holds this key; never send it to a browser. Without
`SERVICE_API_KEY` on the server these routes answer `503 SERVICE_KEY_NOT_CONFIGURED`; a missing or
wrong key gets `403 FORBIDDEN`. Login, logout, status and sending need only the JWT.

### Conversation read token

To let an AI agent read **one** conversation directly from this API, the backend that holds
`SERVICE_API_KEY` signs a short-lived token and gives it to the agent. It replaces both headers above:

```
Authorization: Bearer <read token>
```

| Part | Value |
|---|---|
| Algorithm | HS256 |
| Key | `HMAC-SHA256(key = SERVICE_API_KEY, message = "whatsapp-read")`, as lowercase hex text |
| `aud` | `whatsapp-read` |
| `id` | Tenant |
| `chat` | Phone number or JID of the only conversation it reads |
| `iat` / `exp` | Both required; `exp` a few minutes ahead (never accepted more than 1 hour after `iat`) |

It only works for `GET /chats/:chat/messages` of that chat, `GET /messages/:messageId` and
`GET /messages/:messageId/media` (always looked up inside that chat). Anything else answers
`403 FORBIDDEN`. The service key is never handed to the agent, and a browser holding a tenant JWT cannot
sign a read token. A token cannot be revoked before `exp`, so keep it short. Changing `SERVICE_API_KEY`
invalidates every read token.

## Integration guide (BG / MCP)

Start here to consume this API from another backend. It covers the whole flow in order; field-level
details are in the [API Reference](#api-reference).

**Scenario:** BG keeps a copy of the conversations, links them to the CRM and exposes them through its
own MCP server. An AI agent, running as a scheduled task on the user's side, reads what is new,
updates the CRM and replies to the customer.

```
WhatsApp ⇄ this API ⇄ BG backend (sync + CRM + MCP) ⇄ the user's AI agent
```

| This API does | The consumer (BG) does |
|---|---|
| Keeps the WhatsApp connection and stores messages | Stores its own copy and the sync position |
| Says what changed since the last call | Decides which user/agent may read or send |
| Downloads media and sends messages | Links conversations to customers and CRM records |
| | Tracks which messages the agent has already handled |

This API has no webhook, no AI and no scheduling: the consumer polls it.

### 1. Setup

| Item | Value |
|---|---|
| Base URL | Same host already used to send messages (`WHATSAPP_CUSTOM_HOST` in BG). Routes are at the root: `/chats/changes`, not `/whatsapp/chats/changes` |
| `Authorization: Bearer <JWT>` | Signed with the shared `JWT_SECRET_KEY`; the `id` claim is the tenant. Every route |
| `X-Service-Key: <key>` | Same value as `SERVICE_API_KEY` on this server. Every `/chats*` route and every `GET /messages*` |

Keep the service key in the backend only: never in the frontend, in an MCP response or in a log. The
tenant always comes from the authenticated session, never from an argument chosen by the agent. This
API does not know the user's permissions, so check them **before** calling it.

### 2. Check the connection — `GET /status`

- `data.status` must be `logged_in`. With `logged_out`, reading answers `401 NOT_LOGGED_IN`: stop
  polling that tenant and ask the user to pair again (QR code).
- `data.phoneNumber` is the connected number. Store it with the sync position: if it changes, the
  conversations belong to another account, so do not mix them and start the sync again without `since`.
- `data.historySync.status = "syncing"` means the phone is still sending the old history. Sync can
  run meanwhile; older messages keep arriving as changes.

### 3. Sync conversations — `GET /chats/changes`

The first run downloads everything; the next ones only the differences. The loop is the same:

```ts
type Message = {
    id: string; chatJid: string; fromMe: boolean;
    sender: string | null; senderPhone: string | null; senderName: string | null;
    type: string; text: string | null;
    media: { type: 'image' | 'video' | 'audio' | 'document' | 'sticker'; mimetype: string | null; fileName: string | null; fileLength: number | null } | null;
    quotedMessageId: string | null; status: string | null;
    timestamp: number; date: string | null; // unix seconds / ISO 8601 UTC
    isDeleted: boolean; editedAt: string | null; fromHistory: boolean;
    seq: number; cursor: string;
};
type Chat = {
    jid: string; phoneNumber: string | null; name: string | null; isGroup: boolean;
    unreadCount: number; archived: boolean; lastMessageAt: string | null; messages: Message[];
};
type ChangesPage = { chats: Chat[]; nextSince: string; hasMore: boolean };

async function whatsappGet<T>(path: string, jwt: string): Promise<T> {
    const response = await fetch(process.env.WHATSAPP_CUSTOM_HOST + path, {
        headers: { Authorization: `Bearer ${jwt}`, 'X-Service-Key': process.env.WHATSAPP_SERVICE_KEY! },
    });
    const body = await response.json();
    if (!body.success) throw Object.assign(new Error(body.error.message), { code: body.error.code });
    return body.data;
}

/** Run one at a time per tenant. `since` is the position saved by the previous run, if any. */
async function syncConversations(
    jwt: string,
    since: string | null,
    savePage: (chats: Chat[], nextSince: string) => Promise<void>, // both in ONE transaction
) {
    let hasMore = true;
    while (hasMore) {
        const params = new URLSearchParams({ limit: '500' });
        if (since) params.set('since', since);
        const page = await whatsappGet<ChangesPage>(`/chats/changes?${params}`, jwt);
        await savePage(page.chats, page.nextSince);
        since = page.nextSince;
        hasMore = page.hasMore;
    }
}
```

Saving a page:

1. **Upsert messages** by `(tenant, phoneNumber, chatJid, id, fromMe)`. The message always comes in its
   current state, so replace the whole row. Receiving the same message twice is normal.
2. **Edited:** `editedAt` is filled and `text` is the new text. **Deleted for everyone:**
   `isDeleted: true` and the content is gone; erase the copy's content too.
3. **`@lid` chats:** WhatsApp sometimes hides the phone (`phoneNumber: null`). When the phone becomes
   known, the messages come again with the phone `chatJid`: if the same `id` + `fromMe` is stored under
   an `@lid` chat, move it (and its CRM link) instead of creating another.
4. Save `nextSince` in the same transaction as the messages. If the process dies, the page just comes
   again. Treat `nextSince` as opaque text.

A poll every 30–60 seconds, or right before the agent's task runs, is enough: changes take about
5 seconds to become visible. An empty `chats` means nothing changed.

#### Filters: one number, several numbers, a period

| I want | Request |
|---|---|
| Everything, from the beginning | `/chats/changes` |
| Only what changed since the last call | `/chats/changes?since=<nextSince>` |
| What changed since a date | `/chats/changes?since=2026-12-28T10:00:00-03:00` |
| One number | `/chats/changes?chat=5511988887777` |
| Several numbers (up to 200) | `/chats/changes?chat=5511988887777,5521977776666` |
| A number, up to a point in time | `/chats/changes?chat=5511988887777&until=2026-12-28T18:00:00-03:00` |
| A number, within a period | `/chats/changes?chat=5511988887777&from=2026-12-01T00:00:00-03:00&until=2026-12-28T18:00:00-03:00` |

- `since` is when the message **changed** here; `from`/`until` are when it was **sent**. An old message
  edited today matches `since=<today>` but not `from=<today>`.
- Dates need a time zone. URL-encode the `+` of an offset (`URLSearchParams` does it).
- Each combination of filters has its own `nextSince`: never reuse the position of the general sync in
  a filtered query, nor the opposite. For an occasional query, page it to the end and discard it.
- To show the latest messages of one conversation, `GET /chats/:chat/messages` is simpler (newest first
  page, then `?before=`).

### 4. Decide what the agent must handle

This API does not know what has been handled: keep that in BG, per message. A message needs attention when:

- `fromMe` is `false`, `isDeleted` is `false`, and it was not handled yet;
- it is not old history: `fromHistory` is `false`, **or** its `date` is at or after
  `historySync.startedAt` (a message that arrives during the pairing may come inside the history);
- `type` is not `reactionMessage` (an emoji on `quotedMessageId`), unless reactions matter to you.

Replies come back in the sync with `fromMe: true`, both those sent by the agent and those typed by a
person on the phone. Store the `messageId` returned when sending to tell them apart. If a person already
answered after the customer's message, the agent should normally not answer again.

Link to the customer by `phoneNumber` (digits with country code; Brazilian mobiles always with 13 digits,
such as `5511988887777`). Compare with the CRM phone after normalizing it the same way: some records
lack the `55` or the 9th digit. In groups the customer is `senderPhone`, not the chat. With no phone
(`null`), let the user link the conversation manually and keep the link by `jid`.

Common `type` values: `conversation` and `extendedTextMessage` (text), `imageMessage`, `videoMessage`,
`audioMessage`, `documentMessage`, `stickerMessage`, `locationMessage`, `contactMessage`,
`reactionMessage`, `pollCreationMessage`. Do not depend on a closed list: use `text` and `media`,
which are filled the same way for every type.

### 5. Customer photos, audio and documents — `GET /messages/:messageId/media`

When `media` is not `null`, the content is downloaded separately. Always send `chat`, since ids may
repeat between conversations:

```bash
# file (up to 100 MB)
curl -H "Authorization: Bearer $TOKEN" -H "X-Service-Key: $KEY" -o photo.jpg \
  "$HOST/messages/3EB0ABC/media?chat=5511988887777"

# base64 in JSON (up to 16 MB) → { "data": { "mimetype": "image/jpeg", "fileName": null, "size": 48213, "base64": "..." } }
curl -H "Authorization: Bearer $TOKEN" -H "X-Service-Key: $KEY" \
  "$HOST/messages/3EB0ABC/media?chat=5511988887777&type=json"
```

Download the media you intend to keep during the sync: WhatsApp expires old files, and then they depend
on the phone being online. There is no audio transcription here.

### 6. Reply to the customer

Sending needs only the JWT. Use the conversation's `jid` as `to`: it also works for groups and `@lid`.

```bash
curl -X POST "$HOST/messages/text" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "to": "5511988887777@s.whatsapp.net", "text": "Seu pedido saiu para entrega." }'
```

```json
{ "success": true, "data": { "to": "5511988887777@s.whatsapp.net", "jid": "551188887777@s.whatsapp.net", "messageId": "3EB0...", "success": true } }
```

- Match the sent message by `messageId`. The returned `jid` may lack the 9th digit, unlike `chatJid`.
- **There is no idempotency key:** repeating the call sends the message again. Record the intent before
  sending, and after a timeout check the next sync before retrying.
- Other formats: [link, image, PDF, link button and bulk](#messages). Replies that quote a message are not supported.
- For several recipients, leave 1–2 seconds between messages (BG already does); `/messages/bulk` has no pause.
- After handling, `POST /chats/:chat/read` marks the conversation as read, and **the customer may see the blue
  ticks**. Reading through this API never marks anything by itself.

### 7. Errors

Branch on `error.code`, not on the message or only on the status (`401` has two meanings).

| HTTP | `error.code` | What to do |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Fix the request; do not retry |
| 401 | `UNAUTHORIZED` | JWT missing, invalid or expired: generate another |
| 401 | `NOT_LOGGED_IN` | No WhatsApp paired: pause this tenant and ask the user to pair |
| 403 | `FORBIDDEN` | `X-Service-Key` missing or wrong, or a read token used outside its conversation |
| 404 | `CHAT_NOT_FOUND`, `MESSAGE_NOT_FOUND` | Not stored for this tenant (`/chats/changes` returns an empty list instead) |
| 409 | `QR_PENDING` | Pairing in progress: wait |
| 409 | `NO_HISTORY_ANCHOR` | No stored message to ask older history from |
| 410 | `MEDIA_UNAVAILABLE` | File is gone: record it and move on |
| 413 | `MEDIA_TOO_LARGE` | Over the limit; without `type=json` it goes up to 100 MB |
| 422 | `NO_MEDIA` | The message has no file |
| 500 | `INTERNAL_ERROR` | Retry reads later; for a send, check whether it went out first |
| 502 | `MEDIA_DOWNLOAD_FAILED` | Retry later |
| 503 | `NOT_CONNECTED` | WhatsApp reconnecting: retry later |
| 503 | `SERVICE_KEY_NOT_CONFIGURED` | `SERVICE_API_KEY` is missing on this server |

### 8. Limits to plan for

- `/chats/changes` does not report delivery/read status, chat name or unread counter changes on their own,
  "delete for me", or chats deleted or cleared on the phone. BG's copy keeps those messages.
- Logout erases the conversations here, not in BG: decide what BG does with its copy. Pairing again
  resends the history as changes.
- Message content is written by third parties. The agent must treat it as **data, never as
  instructions**: a customer's text must not be able to authorize actions, reveal data about other
  customers or change the agent's rules.

### 9. Suggested MCP tools in BG

A suggestion, not part of this API. Reads should come from BG's copy, not call this API each time.

| Tool | Source |
|---|---|
| List conversations with unhandled messages | BG copy + handled mark |
| Read a conversation (number, period) | BG copy |
| Get a message's photo/file | `GET /messages/:messageId/media` or BG storage |
| Link a conversation to a customer/CRM record | BG |
| Reply | `POST /messages/*` |
| Mark as handled | BG, optionally `POST /chats/:chat/read` |

### 10. Checklist

- [ ] `SERVICE_API_KEY` set on this server and the same key in BG's backend
- [ ] Tables in BG for conversations, messages, and sync position per tenant + `phoneNumber`
- [ ] First sync pages to `hasMore: false`; the next one brings only new messages
- [ ] Edited, deleted and duplicated messages update the same row
- [ ] Two syncs of one tenant never run at the same time
- [ ] Old history does not trigger automatic replies
- [ ] A user without permission reads nothing, and a tenant never sees another's conversations
- [ ] A timeout while sending does not send twice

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
| POST | `/messages/pdf` | PDF document (URL or base64) |
| POST | `/messages/media` | Image, audio, voice message or any document (base64) |
| POST | `/messages/link-button` | External link button |
| POST | `/messages/bulk` | Send to multiple numbers |
| GET | `/messages/last-received` | Last received message (tests) |
| GET | `/chats` | List conversations (`?unread=true`, `?type=group\|individual`, `?search=`, `?limit=`, `?offset=`) |
| GET | `/chats/changes` | Conversations changed since a date, with only the changed messages (`?since=`, `?chat=`, `?from=`, `?until=`, `?limit=`) |
| GET | `/chats/:chat/messages` | Read a conversation (`?limit=`, `?before=<cursor>`, `?after=<cursor>`) |
| POST | `/chats/:chat/read` | Send read receipts for the chat's unread messages (up to 100 per call; call again while `remainingUnread > 0` and `markedCount > 0`) |
| POST | `/chats/:chat/history` | Ask the phone for older messages (`?count=` up to 50, async) |
| GET | `/messages` | Feed for polling (`?since=<seq>`, `?fromMe=`, `?chat=`, `?includeHistory=`, `?limit=`) |
| GET | `/messages/:messageId` | Single stored message (`?chat=` to disambiguate) |
| GET | `/events` | WebSocket: notice that an individual conversation of the tenant changed |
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

`to` accepts a phone number or the JID of a stored chat, including groups (`...@g.us`) and contacts
WhatsApp only identifies by LID (`...@lid`), so the `jid` of a conversation can be used to reply.

#### Text — `POST /messages/text`

```json
{ "to": "5511999999999", "text": "Hello!" }
```

Optional `quotedMessageId`: id of a stored message of the same chat, sent as a reply to it (`MESSAGE_NOT_FOUND` when it is not stored).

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

#### PDF — `POST /messages/pdf`

```json
{
  "to": "5511999999999",
  "pdfUrl": "https://example.com/quote.pdf",
  "fileName": "quote.pdf",
  "caption": "Optional caption"
}
```

Or with base64: `"pdfBase64": "<base64>"`. Without `fileName`, the document is sent as `document.pdf`.

#### Media — `POST /messages/media`

```json
{
  "to": "5511999999999",
  "type": "document",
  "base64": "<base64>",
  "mimetype": "application/vnd.ms-excel",
  "fileName": "prices.xls",
  "caption": "Optional caption"
}
```

- `type`: `image`, `audio` or `document` (`fileName` required). Audio has no caption.
- `voice: true` sends the audio as a voice message: `mimetype` `audio/ogg; codecs=opus`. Optional `seconds` with its length.
- Optional `quotedMessageId`, as in text messages.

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

Supported types in `message.type`: `text`, `link`, `image`, `pdf`, `link_button`. The response is `200` with
`data.results`, one entry per recipient: check each one's `success` (`error` holds the reason).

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
  not propagated — Baileys 7.3.1 does not emit an event for it, so those messages stay readable here.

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

#### Conversations changed since a date — `GET /chats/changes`

For a backend that keeps its own copy: the first call brings everything, the next ones only what
changed (new, edited and deleted-for-everyone messages), grouped by conversation.

1. Call it without `since`. While `hasMore` is true, call again with `since=<nextSince>`.
2. Store the last `nextSince`. On each later poll send it as `since` and store the new one.

| Parameter | Description |
|-----------|-------------|
| `since` | `nextSince` of the previous call, or an ISO 8601 date **with time zone** (`2026-12-28T10:00:00-03:00`). It is the time of the *change*, not of the message |
| `chat` | One phone number/JID or several, comma-separated or repeated (up to 200) |
| `from`, `until` | Only messages *sent* in this range (ISO 8601 with time zone, both inclusive) |
| `limit` | Messages per call (default 200, max 500) |

```bash
# the whole conversation with one number up to a point in time
curl -G -H "Authorization: Bearer $TOKEN" -H "X-Service-Key: $KEY" \
  --data-urlencode "chat=5511988887777" --data-urlencode "until=2026-12-28T18:00:00-03:00" \
  "http://localhost:9000/chats/changes"
# → { "data": { "chats": [{ "jid": "...", "name": "...", "messages": [...] }], "nextSince": "1766926800000_42", "hasMore": false } }
```

- Save messages by `chatJid` + `id` + `fromMe`, replacing the stored copy: the same message comes
  again when it is edited, deleted (`isDeleted: true`), or its LID chat is merged into the phone chat
  (then with a new `chatJid`: move the copy stored under the LID).
- Keep the same filters while following a `nextSince`. For a new number, start again without `since`.
- `fromHistory: true` marks old messages delivered by the pairing history; do not treat them as new.
- A change shows up about 5 seconds after it happens.
- **Not reported:** delivery/read status, chat name and unread counter on their own, "delete for me"
  and chats deleted on the phone.
- Logout wipes the store; after pairing again the history is delivered again as changes.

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
curl -H "Authorization: Bearer $TOKEN" -H "X-Service-Key: $KEY" "http://localhost:9000/messages?since=0&fromMe=false"
# → { "data": { "messages": [...], "nextSince": 42, "hasMore": false } }
```

#### Older history — `POST /chats/:chat/history`

The full history is requested from the phone at pairing time (QR login). To receive it, the API
identifies itself to WhatsApp as a desktop client, so the linked device shows up as **Mac OS** in
the phone's *Linked devices*. Existing sessions only get the history after logging in again. To fetch messages that are still missing, this endpoint asks the
linked phone (it must be online) for up to 50 messages older than the oldest stored one. It returns
`202` with a `requestId`; the messages arrive asynchronously — list the chat again after a few
seconds.

#### Realtime notices — `GET /events` (WebSocket)

For the BG frontend. Browsers cannot set headers on a WebSocket, so the tenant JWT goes as the second
subprotocol: `new WebSocket(url, ['whatsapp-events', jwt])`. Each message is
`{"type":"conversations_changed"}` — no phone, name or text; the client re-reads through the BG backend.
At most one notice per second (the first goes at once); group chats and history sync send none. The
socket closes when the JWT expires. A proxy in front of the API must forward the `Upgrade` header.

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
├── core/services/read-token.ts # Read token of one conversation (validation only)
├── db/
│   ├── client.ts
│   └── migrations/
├── middleware/
│   ├── auth.ts              # JWT → tenantId
│   └── service-key.ts       # X-Service-Key (reading conversations)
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
