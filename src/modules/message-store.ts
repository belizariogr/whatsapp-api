import { getDb } from '../db/client.ts';
import { unixToIso } from '../utils/dates.ts';
import { encodeMessageCursor } from '../utils/pagination.ts';
import { jidToPhoneNumber } from '../utils/phone.ts';
import { clampLength, escapeLikePattern } from '../utils/strings.ts';
import type {
    ChangesQuery,
    ChatMessagesQuery,
    ChatSummary,
    ListChatsFilters,
    MessageMediaType,
    MessagesFeedQuery,
    StoredMessage,
} from './types.ts';

/**
 * Persistence of chats, contacts and messages (Bun.SQL / MariaDB).
 * Every statement is scoped by tenant AND by the WhatsApp account (connected number).
 */

export interface StoreScope {
    tenantId: number;
    /** Canonical phone digits of the connected WhatsApp number. */
    account: string;
}

export type MessageSource = 'live' | 'history';

export interface ChatUpsert {
    jid: string;
    name?: string | null;
    isGroup: boolean;
    /**
     * Unread count of a history snapshot: added once to the live deltas counted so far, and
     * ignored after the chat was read (the snapshot is then stale).
     */
    initialUnreadCount?: number | null;
    archived?: boolean | null;
    lastMessageAt?: number | null;
    /**
     * Data from a history chunk: its name / archived values only fill what no live event has set
     * yet (a queued chunk is older than the live updates processed before it).
     */
    fromHistory?: boolean;
}

export interface ContactUpsert {
    jid: string;
    lid?: string | null;
    name?: string | null;
    notify?: string | null;
    verifiedName?: string | null;
    /** From a history chunk: never overrides names already set by a live event. */
    fromHistory?: boolean;
}

export interface MessageUpsert {
    chatJid: string;
    messageId: string;
    fromMe: boolean;
    senderJid: string | null;
    pushName: string | null;
    messageType: string;
    text: string | null;
    mediaType: MessageMediaType | null;
    mimetype: string | null;
    fileName: string | null;
    fileLength: number | null;
    quotedMessageId: string | null;
    status: string | null;
    timestamp: number;
    source: MessageSource;
    raw: string | null;
    /** Insert-only: store the row already deleted (tombstone of a revoke seen first). */
    isDeleted?: boolean;
    /** Insert-only: unix ms of the edit that produced this content. */
    editedAtMs?: number | null;
}

export interface MessageContentUpdate {
    messageType: string;
    text: string | null;
    mediaType: MessageMediaType | null;
    mimetype: string | null;
    fileName: string | null;
}

/** Identifies a stored message and who is allowed to change it. */
export interface MessageTarget {
    chatJid: string;
    messageId: string;
    /** Required direction of the stored message (null = any). */
    fromMe: boolean | null;
    /** Required sender of the stored message (null = any). */
    senderJid: string | null;
}

export interface StoredRawMessage {
    message: StoredMessage;
    raw: string | null;
}

export interface UnreadIncomingMessage {
    rowId: number;
    messageId: string;
    timestamp: number;
    raw: string;
    /** Stored author (canonical JID): fills a group key that carries no participant. */
    senderJid?: string | null;
}

export interface StoredTotals {
    chats: number;
    contacts: number;
    messages: number;
}

type Row = Record<string, unknown>;

/** Column limits of migration 002 — values are clamped so one long field never fails a batch. */
const LIMITS = {
    jid: 128,
    name: 255,
    messageType: 64,
    mimetype: 128,
    fileName: 255,
    status: 16,
} as const;

const MESSAGE_BATCH_SIZE = 200;
const CONTACT_BATCH_SIZE = 500;

/**
 * Status order: a stored status only ever moves forward. `error` (server nack) may replace
 * pending/sent/delivered, but never read/played.
 */
const STATUS_ORDER = "'pending', 'sent', 'delivered', 'error', 'read', 'played'";
const STATUS_RANK_SQL = (expr: string) => `FIELD(COALESCE(${expr}, ''), ${STATUS_ORDER})`;
/** Rank of `read` in STATUS_ORDER: incoming rows below it are unread. */
const READ_RANK = 5;

/** A duplicate is only merged when it comes from the same sender as the stored row. */
const SAME_AUTHOR = '(from_me <=> VALUES(from_me) AND sender_jid <=> VALUES(sender_jid))';

const MESSAGE_ON_DUPLICATE = `
    -- first: it compares the stored values before the assignments below replace them
    changed_at = IF(
        ${SAME_AUTHOR} AND is_deleted = 0 AND (
            (source = 'history' AND VALUES(source) = 'live')
            OR NOT (media_type <=> VALUES(media_type))
            OR (edited_at IS NULL AND NOT (text <=> VALUES(text) AND message_type <=> VALUES(message_type)))
        ),
        NULL, changed_at
    ),
    message_timestamp = IF(${SAME_AUTHOR}, LEAST(message_timestamp, VALUES(message_timestamp)), message_timestamp),
    push_name = IF(${SAME_AUTHOR}, COALESCE(VALUES(push_name), push_name), push_name),
    status = IF(${SAME_AUTHOR} AND ${STATUS_RANK_SQL('VALUES(status)')} > ${STATUS_RANK_SQL('status')}, VALUES(status), status),
    message_type = IF(
        ${SAME_AUTHOR} AND ((is_deleted = 0 AND edited_at IS NULL) OR message_type = 'revoked'),
        VALUES(message_type), message_type
    ),
    text = IF(${SAME_AUTHOR} AND is_deleted = 0 AND edited_at IS NULL, VALUES(text), text),
    media_type = IF(${SAME_AUTHOR} AND is_deleted = 0, VALUES(media_type), media_type),
    mimetype = IF(${SAME_AUTHOR} AND is_deleted = 0, VALUES(mimetype), mimetype),
    file_name = IF(${SAME_AUTHOR} AND is_deleted = 0, VALUES(file_name), file_name),
    file_length = IF(${SAME_AUTHOR} AND is_deleted = 0, VALUES(file_length), file_length),
    quoted_message_id = IF(${SAME_AUTHOR}, COALESCE(VALUES(quoted_message_id), quoted_message_id), quoted_message_id),
    raw = IF(${SAME_AUTHOR} AND is_deleted = 0, COALESCE(VALUES(raw), raw), raw),
    feed_seq = IF(${SAME_AUTHOR} AND is_deleted = 0 AND VALUES(source) = 'live' AND source = 'history', NULL, feed_seq),
    source = IF(${SAME_AUTHOR} AND is_deleted = 0 AND VALUES(source) = 'live', 'live', source)
`;

/**
 * Message types that never count as unread: WhatsApp does not count reactions, and a tombstone
 * ('revoked': a deletion seen before its message, stored at the deletion's time) was never
 * counted as a message.
 */
const NOT_UNREAD_TYPES = ['reactionMessage', 'revoked'];
const NOT_UNREAD_TYPES_SQL = NOT_UNREAD_TYPES.map((type) => `'${type}'`).join(', ');

const MESSAGE_COLUMNS = [
    'tenant_id',
    'account',
    'chat_jid',
    'message_id',
    'from_me',
    'sender_jid',
    'push_name',
    'message_type',
    'text',
    'media_type',
    'mimetype',
    'file_name',
    'file_length',
    'quoted_message_id',
    'status',
    'message_timestamp',
    'source',
    'raw',
    'is_deleted',
    'edited_at',
] as const;

const CHAT_SELECT = `
    SELECT
        c.jid, c.name, c.is_group, c.unread_count, c.archived, c.last_message_at,
        ct.name AS contact_name, ct.notify AS contact_notify, ct.verified_name AS contact_verified_name,
        m.message_id AS lm_id, m.from_me AS lm_from_me, m.message_type AS lm_type,
        m.text AS lm_text, m.is_deleted AS lm_is_deleted, m.message_timestamp AS lm_timestamp
    FROM whatsapp_chats c
    LEFT JOIN whatsapp_contacts ct
        ON ct.tenant_id = c.tenant_id AND ct.account = c.account AND ct.jid = c.jid
    LEFT JOIN whatsapp_messages m ON m.id = (
        SELECT m2.id FROM whatsapp_messages m2
        WHERE m2.tenant_id = c.tenant_id AND m2.account = c.account AND m2.chat_jid = c.jid
        ORDER BY m2.message_timestamp DESC, m2.id DESC
        LIMIT 1
    )
`;

const MESSAGE_SELECT = `
    SELECT
        m.id, m.chat_jid, m.message_id, m.from_me, m.sender_jid, m.push_name, m.message_type,
        m.text, m.media_type, m.mimetype, m.file_name, m.file_length, m.quoted_message_id,
        m.status, m.message_timestamp, m.source, m.feed_seq, m.is_deleted, m.edited_at,
        ct.name AS contact_name, ct.notify AS contact_notify
    FROM whatsapp_messages m
    LEFT JOIN whatsapp_contacts ct
        ON ct.tenant_id = m.tenant_id AND ct.account = m.account AND ct.jid = m.sender_jid
`;

const MESSAGE_SELECT_WITH_RAW = MESSAGE_SELECT.replace(
    'ct.notify AS contact_notify',
    'ct.notify AS contact_notify, m.raw',
);

function toBool(value: unknown): boolean {
    return Number(value) === 1;
}

function toNullableString(value: unknown): string | null {
    return value === null || value === undefined ? null : String(value);
}

function toNullableNumber(value: unknown): number | null {
    return value === null || value === undefined ? null : Number(value);
}

function boolParam(value: boolean | null | undefined): number | null {
    if (value === null || value === undefined) return null;
    return value ? 1 : 0;
}

function affectedRows(result: unknown): number {
    return Number((result as { affectedRows?: number } | null)?.affectedRows ?? 0);
}

function chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
}

export function mapMessageRow(row: Row): StoredMessage {
    const rowId = Number(row.id);
    const seq = Number(row.feed_seq ?? 0);
    const timestamp = Number(row.message_timestamp);
    const editedAtMs = toNullableNumber(row.edited_at);
    const mediaType = toNullableString(row.media_type) as MessageMediaType | null;
    const sender = toNullableString(row.sender_jid);
    return {
        seq,
        id: String(row.message_id),
        chatJid: String(row.chat_jid),
        fromMe: toBool(row.from_me),
        sender,
        senderPhone: jidToPhoneNumber(sender),
        senderName:
            toNullableString(row.contact_name) ??
            toNullableString(row.push_name) ??
            toNullableString(row.contact_notify),
        type: String(row.message_type),
        text: toNullableString(row.text),
        media: mediaType
            ? {
                  type: mediaType,
                  mimetype: toNullableString(row.mimetype),
                  fileName: toNullableString(row.file_name),
                  fileLength: toNullableNumber(row.file_length),
              }
            : null,
        quotedMessageId: toNullableString(row.quoted_message_id),
        status: toNullableString(row.status),
        timestamp,
        date: unixToIso(timestamp),
        isDeleted: toBool(row.is_deleted),
        editedAt: editedAtMs === null ? null : unixToIso(editedAtMs / 1000),
        fromHistory: row.source === 'history',
        cursor: encodeMessageCursor({ timestamp, id: rowId }),
    };
}

export function mapChatRow(row: Row): ChatSummary {
    const jid = String(row.jid);
    const lastMessageAt = toNullableNumber(row.last_message_at);
    const lastTimestamp = toNullableNumber(row.lm_timestamp);
    return {
        jid,
        phoneNumber: jidToPhoneNumber(jid),
        name:
            toNullableString(row.name) ??
            toNullableString(row.contact_name) ??
            toNullableString(row.contact_notify) ??
            toNullableString(row.contact_verified_name),
        isGroup: toBool(row.is_group),
        unreadCount: Number(row.unread_count ?? 0),
        archived: toBool(row.archived),
        lastMessageAt: unixToIso(lastMessageAt),
        lastMessage:
            row.lm_id !== null && row.lm_id !== undefined && lastTimestamp !== null
                ? {
                      id: String(row.lm_id),
                      fromMe: toBool(row.lm_from_me),
                      type: String(row.lm_type),
                      text: toNullableString(row.lm_text),
                      isDeleted: toBool(row.lm_is_deleted),
                      timestamp: lastTimestamp,
                      date: unixToIso(lastTimestamp),
                  }
                : null,
    };
}

function messageRow(scope: StoreScope, message: MessageUpsert): Row {
    return {
        tenant_id: scope.tenantId,
        account: scope.account,
        chat_jid: message.chatJid,
        message_id: message.messageId,
        from_me: message.fromMe ? 1 : 0,
        sender_jid: clampLength(message.senderJid, LIMITS.jid),
        push_name: clampLength(message.pushName, LIMITS.name),
        message_type: clampLength(message.messageType, LIMITS.messageType),
        // a deleted message keeps no content: neither text nor media details
        text: message.isDeleted ? null : message.text,
        media_type: message.isDeleted ? null : message.mediaType,
        mimetype: message.isDeleted ? null : clampLength(message.mimetype, LIMITS.mimetype),
        file_name: message.isDeleted ? null : clampLength(message.fileName, LIMITS.fileName),
        file_length: message.isDeleted ? null : message.fileLength,
        quoted_message_id: clampLength(message.quotedMessageId, LIMITS.jid),
        status: clampLength(message.status, LIMITS.status),
        message_timestamp: message.timestamp,
        source: message.source,
        // ... and only its key (read receipt of its placeholder)
        raw: message.isDeleted ? keyOnlyRaw(message.raw) : message.raw,
        is_deleted: message.isDeleted ? 1 : 0,
        edited_at: message.editedAtMs ?? null,
    };
}

function isStorableKey(message: MessageUpsert): boolean {
    return (
        message.chatJid.length <= LIMITS.jid &&
        message.messageId.length > 0 &&
        message.messageId.length <= LIMITS.jid
    );
}

// ---------------------------------------------------------------------------
// Writes (fed by Baileys events)
// ---------------------------------------------------------------------------

export async function upsertChat(scope: StoreScope, chat: ChatUpsert): Promise<void> {
    if (chat.jid.length > LIMITS.jid) return;
    const db = getDb();
    const name = clampLength(chat.name ?? null, LIMITS.name);
    const lastMessageAt = chat.lastMessageAt && chat.lastMessageAt > 0 ? chat.lastMessageAt : null;
    const archived = boolParam(chat.archived);
    const snapshot =
        chat.initialUnreadCount === null || chat.initialUnreadCount === undefined
            ? null
            : Math.max(chat.initialUnreadCount, 0);
    const history = chat.fromHistory ? 1 : 0;
    // per field: a live event carrying it makes it authoritative over later history
    const nameLive = !chat.fromHistory && name !== null ? 1 : 0;
    const archivedLive = !chat.fromHistory && archived !== null ? 1 : 0;
    await db`
        INSERT INTO whatsapp_chats
            (tenant_id, account, jid, name, is_group, unread_count, unread_initialized, archived,
             last_message_at, name_live, archived_live)
        VALUES (
            ${scope.tenantId},
            ${scope.account},
            ${chat.jid},
            ${name},
            ${chat.isGroup ? 1 : 0},
            ${snapshot ?? 0},
            ${snapshot === null ? 0 : 1},
            ${archived ?? 0},
            ${lastMessageAt},
            ${nameLive},
            ${archivedLive}
        )
        ON DUPLICATE KEY UPDATE
            -- the history snapshot is added to live deltas once; after any read it is stale
            unread_count = IF(${snapshot} IS NOT NULL AND unread_initialized = 0, unread_count + ${snapshot}, unread_count),
            -- live messages already read before the baseline are newer than the snapshot's unread
            -- ones: the window must reach past them (read before unread_initialized changes)
            unread_acknowledged = IF(${snapshot} IS NOT NULL AND unread_initialized = 0, GREATEST(unread_acknowledged, (
                SELECT COUNT(*) FROM whatsapp_messages m
                WHERE m.tenant_id = ${scope.tenantId} AND m.account = ${scope.account} AND m.chat_jid = ${chat.jid}
                  AND m.from_me = 0 AND m.source = 'live'
                  AND m.message_type NOT IN (${db.unsafe(NOT_UNREAD_TYPES_SQL)})
                  AND ${db.unsafe(STATUS_RANK_SQL('m.status'))} >= ${READ_RANK}
            )), unread_acknowledged),
            unread_initialized = IF(${snapshot} IS NOT NULL, 1, unread_initialized),
            -- history never overrides a field a live event already set (flags read before they
            -- change); it still fills a name no live event provided
            name = IF(${history} = 1 AND name_live = 1, COALESCE(name, ${name}), COALESCE(${name}, name)),
            archived = IF(${history} = 1 AND archived_live = 1, archived, COALESCE(${archived}, archived)),
            name_live = GREATEST(name_live, ${nameLive}),
            archived_live = GREATEST(archived_live, ${archivedLive}),
            last_message_at = CASE
                WHEN ${lastMessageAt} IS NULL THEN last_message_at
                -- activity inside a range deleted on the phone does not revive the chat
                WHEN ${lastMessageAt} <= GREATEST(COALESCE(cleared_at, 0), COALESCE(history_cleared_at, 0))
                    THEN last_message_at
                WHEN last_message_at IS NULL OR last_message_at < ${lastMessageAt} THEN ${lastMessageAt}
                ELSE last_message_at
            END
    `;
}

/**
 * Applies a Baileys `chats.update` unread value:
 * > 0 is a delta (new messages), 0 means read, < 0 means "marked as unread".
 */
export async function applyChatUnreadUpdate(
    scope: StoreScope,
    jid: string,
    unreadCount: number,
): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_chats
        SET unread_count = CASE
            WHEN ${unreadCount} > 0 THEN unread_count + ${unreadCount}
            WHEN ${unreadCount} = 0 THEN 0
            ELSE GREATEST(unread_count, 1)
        END,
        unread_acknowledged = IF(${unreadCount} > 0, unread_acknowledged, 0),
        unread_initialized = IF(${unreadCount} > 0, unread_initialized, 1)
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${jid}
    `;
}

export async function decrementChatUnread(scope: StoreScope, jid: string, by: number): Promise<void> {
    if (by <= 0) return;
    const db = getDb();
    await db`
        UPDATE whatsapp_chats SET unread_count = GREATEST(unread_count - ${by}, 0), unread_initialized = 1
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${jid}
    `;
}

/**
 * Messages read through the API while the counter still covers unread messages that are not
 * stored: they leave the counter but stay in the mark-read window (`unread_acknowledged`), so a
 * later call still looks past them for the missing ones.
 */
export async function acknowledgeChatUnread(scope: StoreScope, jid: string, by: number): Promise<void> {
    if (by <= 0) return;
    const db = getDb();
    await db`
        UPDATE whatsapp_chats
        SET unread_acknowledged = unread_acknowledged + LEAST(${by}, unread_count),
            unread_count = GREATEST(unread_count - ${by}, 0)
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${jid}
    `;
}

export async function resetChatUnread(scope: StoreScope, jid: string): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_chats SET unread_count = 0, unread_acknowledged = 0, unread_initialized = 1
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${jid}
    `;
}

/**
 * Chat deleted on the phone (Baileys reports only the chat, not the deleted message range):
 * - every message stored so far is removed and its newest time becomes `cleared_at` — messages
 *   that arrive after the deletion stay;
 * - history copies up to `now` are dropped too (`history_cleared_at`), even when nothing of the
 *   chat is stored yet — e.g. its history chunk is still queued.
 * The chat is hidden from listings until a newer message arrives, and its unread counter cleared.
 */
export async function clearChat(scope: StoreScope, jid: string, now: number): Promise<void> {
    if (jid.length > LIMITS.jid) return;
    const db = getDb();
    const { tenantId, account } = scope;
    await db.begin(async (tx) => {
        const rows: Row[] = await tx`
            SELECT MAX(message_timestamp) AS newest FROM whatsapp_messages
            WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${jid}
        `;
        const newest = toNullableNumber(rows[0]?.newest);
        await tx`
            INSERT INTO whatsapp_chats
                (tenant_id, account, jid, is_group, unread_count, unread_initialized, cleared_at, history_cleared_at)
            VALUES (${tenantId}, ${account}, ${jid}, ${jid.endsWith('@g.us') ? 1 : 0}, 0, 1, ${newest}, ${now})
            ON DUPLICATE KEY UPDATE
                cleared_at = NULLIF(GREATEST(COALESCE(cleared_at, 0), COALESCE(${newest}, 0)), 0),
                history_cleared_at = GREATEST(COALESCE(history_cleared_at, 0), ${now}),
                unread_count = 0,
                unread_acknowledged = 0,
                unread_initialized = 1
        `;
        if (newest !== null) {
            await tx`
                DELETE FROM whatsapp_messages
                WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${jid}
                  AND message_timestamp <= ${newest}
            `;
        }
        await tx`
            UPDATE whatsapp_chats SET last_message_at = NULL
            WHERE tenant_id = ${tenantId} AND account = ${account} AND jid = ${jid}
        `;
    });
}

/**
 * "Delete for me" on the phone: the message is removed and its key remembered, so it is never
 * stored again — and nothing visible is created when the message was never stored.
 */
export async function deleteForMe(
    scope: StoreScope,
    target: Pick<MessageTarget, 'chatJid' | 'messageId' | 'fromMe'>,
): Promise<void> {
    if (target.chatJid.length > LIMITS.jid || target.messageId.length > LIMITS.jid) return;
    const db = getDb();
    const fromMe = target.fromMe ? 1 : 0;
    await db.begin(async (tx) => {
        const rows: Row[] = await tx`
            SELECT id, message_timestamp, from_me, is_deleted, message_type,
                   ${tx.unsafe(STATUS_RANK_SQL('status'))} < ${READ_RANK} AS is_unread
            FROM whatsapp_messages
            WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
              AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId} AND from_me = ${fromMe}
            FOR UPDATE
        `;
        await releaseFromUnreadWindow(tx, scope, target.chatJid, rows);
        // released now when the row is stored; otherwise when its copy arrives (purgeSuppressed)
        const released = rows.length > 0 ? 1 : 0;
        await tx`
            INSERT INTO whatsapp_deleted_keys (tenant_id, account, chat_jid, message_id, from_me, unread_released)
            VALUES (${scope.tenantId}, ${scope.account}, ${target.chatJid}, ${target.messageId}, ${fromMe}, ${released})
            ON DUPLICATE KEY UPDATE unread_released = GREATEST(unread_released, VALUES(unread_released))
        `;
        const deleted = await tx`
            DELETE FROM whatsapp_messages
            WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
              AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId} AND from_me = ${fromMe}
        `;
        if (affectedRows(deleted) > 0) await recomputeLastMessageAt(tx, scope, [target.chatJid]);
    });
}

export async function upsertContacts(scope: StoreScope, contacts: ContactUpsert[]): Promise<void> {
    const rows = contacts
        .filter((c) => c.jid.length <= LIMITS.jid)
        .map((c) => ({
            tenant_id: scope.tenantId,
            account: scope.account,
            jid: c.jid,
            lid: clampLength(c.lid ?? null, LIMITS.jid),
            name: clampLength(c.name ?? null, LIMITS.name),
            notify: clampLength(c.notify ?? null, LIMITS.name),
            verified_name: clampLength(c.verifiedName ?? null, LIMITS.name),
            meta_live: c.fromHistory ? 0 : 1,
        }));
    if (rows.length === 0) return;
    const db = getDb();
    for (const batch of chunk(rows, CONTACT_BATCH_SIZE)) {
        await db`
            INSERT INTO whatsapp_contacts
                ${db(batch, 'tenant_id', 'account', 'jid', 'lid', 'name', 'notify', 'verified_name', 'meta_live')}
            ON DUPLICATE KEY UPDATE
                lid = COALESCE(VALUES(lid), lid),
                -- a history chunk never overrides names a live event already set
                -- (it still fills a field no live event provided)
                name = IF(VALUES(meta_live) = 0 AND meta_live = 1, COALESCE(name, VALUES(name)), COALESCE(VALUES(name), name)),
                notify = IF(
                    VALUES(meta_live) = 0 AND meta_live = 1, COALESCE(notify, VALUES(notify)), COALESCE(VALUES(notify), notify)
                ),
                verified_name = IF(
                    VALUES(meta_live) = 0 AND meta_live = 1,
                    COALESCE(verified_name, VALUES(verified_name)),
                    COALESCE(VALUES(verified_name), verified_name)
                ),
                meta_live = GREATEST(meta_live, VALUES(meta_live))
        `;
    }
}

/** Bun.SQL client or transaction (inside a transaction only `tx` may be used: pool of 1). */
type Sql = ReturnType<typeof getDb>;

/** InnoDB deadlock (1213) or lock wait timeout (1205): the transaction can simply run again. */
function isLockConflict(error: unknown): boolean {
    const errno = (error as { errno?: unknown } | null)?.errno;
    return errno === 1213 || errno === 1205;
}

const LOCK_RETRIES = 2;

/** Runs a transaction again (a couple of times) when it lost a lock conflict. */
async function withLockRetry<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await run();
        } catch (error) {
            if (!isLockConflict(error) || attempt >= LOCK_RETRIES) throw error;
            await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
        }
    }
}

async function insertMessageRows(sql: Sql, rows: Row[]): Promise<void> {
    await sql`
        INSERT INTO whatsapp_messages ${sql(rows, ...MESSAGE_COLUMNS)}
        ON DUPLICATE KEY UPDATE ${sql.unsafe(MESSAGE_ON_DUPLICATE)}
    `;
}

/**
 * Removes rows that must never be stored: messages deleted "for me" on the phone and messages
 * inside a cleared chat range. Runs in the same transaction as the insert, so readers never see
 * suppressed content.
 */
async function purgeSuppressed(sql: Sql, scope: StoreScope, chatJids: string[]): Promise<void> {
    if (chatJids.length === 0) return;
    const jids = [...new Set(chatJids)];
    await sql`
        DELETE m FROM whatsapp_messages m
        JOIN whatsapp_chats c ON c.tenant_id = m.tenant_id AND c.account = m.account AND c.jid = m.chat_jid
        WHERE m.tenant_id = ${scope.tenantId} AND m.account = ${scope.account} AND m.chat_jid IN ${sql(jids)}
          AND (
              (c.cleared_at IS NOT NULL AND m.message_timestamp <= c.cleared_at)
              OR (c.history_cleared_at IS NOT NULL AND m.source = 'history'
                  AND m.message_timestamp <= c.history_cleared_at)
          )
    `;
    // A message deleted for me before its copy was stored (e.g. still queued in history while the
    // snapshot counted it unread): it leaves the unread window once, when the copy shows up in a
    // chat whose baseline is known. Oldest first: each one is checked against a window that still
    // holds the newer copies (all of them are removed only after the loop).
    const late: Row[] = await sql`
        SELECT m.id, m.chat_jid, m.message_id, m.from_me, m.message_timestamp, m.is_deleted, m.message_type,
               ${sql.unsafe(STATUS_RANK_SQL('m.status'))} < ${READ_RANK} AS is_unread
        FROM whatsapp_messages m
        JOIN whatsapp_deleted_keys k
            ON k.tenant_id = m.tenant_id AND k.account = m.account AND k.chat_jid = m.chat_jid
           AND k.message_id = m.message_id AND k.from_me = m.from_me
        JOIN whatsapp_chats c ON c.tenant_id = m.tenant_id AND c.account = m.account AND c.jid = m.chat_jid
        WHERE m.tenant_id = ${scope.tenantId} AND m.account = ${scope.account} AND m.chat_jid IN ${sql(jids)}
          AND k.unread_released = 0 AND c.unread_initialized = 1
        ORDER BY m.chat_jid, m.message_timestamp ASC, m.id ASC
        FOR UPDATE
    `;
    for (const row of late) {
        const chatJid = String(row.chat_jid);
        await releaseFromUnreadWindow(sql, scope, chatJid, [row]);
        await sql`
            UPDATE whatsapp_deleted_keys SET unread_released = 1
            WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND chat_jid = ${chatJid}
              AND message_id = ${String(row.message_id)} AND from_me = ${toBool(row.from_me) ? 1 : 0}
        `;
    }
    await sql`
        DELETE m FROM whatsapp_messages m
        JOIN whatsapp_deleted_keys k
            ON k.tenant_id = m.tenant_id AND k.account = m.account AND k.chat_jid = m.chat_jid
           AND k.message_id = m.message_id AND k.from_me = m.from_me
        WHERE m.tenant_id = ${scope.tenantId} AND m.account = ${scope.account} AND m.chat_jid IN ${sql(jids)}
    `;
    await recomputeLastMessageAt(sql, scope, jids);
}

/**
 * A row about to be REMOVED (delete for me) that is inside the chat's mark-read window (the newest
 * `unread_count + unread_acknowledged` incoming slots) leaves it: the counter it belongs to drops
 * by one, so the window never slides onto older, already read messages. Baileys reports no unread
 * change for it. Runs BEFORE the row is deleted. (A message deleted for everyone keeps its slot:
 * its placeholder stays, as on the phone.)
 */
async function releaseFromUnreadWindow(sql: Sql, scope: StoreScope, chatJid: string, rows: Row[]): Promise<void> {
    for (const row of rows) {
        // every incoming non-reaction row takes a slot (deleted placeholders too)
        const slot = !toBool(row.from_me) && !NOT_UNREAD_TYPES.includes(String(row.message_type));
        if (!slot) continue;
        const timestamp = Number(row.message_timestamp);
        const id = Number(row.id);
        const chats: Row[] = await sql`
            SELECT c.unread_count, c.unread_acknowledged, (
                SELECT COUNT(*) FROM whatsapp_messages m
                WHERE m.tenant_id = c.tenant_id AND m.account = c.account AND m.chat_jid = c.jid
                  AND m.from_me = 0 AND m.message_type NOT IN (${sql.unsafe(NOT_UNREAD_TYPES_SQL)})
                  AND (m.message_timestamp > ${timestamp} OR (m.message_timestamp = ${timestamp} AND m.id > ${id}))
            ) AS newer
            FROM whatsapp_chats c
            WHERE c.tenant_id = ${scope.tenantId} AND c.account = ${scope.account} AND c.jid = ${chatJid}
            FOR UPDATE
        `;
        const chat = chats[0];
        if (!chat) continue;
        const unread = Number(chat.unread_count ?? 0);
        const acknowledged = Number(chat.unread_acknowledged ?? 0);
        if (Number(chat.newer) >= unread + acknowledged) continue; // older than the window
        // an unread "message deleted" placeholder counts in unread_count like any unread row
        if (toBool(row.is_unread) && unread > 0) {
            await sql`
                UPDATE whatsapp_chats SET unread_count = unread_count - 1
                WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${chatJid}
                  AND unread_count > 0
            `;
        } else if (acknowledged > 0) {
            await sql`
                UPDATE whatsapp_chats SET unread_acknowledged = unread_acknowledged - 1
                WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${chatJid}
                  AND unread_acknowledged > 0
            `;
        }
    }
}

/**
 * Chat activity comes only from the messages that remain (deleted placeholders do not count).
 * Newest first on the chat/time index: the lookup stops at the first row that is not deleted.
 */
async function recomputeLastMessageAt(sql: Sql, scope: StoreScope, jids: string[]): Promise<void> {
    await sql`
        UPDATE whatsapp_chats c SET c.last_message_at = (
            SELECT m.message_timestamp FROM whatsapp_messages m
            WHERE m.tenant_id = c.tenant_id AND m.account = c.account AND m.chat_jid = c.jid
              AND m.is_deleted = 0
            ORDER BY m.message_timestamp DESC, m.id DESC
            LIMIT 1
        )
        WHERE c.tenant_id = ${scope.tenantId} AND c.account = ${scope.account} AND c.jid IN ${sql(jids)}
    `;
}

/**
 * Upserts messages in batches. A failing batch is retried row by row so one bad record
 * never drops the rest. Returns the number of messages that could not be stored.
 */
const CHANGED_AT_BATCH_SIZE = 500;

/**
 * Stamps the messages whose content changed (`changed_at` NULL). Done after the write, in short
 * statements, so a change becomes visible right after its time was taken: readers only look
 * CHANGE_SETTLE_MS back and never skip a change that was still being committed.
 */
async function assignChangedAt(scope: StoreScope): Promise<void> {
    const db = getDb();
    let changed: number;
    do {
        changed = affectedRows(await db`
            UPDATE whatsapp_messages SET changed_at = ${Date.now()}
            WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND changed_at IS NULL
            ORDER BY id LIMIT ${CHANGED_AT_BATCH_SIZE}
        `);
    } while (changed >= CHANGED_AT_BATCH_SIZE);
}

/** Gives every newly stored (or newly live) message of the account its feed position. */
async function assignFeedSeq(scope: StoreScope): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_messages SET feed_seq = NEXTVAL(whatsapp_feed_seq)
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND feed_seq IS NULL
        ORDER BY id
    `;
    await assignChangedAt(scope);
}

/**
 * Inserts messages only when absent, never touching a stored message's content — used for
 * placeholders (an edit folded into the original by Baileys' buffer), tombstones (a revoke seen
 * before its message) and edits of messages never stored. A live copy still promotes a stored
 * history row of the same author to the live feed.
 */
export async function insertMessagesIfAbsent(scope: StoreScope, messages: MessageUpsert[]): Promise<void> {
    const storable = messages.filter(isStorableKey);
    if (storable.length === 0) return;
    const db = getDb();
    for (const batch of chunk(storable, MESSAGE_BATCH_SIZE)) {
        await withLockRetry(() => db.begin(async (tx) => {
            await tx`INSERT IGNORE INTO whatsapp_messages ${tx(batch.map((m) => messageRow(scope, m)), ...MESSAGE_COLUMNS)}`;
            for (const message of batch) {
                if (message.source !== 'live') continue;
                await tx`
                    UPDATE whatsapp_messages SET source = 'live', feed_seq = NULL, changed_at = NULL
                    WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
                      AND chat_jid = ${message.chatJid} AND message_id = ${message.messageId}
                      AND from_me = ${message.fromMe ? 1 : 0}
                      AND sender_jid <=> ${clampLength(message.senderJid, LIMITS.jid)}
                      AND source = 'history' AND is_deleted = 0
                `;
            }
            await purgeSuppressed(tx, scope, batch.map((m) => m.chatJid));
        }));
    }
    await assignFeedSeq(scope);
}

export interface StoredMessageRef {
    senderJid: string | null;
    isDeleted: boolean;
}

/** Author and deletion state of a stored message, or null when it is not stored. */
export async function findMessageRef(
    scope: StoreScope,
    target: Pick<MessageTarget, 'chatJid' | 'messageId' | 'fromMe'>,
): Promise<StoredMessageRef | null> {
    const db = getDb();
    const rows: Row[] = await db`
        SELECT sender_jid, is_deleted FROM whatsapp_messages
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
          AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId}
          AND (${boolParam(target.fromMe)} IS NULL OR from_me = ${boolParam(target.fromMe)})
        LIMIT 1
    `;
    const row = rows[0];
    return row ? { senderJid: toNullableString(row.sender_jid), isDeleted: toBool(row.is_deleted) } : null;
}

export async function upsertMessages(
    scope: StoreScope,
    messages: MessageUpsert[],
    onRowError?: (message: MessageUpsert, error: unknown) => void,
): Promise<number> {
    let failed = 0;
    const storable = messages.filter((m) => {
        if (isStorableKey(m)) return true;
        failed++;
        onRowError?.(m, new Error('Message key exceeds column limits'));
        return false;
    });

    if (storable.length === 0) return failed;
    const db = getDb();
    // one short transaction per batch: insert + suppression commit together (never visible)
    for (const batch of chunk(storable, MESSAGE_BATCH_SIZE)) {
        let batchFailed = 0;
        await withLockRetry(() => {
            batchFailed = 0;
            return db.begin(async (tx) => {
                try {
                    await insertMessageRows(tx, batch.map((m) => messageRow(scope, m)));
                } catch (error) {
                    if (isLockConflict(error)) throw error; // the whole transaction was rolled back
                    // a failed statement is rolled back alone: retry the batch row by row
                    for (const message of batch) {
                        try {
                            await insertMessageRows(tx, [messageRow(scope, message)]);
                        } catch (rowError) {
                            if (isLockConflict(rowError)) throw rowError;
                            batchFailed++;
                            onRowError?.(message, rowError);
                        }
                    }
                }
                await purgeSuppressed(tx, scope, batch.map((m) => m.chatJid));
            });
        });
        failed += batchFailed;
    }
    // rows left without a position are picked up by the next assignment
    await assignFeedSeq(scope).catch(() => undefined);
    return failed;
}

/** Moves the status forward only. Returns true when the stored status changed. */
export async function updateMessageStatus(
    scope: StoreScope,
    target: Pick<MessageTarget, 'chatJid' | 'messageId' | 'fromMe'>,
    status: string,
): Promise<boolean> {
    const db = getDb();
    const result = await db`
        UPDATE whatsapp_messages SET status = ${status}
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
          AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId}
          AND (${boolParam(target.fromMe)} IS NULL OR from_me = ${boolParam(target.fromMe)})
          AND ${db.unsafe(STATUS_RANK_SQL('status'))} < FIELD(${status}, ${db.unsafe(STATUS_ORDER)})
    `;
    return affectedRows(result) > 0;
}

/**
 * Applies an edit; only the original author's message (same chat, direction and sender) changes,
 * and only when it is newer than the last applied edit (`editedAtMs`, unix milliseconds).
 */
export async function updateMessageContent(
    scope: StoreScope,
    target: MessageTarget,
    content: MessageContentUpdate,
    editedAtMs: number,
): Promise<boolean> {
    const db = getDb();
    const result = await db`
        UPDATE whatsapp_messages
        SET message_type = ${clampLength(content.messageType, LIMITS.messageType)},
            text = ${content.text},
            media_type = COALESCE(${content.mediaType}, media_type),
            mimetype = COALESCE(${clampLength(content.mimetype, LIMITS.mimetype)}, mimetype),
            file_name = COALESCE(${clampLength(content.fileName, LIMITS.fileName)}, file_name),
            edited_at = ${editedAtMs},
            changed_at = NULL
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
          AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId} AND is_deleted = 0
          AND (${boolParam(target.fromMe)} IS NULL OR from_me = ${boolParam(target.fromMe)})
          AND (${target.senderJid} IS NULL OR sender_jid = ${target.senderJid})
          AND (edited_at IS NULL OR edited_at < ${editedAtMs})
    `;
    const updated = affectedRows(result) > 0;
    if (updated) await assignChangedAt(scope).catch(() => undefined);
    return updated;
}

/** "Delete for everyone": keeps the row (so the agent sees it was deleted) but drops content. */
/**
 * What is kept of a deleted message's payload: only its key and time, so the placeholder can
 * still be acknowledged (read receipt) while its content is gone.
 */
function keyOnlyRaw(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    try {
        const parsed = JSON.parse(raw) as { key?: unknown; messageTimestamp?: unknown; participant?: unknown };
        return parsed.key
            ? JSON.stringify({
                  key: parsed.key,
                  messageTimestamp: parsed.messageTimestamp,
                  participant: parsed.participant ?? undefined,
              })
            : null;
    } catch {
        return null;
    }
}

export async function markMessageDeleted(scope: StoreScope, target: MessageTarget): Promise<boolean> {
    const db = getDb();
    const wasDeleted = await db.begin(async (tx) => {
        const rows: Row[] = await tx`
            SELECT id, raw FROM whatsapp_messages
            WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
              AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId}
              AND (${boolParam(target.fromMe)} IS NULL OR from_me = ${boolParam(target.fromMe)})
              AND (${target.senderJid} IS NULL OR sender_jid = ${target.senderJid})
              AND is_deleted = 0
            FOR UPDATE
        `;
        // the placeholder keeps its slot in the unread window (WhatsApp still counts it) and its
        // key, so mark-read can still acknowledge it
        for (const row of rows) {
            await tx`
                UPDATE whatsapp_messages
                SET is_deleted = 1, text = NULL, raw = ${keyOnlyRaw(row.raw)},
                    media_type = NULL, mimetype = NULL, file_name = NULL, file_length = NULL,
                    changed_at = NULL
                WHERE id = ${Number(row.id)} AND tenant_id = ${scope.tenantId} AND account = ${scope.account}
            `;
        }
        const deleted = rows.length > 0;
        // a deleted placeholder is no activity: the chat leaves the listing if nothing else remains
        if (deleted) await recomputeLastMessageAt(tx, scope, [target.chatJid]);
        return deleted;
    });
    if (wasDeleted) await assignChangedAt(scope).catch(() => undefined);
    return wasDeleted;
}


/**
 * A placeholder left by a revoke whose original Baileys folded away in another event: it takes the
 * original's place (type that takes an unread slot, the original's time). Only a slotless
 * tombstone is changed.
 */
export async function placeFoldedOriginal(
    scope: StoreScope,
    target: Pick<MessageTarget, 'chatJid' | 'messageId' | 'fromMe'>,
    messageType: string,
    timestamp: number,
): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_messages
        SET message_type = ${messageType}, message_timestamp = LEAST(message_timestamp, ${timestamp})
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
          AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId}
          AND from_me = ${target.fromMe ? 1 : 0} AND is_deleted = 1 AND message_type = 'revoked'
    `;
}

/**
 * Oldest row of a chat's unread window (`unread_count + unread_acknowledged` newest incoming
 * slots): 'none' when the window is empty; when fewer rows are stored, every row is inside.
 */
async function unreadWindowStart(
    sql: Sql,
    scope: StoreScope,
    chatJid: string,
): Promise<'none' | { ts: number; id: number }> {
    const chats: Row[] = await sql`
        SELECT unread_count + unread_acknowledged AS size FROM whatsapp_chats
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${chatJid}
    `;
    const size = Number(chats[0]?.size ?? 0);
    if (size <= 0) return 'none';
    const rows: Row[] = await sql`
        SELECT id, message_timestamp FROM whatsapp_messages
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND chat_jid = ${chatJid}
          AND from_me = 0 AND message_type NOT IN (${sql.unsafe(NOT_UNREAD_TYPES_SQL)})
        ORDER BY message_timestamp DESC, id DESC
        LIMIT 1 OFFSET ${size - 1}
    `;
    const row = rows[0];
    return row ? { ts: Number(row.message_timestamp), id: Number(row.id) } : { ts: -1, id: -1 };
}

/**
 * Re-keys everything stored under a LID to its phone-number JID once the mapping is known,
 * so one person never ends up split across two conversations.
 */
export async function mergeLidIntoPhoneJid(scope: StoreScope, lid: string, pn: string): Promise<boolean> {
    if (lid === pn) return false;
    const db = getDb();
    const existing: Row[] = await db`
        SELECT
            (SELECT COUNT(*) FROM whatsapp_chats
             WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${lid}) AS chats,
            (SELECT COUNT(*) FROM whatsapp_contacts
             WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${lid}) AS contacts,
            (SELECT COUNT(*) FROM whatsapp_messages
             WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND sender_jid = ${lid}) AS senders,
            (SELECT COUNT(*) FROM whatsapp_deleted_keys
             WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND chat_jid = ${lid}) AS deleted_keys
    `;
    const counts = existing[0] ?? {};
    if (!Number(counts.chats) && !Number(counts.contacts) && !Number(counts.senders) && !Number(counts.deleted_keys)) {
        return false;
    }

    const { tenantId, account } = scope;
    await db.begin(async (tx) => {
        await tx`
            UPDATE whatsapp_messages SET sender_jid = ${pn}
            WHERE tenant_id = ${tenantId} AND account = ${account} AND sender_jid = ${lid}
        `;
        // Incoming messages stored in BOTH chats and inside BOTH unread windows were counted by
        // both counters (e.g. the phone chat's history snapshot and the LID chat's live deltas):
        // counted once after the fold.
        const lidStart = await unreadWindowStart(tx, scope, lid);
        const pnStart = await unreadWindowStart(tx, scope, pn);
        const duplicates: Row[] = lidStart === 'none' || pnStart === 'none' ? [{ n: 0 }] : await tx`
            SELECT COUNT(*) AS n FROM whatsapp_messages l
            JOIN whatsapp_messages p
                ON p.tenant_id = l.tenant_id AND p.account = l.account AND p.message_id = l.message_id
               AND p.from_me = l.from_me AND p.sender_jid <=> l.sender_jid AND p.chat_jid = ${pn}
            WHERE l.tenant_id = ${tenantId} AND l.account = ${account} AND l.chat_jid = ${lid}
              AND l.from_me = 0
              AND l.message_type NOT IN (${tx.unsafe(NOT_UNREAD_TYPES_SQL)})
              AND p.message_type NOT IN (${tx.unsafe(NOT_UNREAD_TYPES_SQL)})
              -- only copies still unread on BOTH sides can have been counted by both counters
              AND ${tx.unsafe(STATUS_RANK_SQL('l.status'))} < ${READ_RANK}
              AND ${tx.unsafe(STATUS_RANK_SQL('p.status'))} < ${READ_RANK}
              AND (l.message_timestamp > ${lidStart.ts}
                   OR (l.message_timestamp = ${lidStart.ts} AND l.id >= ${lidStart.id}))
              AND (p.message_timestamp > ${pnStart.ts}
                   OR (p.message_timestamp = ${pnStart.ts} AND p.id >= ${pnStart.id}))
        `;
        const duplicateCount = Number(duplicates[0]?.n ?? 0);
        // Messages: move to the phone chat. When the same message exists in both chats, the
        // phone row keeps the strongest state of the two (deletion, latest edit, status).
        await tx`
            UPDATE whatsapp_messages p
            JOIN whatsapp_messages l
                ON l.tenant_id = p.tenant_id AND l.account = p.account AND l.message_id = p.message_id
               AND l.from_me = p.from_me AND l.sender_jid <=> p.sender_jid AND l.chat_jid = ${lid}
            SET p.changed_at = IF(p.is_deleted = 0, NULL, p.changed_at),
                p.is_deleted = 1, p.text = NULL, p.raw = l.raw,
                p.media_type = NULL, p.mimetype = NULL, p.file_name = NULL, p.file_length = NULL
            WHERE p.tenant_id = ${tenantId} AND p.account = ${account} AND p.chat_jid = ${pn}
              AND l.is_deleted = 1
        `;
        await tx`
            UPDATE whatsapp_messages p
            JOIN whatsapp_messages l
                ON l.tenant_id = p.tenant_id AND l.account = p.account AND l.message_id = p.message_id
               AND l.from_me = p.from_me AND l.sender_jid <=> p.sender_jid AND l.chat_jid = ${lid}
            SET p.text = l.text, p.message_type = l.message_type, p.edited_at = l.edited_at, p.changed_at = NULL
            WHERE p.tenant_id = ${tenantId} AND p.account = ${account} AND p.chat_jid = ${pn}
              AND p.is_deleted = 0 AND l.edited_at IS NOT NULL
              AND (p.edited_at IS NULL OR l.edited_at > p.edited_at)
        `;
        await tx`
            UPDATE whatsapp_messages p
            JOIN whatsapp_messages l
                ON l.tenant_id = p.tenant_id AND l.account = p.account AND l.message_id = p.message_id
               AND l.from_me = p.from_me AND l.sender_jid <=> p.sender_jid AND l.chat_jid = ${lid}
            SET p.status = l.status
            WHERE p.tenant_id = ${tenantId} AND p.account = ${account} AND p.chat_jid = ${pn}
              AND ${tx.unsafe(STATUS_RANK_SQL('l.status'))} > ${tx.unsafe(STATUS_RANK_SQL('p.status'))}
        `;
        // a copy delivered live under the LID keeps the message in the live feed (its position
        // too, so pollers that already saw it do not see it twice)
        await tx`
            UPDATE whatsapp_messages p
            JOIN whatsapp_messages l
                ON l.tenant_id = p.tenant_id AND l.account = p.account AND l.message_id = p.message_id
               AND l.from_me = p.from_me AND l.sender_jid <=> p.sender_jid AND l.chat_jid = ${lid}
            SET p.source = 'live', p.feed_seq = l.feed_seq, p.changed_at = NULL
            WHERE p.tenant_id = ${tenantId} AND p.account = ${account} AND p.chat_jid = ${pn}
              AND p.source = 'history' AND l.source = 'live' AND p.is_deleted = 0
        `;
        await tx`
            UPDATE IGNORE whatsapp_messages SET chat_jid = ${pn}, changed_at = NULL
            WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${lid}
        `;
        await tx`
            DELETE FROM whatsapp_messages
            WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${lid}
        `;
        // keys deleted for me under the LID keep suppressing the phone JID's copies
        await tx`
            UPDATE IGNORE whatsapp_deleted_keys SET chat_jid = ${pn}
            WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${lid}
        `;
        await tx`
            DELETE FROM whatsapp_deleted_keys
            WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${lid}
        `;
        // Chat: fold the LID row into the phone row.
        const lidChats: Row[] = await tx`
            SELECT name, is_group, unread_count, unread_initialized, unread_acknowledged, archived,
                   name_live, archived_live, last_message_at, cleared_at, history_cleared_at
            FROM whatsapp_chats
            WHERE tenant_id = ${tenantId} AND account = ${account} AND jid = ${lid}
            FOR UPDATE
        `;
        const lidChat = lidChats[0];
        if (lidChat) {
            // both counters cover distinct messages, except the ones stored in both chats
            const overlap = Math.min(Number(lidChat.unread_count), duplicateCount);
            const lastMessageAt = toNullableNumber(lidChat.last_message_at);
            await tx`
                INSERT INTO whatsapp_chats
                    (tenant_id, account, jid, name, is_group, unread_count, unread_initialized,
                     unread_acknowledged, archived, name_live, archived_live, last_message_at, cleared_at,
                     history_cleared_at)
                VALUES (
                    ${tenantId}, ${account}, ${pn}, ${toNullableString(lidChat.name)},
                    ${Number(lidChat.is_group)}, ${Number(lidChat.unread_count)},
                    ${Number(lidChat.unread_initialized)}, ${Number(lidChat.unread_acknowledged ?? 0)},
                    ${Number(lidChat.archived)}, ${Number(lidChat.name_live ?? 0)}, ${Number(lidChat.archived_live ?? 0)},
                    ${lastMessageAt},
                    ${toNullableNumber(lidChat.cleared_at)}, ${toNullableNumber(lidChat.history_cleared_at)}
                )
                ON DUPLICATE KEY UPDATE
                    -- a live value wins over one that is not (flags read before they change)
                    name = IF(VALUES(name_live) = 1 AND name_live = 0, COALESCE(VALUES(name), name), COALESCE(name, VALUES(name))),
                    archived = CASE
                        WHEN VALUES(archived_live) = 1 AND archived_live = 0 THEN VALUES(archived)
                        WHEN VALUES(archived_live) = 0 AND archived_live = 0 THEN GREATEST(archived, VALUES(archived))
                        ELSE archived
                    END,
                    name_live = GREATEST(name_live, VALUES(name_live)),
                    archived_live = GREATEST(archived_live, VALUES(archived_live)),
                    unread_count = GREATEST(unread_count + VALUES(unread_count) - ${overlap}, 0),
                    unread_acknowledged = unread_acknowledged + VALUES(unread_acknowledged),
                    unread_initialized = GREATEST(unread_initialized, VALUES(unread_initialized)),
                    last_message_at = GREATEST(COALESCE(last_message_at, 0), COALESCE(VALUES(last_message_at), 0)),
                    cleared_at = NULLIF(GREATEST(COALESCE(cleared_at, 0), COALESCE(VALUES(cleared_at), 0)), 0),
                    history_cleared_at = NULLIF(
                        GREATEST(COALESCE(history_cleared_at, 0), COALESCE(VALUES(history_cleared_at), 0)), 0
                    )
            `;
            await tx`
                DELETE FROM whatsapp_chats
                WHERE tenant_id = ${tenantId} AND account = ${account} AND jid = ${lid}
            `;
        }
        // Contact: fold the LID row into the phone row and remember the LID.
        const lidContacts: Row[] = await tx`
            SELECT name, notify, verified_name, meta_live FROM whatsapp_contacts
            WHERE tenant_id = ${tenantId} AND account = ${account} AND jid = ${lid}
            FOR UPDATE
        `;
        const lidContact = lidContacts[0];
        await tx`
            INSERT INTO whatsapp_contacts (tenant_id, account, jid, lid, name, notify, verified_name, meta_live)
            VALUES (
                ${tenantId}, ${account}, ${pn}, ${lid},
                ${toNullableString(lidContact?.name)},
                ${toNullableString(lidContact?.notify)},
                ${toNullableString(lidContact?.verified_name)},
                ${Number(lidContact?.meta_live ?? 0)}
            )
            ON DUPLICATE KEY UPDATE
                lid = COALESCE(lid, VALUES(lid)),
                -- live names win over names that are not (flag read before it changes)
                name = IF(VALUES(meta_live) = 1 AND meta_live = 0, COALESCE(VALUES(name), name), COALESCE(name, VALUES(name))),
                notify = IF(VALUES(meta_live) = 1 AND meta_live = 0, COALESCE(VALUES(notify), notify), COALESCE(notify, VALUES(notify))),
                verified_name = IF(
                    VALUES(meta_live) = 1 AND meta_live = 0,
                    COALESCE(VALUES(verified_name), verified_name),
                    COALESCE(verified_name, VALUES(verified_name))
                ),
                meta_live = GREATEST(meta_live, VALUES(meta_live))
        `;
        await tx`
            DELETE FROM whatsapp_contacts
            WHERE tenant_id = ${tenantId} AND account = ${account} AND jid = ${lid}
        `;
        // the merged chat's cutoff and deleted keys also apply to the rows just moved
        await purgeSuppressed(tx, scope, [pn]);
    });
    // a row promoted to live without a position yet gets one
    await assignFeedSeq(scope).catch(() => undefined);
    return true;
}

/** Removes every chat, contact and message of the tenant (all accounts) — used on logout. */
export async function deleteTenantData(tenantId: number): Promise<void> {
    const db = getDb();
    await db.begin(async (tx) => {
        await tx`DELETE FROM whatsapp_messages WHERE tenant_id = ${tenantId}`;
        await tx`DELETE FROM whatsapp_chats WHERE tenant_id = ${tenantId}`;
        await tx`DELETE FROM whatsapp_contacts WHERE tenant_id = ${tenantId}`;
        await tx`DELETE FROM whatsapp_deleted_keys WHERE tenant_id = ${tenantId}`;
    });
}

// ---------------------------------------------------------------------------
// Reads (used by the message reader / routes)
// ---------------------------------------------------------------------------

export async function countStored(scope: StoreScope): Promise<StoredTotals> {
    const db = getDb();
    const rows: Row[] = await db`
        SELECT
            (SELECT COUNT(*) FROM whatsapp_chats
             WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}) AS chats,
            (SELECT COUNT(*) FROM whatsapp_contacts
             WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}) AS contacts,
            (SELECT COUNT(*) FROM whatsapp_messages
             WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}) AS messages
    `;
    const row = rows[0] ?? {};
    return {
        chats: Number(row.chats ?? 0),
        contacts: Number(row.contacts ?? 0),
        messages: Number(row.messages ?? 0),
    };
}

export async function listChats(scope: StoreScope, filters: ListChatsFilters): Promise<ChatSummary[]> {
    const db = getDb();
    const isGroup = filters.type === null ? null : filters.type === 'group' ? 1 : 0;
    const like = filters.search ? `%${escapeLikePattern(filters.search)}%` : null;
    const rows: Row[] = await db`
        ${db.unsafe(CHAT_SELECT)}
        WHERE c.tenant_id = ${scope.tenantId} AND c.account = ${scope.account}
          -- only chats with activity: a deleted chat (or one whose only content was suppressed)
          -- appears again when a new message arrives
          AND c.last_message_at IS NOT NULL
          AND (${filters.unreadOnly ? 1 : 0} = 0 OR c.unread_count > 0)
          AND (${isGroup} IS NULL OR c.is_group = ${isGroup})
          AND (
              ${like} IS NULL
              OR c.jid LIKE ${like} ESCAPE '!'
              OR c.name LIKE ${like} ESCAPE '!'
              OR ct.name LIKE ${like} ESCAPE '!'
              OR ct.notify LIKE ${like} ESCAPE '!'
              OR ct.verified_name LIKE ${like} ESCAPE '!'
          )
        ORDER BY c.last_message_at IS NULL, c.last_message_at DESC, c.jid
        LIMIT ${filters.limit} OFFSET ${filters.offset}
    `;
    return rows.map(mapChatRow);
}

/**
 * Finds a chat by its canonical JID. Falls back to the other identity of the same contact
 * (LID ↔ phone JID) when only that one is stored.
 */
export async function findChat(scope: StoreScope, jid: string): Promise<ChatSummary | null> {
    const db = getDb();
    const { tenantId, account } = scope;
    const rows: Row[] = await db`
        ${db.unsafe(CHAT_SELECT)}
        WHERE c.tenant_id = ${tenantId} AND c.account = ${account}
          AND (
              c.jid = ${jid}
              OR c.jid IN (
                  SELECT lid FROM whatsapp_contacts
                  WHERE tenant_id = ${tenantId} AND account = ${account} AND jid = ${jid} AND lid IS NOT NULL
              )
              OR c.jid IN (
                  SELECT jid FROM whatsapp_contacts
                  WHERE tenant_id = ${tenantId} AND account = ${account} AND lid = ${jid}
              )
          )
        ORDER BY c.jid = ${jid} DESC, c.last_message_at DESC
        LIMIT 1
    `;
    return rows[0] ? mapChatRow(rows[0]) : null;
}

/**
 * Lists messages of a chat. Without `after`, returns the newest page (optionally older than
 * `before`); with `after`, returns the oldest page newer than it. Always chronological.
 */
export async function listChatMessages(
    scope: StoreScope,
    chatJid: string,
    query: ChatMessagesQuery,
): Promise<{ messages: StoredMessage[]; hasMore: boolean }> {
    const db = getDb();
    const fetchLimit = query.limit + 1;
    const { tenantId, account } = scope;
    let rows: Row[];

    if (query.after) {
        const { timestamp, id } = query.after;
        rows = await db`
            ${db.unsafe(MESSAGE_SELECT)}
            WHERE m.tenant_id = ${tenantId} AND m.account = ${account} AND m.chat_jid = ${chatJid}
              AND (m.message_timestamp > ${timestamp} OR (m.message_timestamp = ${timestamp} AND m.id > ${id}))
            ORDER BY m.message_timestamp ASC, m.id ASC
            LIMIT ${fetchLimit}
        `;
    } else if (query.before) {
        const { timestamp, id } = query.before;
        rows = await db`
            ${db.unsafe(MESSAGE_SELECT)}
            WHERE m.tenant_id = ${tenantId} AND m.account = ${account} AND m.chat_jid = ${chatJid}
              AND (m.message_timestamp < ${timestamp} OR (m.message_timestamp = ${timestamp} AND m.id < ${id}))
            ORDER BY m.message_timestamp DESC, m.id DESC
            LIMIT ${fetchLimit}
        `;
    } else {
        rows = await db`
            ${db.unsafe(MESSAGE_SELECT)}
            WHERE m.tenant_id = ${tenantId} AND m.account = ${account} AND m.chat_jid = ${chatJid}
            ORDER BY m.message_timestamp DESC, m.id DESC
            LIMIT ${fetchLimit}
        `;
    }

    const hasMore = rows.length > query.limit;
    const page = rows.slice(0, query.limit).map(mapMessageRow);
    if (!query.after) page.reverse();
    return { messages: page, hasMore };
}

/** Account-wide feed in feed order (`feed_seq`) — for polling new messages. */
export async function listMessagesSince(
    scope: StoreScope,
    query: MessagesFeedQuery,
): Promise<{ messages: StoredMessage[]; hasMore: boolean }> {
    const db = getDb();
    const fromMe = boolParam(query.fromMe);
    const rows: Row[] = await db`
        ${db.unsafe(MESSAGE_SELECT)}
        WHERE m.tenant_id = ${scope.tenantId} AND m.account = ${scope.account}
          AND m.feed_seq > ${query.since}
          AND (${fromMe} IS NULL OR m.from_me = ${fromMe})
          AND (${query.chatJid} IS NULL OR m.chat_jid = ${query.chatJid})
          AND (${query.includeHistory ? 1 : 0} = 1 OR m.source = 'live')
        ORDER BY m.feed_seq ASC
        LIMIT ${query.limit + 1}
    `;
    const hasMore = rows.length > query.limit;
    return { messages: rows.slice(0, query.limit).map(mapMessageRow), hasMore };
}

/** A change is served only this long after its time was taken (see assignChangedAt). */
export const CHANGE_SETTLE_MS = 5_000;

/** Every identity (LID ↔ phone JID) the given chats may be stored under. */
async function withOtherIdentities(scope: StoreScope, jids: string[]): Promise<string[]> {
    const db = getDb();
    const rows: Row[] = await db`
        SELECT jid, lid FROM whatsapp_contacts
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND lid IS NOT NULL
          AND (jid IN ${db(jids)} OR lid IN ${db(jids)})
    `;
    return [...new Set([...jids, ...rows.flatMap((row) => [String(row.jid), String(row.lid)])])];
}

/**
 * Messages stored, edited or deleted after `since`, in the order they changed. `next` is the
 * position to continue from.
 */
export async function listChangedMessages(
    scope: StoreScope,
    query: ChangesQuery,
): Promise<{ messages: StoredMessage[]; hasMore: boolean; next: { timestamp: number; id: number } }> {
    const db = getDb();
    const settled = Date.now() - CHANGE_SETTLE_MS;
    // a date ahead of the settled time would skip what is about to be served
    const since = query.since && query.since.timestamp <= settled
        ? query.since
        : { timestamp: query.since ? settled : 0, id: 0 };
    const jids = query.chatJids ? await withOtherIdentities(scope, query.chatJids) : null;
    const rows: Row[] = await db`
        ${db.unsafe(MESSAGE_SELECT.replace('m.edited_at,', 'm.edited_at, m.changed_at,'))}
        WHERE m.tenant_id = ${scope.tenantId} AND m.account = ${scope.account}
          AND m.changed_at >= ${since.timestamp} AND m.changed_at <= ${settled}
          AND (m.changed_at > ${since.timestamp} OR m.id > ${since.id})
          AND (${jids ? 0 : 1} = 1 OR m.chat_jid IN ${db(jids ?? [''])})
          AND (${query.from} IS NULL OR m.message_timestamp >= ${query.from})
          AND (${query.until} IS NULL OR m.message_timestamp <= ${query.until})
        ORDER BY m.changed_at ASC, m.id ASC
        LIMIT ${query.limit + 1}
    `;
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
        messages: page.map(mapMessageRow),
        hasMore: rows.length > query.limit,
        next: last ? { timestamp: Number(last.changed_at), id: Number(last.id) } : since,
    };
}

/** Summaries of the given chats (canonical JIDs as stored). */
export async function findChats(scope: StoreScope, jids: string[]): Promise<ChatSummary[]> {
    if (jids.length === 0) return [];
    const db = getDb();
    const rows: Row[] = await db`
        ${db.unsafe(CHAT_SELECT)}
        WHERE c.tenant_id = ${scope.tenantId} AND c.account = ${scope.account} AND c.jid IN ${db(jids)}
    `;
    return rows.map(mapChatRow);
}

/** Gets a message by id (optionally within a chat); the most recent match wins. */
export async function getStoredMessage(
    scope: StoreScope,
    messageId: string,
    chatJid: string | null = null,
): Promise<StoredRawMessage | null> {
    const db = getDb();
    const rows: Row[] = await db`
        ${db.unsafe(MESSAGE_SELECT_WITH_RAW)}
        WHERE m.tenant_id = ${scope.tenantId} AND m.account = ${scope.account}
          AND m.message_id = ${messageId}
          AND (${chatJid} IS NULL OR m.chat_jid = ${chatJid})
        ORDER BY m.message_timestamp DESC, m.id DESC
        LIMIT 1
    `;
    const row = rows[0];
    return row ? { message: mapMessageRow(row), raw: toNullableString(row.raw) } : null;
}

/** Window of the chat's unread messages, as seen when a mark-read call starts. */
export interface UnreadWindow {
    /**
     * Unread incoming messages to acknowledge (at most `maxReceipts`): the OLDEST of the window,
     * so whatever is left unread is always the newest messages — WhatsApp's own unread model.
     */
    candidates: UnreadIncomingMessage[];
    /** Unread incoming messages in the window (may exceed the candidates). */
    unreadInWindow: number;
    /** Oldest row of the window: everything older is already read on WhatsApp. */
    oldest: { timestamp: number; id: number } | null;
    /** Highest stored row id of the chat: rows above it arrived after the call started. */
    snapshotMaxId: number;
    /** True when the stored rows cover the whole window (nothing unread is missing). */
    complete: boolean;
    /** True when the window holds every stored countable row of the chat (nothing older stored). */
    exhausted: boolean;
    /** Whether the chat's unread baseline (history snapshot or an earlier read) was set. */
    initialized: boolean;
    /** `unread_count + unread_acknowledged` when the window was taken. */
    windowSize: number;
}

/**
 * WhatsApp's unread messages are the newest `unread_count` incoming messages that count as
 * unread (reactions do not) — plus the `unread_acknowledged` ones already read through the API
 * while older unread messages were missing. Returns which of them are still unread in the store.
 * The window is located by its oldest row (no size limit), so a backlog of any size is
 * acknowledged oldest first, `maxReceipts` per call.
 */
export async function getUnreadWindow(
    scope: StoreScope,
    chatJid: string,
    maxReceipts: number,
): Promise<UnreadWindow> {
    const db = getDb();
    const { tenantId, account } = scope;
    const snapshot: Row[] = await db`
        SELECT COALESCE(MAX(m.id), 0) AS max_id,
               (SELECT c.unread_count + c.unread_acknowledged FROM whatsapp_chats c
                WHERE c.tenant_id = ${tenantId} AND c.account = ${account} AND c.jid = ${chatJid}) AS window_size,
               (SELECT c.unread_initialized FROM whatsapp_chats c
                WHERE c.tenant_id = ${tenantId} AND c.account = ${account} AND c.jid = ${chatJid}) AS initialized
        FROM whatsapp_messages m
        WHERE m.tenant_id = ${tenantId} AND m.account = ${account} AND m.chat_jid = ${chatJid}
    `;
    const snapshotMaxId = Number(snapshot[0]?.max_id ?? 0);
    const windowSize = Math.max(Math.trunc(Number(snapshot[0]?.window_size ?? 0)), 0);
    const initialized = toBool(snapshot[0]?.initialized);
    if (windowSize === 0) {
        return {
            candidates: [], unreadInWindow: 0, oldest: null, snapshotMaxId, complete: true, exhausted: true, initialized,
            windowSize,
        };
    }

    // WhatsApp keeps counting a "message deleted" placeholder: it takes its slot in the window
    // and is acknowledged by its key (its content is gone)
    const slot = db.unsafe(`from_me = 0 AND message_type NOT IN (${NOT_UNREAD_TYPES_SQL})`);
    const unread = db.unsafe(`${STATUS_RANK_SQL('status')} < ${READ_RANK}`);
    // oldest row of the window: the windowSize-th newest slot
    const boundaryRows: Row[] = await db`
        SELECT id, message_timestamp FROM whatsapp_messages
        WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${chatJid}
          AND id <= ${snapshotMaxId} AND ${slot}
        ORDER BY message_timestamp DESC, id DESC
        LIMIT 1 OFFSET ${windowSize - 1}
    `;
    const boundary = boundaryRows[0]
        ? { timestamp: Number(boundaryRows[0].message_timestamp), id: Number(boundaryRows[0].id) }
        : null;
    // without a boundary every stored countable row is inside the window
    const fromTs = boundary?.timestamp ?? -1;
    const fromId = boundary?.id ?? -1;

    const counted: Row[] = await db`
        SELECT COUNT(*) AS unread FROM whatsapp_messages
        WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${chatJid}
          AND id <= ${snapshotMaxId} AND ${slot} AND ${unread}
          AND (message_timestamp > ${fromTs} OR (message_timestamp = ${fromTs} AND id >= ${fromId}))
    `;
    const rows: Row[] = await db`
        SELECT id, message_id, message_timestamp, raw, sender_jid FROM whatsapp_messages
        WHERE tenant_id = ${tenantId} AND account = ${account} AND chat_jid = ${chatJid}
          AND id <= ${snapshotMaxId} AND ${slot} AND ${unread}
          AND (message_timestamp > ${fromTs} OR (message_timestamp = ${fromTs} AND id >= ${fromId}))
          AND raw IS NOT NULL
        ORDER BY message_timestamp ASC, id ASC
        LIMIT ${Math.max(maxReceipts, 0)}
    `;
    return {
        candidates: rows.map((row) => ({
            rowId: Number(row.id),
            messageId: String(row.message_id),
            timestamp: Number(row.message_timestamp),
            raw: String(row.raw),
            senderJid: toNullableString(row.sender_jid),
        })),
        unreadInWindow: Number(counted[0]?.unread ?? 0),
        oldest: boundary,
        snapshotMaxId,
        complete: boundary !== null,
        exhausted: boundary === null,
        initialized,
        windowSize,
    };
}

/** The chat's unread baseline flag and current window size (`unread_count + unread_acknowledged`). */
export async function getUnreadState(
    scope: StoreScope,
    chatJid: string,
): Promise<{ initialized: boolean; windowSize: number }> {
    const db = getDb();
    const rows: Row[] = await db`
        SELECT unread_initialized, unread_count + unread_acknowledged AS window_size FROM whatsapp_chats
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND jid = ${chatJid}
    `;
    return { initialized: toBool(rows[0]?.unread_initialized), windowSize: Number(rows[0]?.window_size ?? 0) };
}

/** Stores a media message's refreshed payload (new URL after a reupload); never a deleted one. */
export async function updateMessageRaw(
    scope: StoreScope,
    target: Pick<MessageTarget, 'chatJid' | 'messageId' | 'fromMe'>,
    raw: string,
): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_messages SET raw = ${raw}
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
          AND chat_jid = ${target.chatJid} AND message_id = ${target.messageId}
          AND from_me = ${target.fromMe ? 1 : 0} AND is_deleted = 0
    `;
}

/** Marks the given incoming rows read; returns how many were unread before. */
export async function markRowsRead(
    scope: StoreScope,
    rows: Array<Pick<UnreadIncomingMessage, 'rowId' | 'messageId'>>,
    chatJid: string,
): Promise<number> {
    const db = getDb();
    let changed = 0;
    for (const row of rows) {
        // the acknowledged row (primary key) ...
        const byRow = await db`
            UPDATE whatsapp_messages SET status = 'read'
            WHERE id = ${row.rowId} AND tenant_id = ${scope.tenantId} AND account = ${scope.account}
              AND from_me = 0 AND ${db.unsafe(STATUS_RANK_SQL('status'))} < ${READ_RANK}
        `;
        if (affectedRows(byRow) > 0) {
            changed++;
            continue;
        }
        // ... or, when a LID merge kept the other copy, the same incoming message in the chat it
        // now lives in (unique key prefix)
        const byIdentity = await db`
            UPDATE whatsapp_messages SET status = 'read'
            WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
              AND chat_jid = ${chatJid} AND message_id = ${row.messageId} AND from_me = 0
              AND ${db.unsafe(STATUS_RANK_SQL('status'))} < ${READ_RANK}
        `;
        changed += Math.min(affectedRows(byIdentity), 1);
    }
    return changed;
}

/**
 * Marks read the incoming rows older than the unread window (already read on WhatsApp),
 * never touching rows that arrived after the call started.
 */
export async function markReadBeforeWindow(
    scope: StoreScope,
    chatJid: string,
    oldest: { timestamp: number; id: number },
    snapshotMaxId: number,
): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_messages SET status = 'read'
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account} AND chat_jid = ${chatJid}
          AND from_me = 0 AND id <= ${snapshotMaxId}
          AND (message_timestamp < ${oldest.timestamp}
               OR (message_timestamp = ${oldest.timestamp} AND id < ${oldest.id}))
          AND ${db.unsafe(STATUS_RANK_SQL('status'))} < ${READ_RANK}
    `;
}

/** Sets the unread counter to the unread messages that arrived after `afterId`. */
export async function setUnreadToArrivalsAfter(
    scope: StoreScope,
    chatJid: string,
    afterId: number,
): Promise<void> {
    const db = getDb();
    // `unread_initialized` is left alone: only the history snapshot (or a read on the phone) sets
    // the baseline, so a snapshot still to come — older unread messages not acknowledged here —
    // is applied when it arrives
    await db`
        UPDATE whatsapp_chats c
        SET c.unread_acknowledged = 0, c.unread_count = (
            SELECT COUNT(*) FROM whatsapp_messages m
            WHERE m.tenant_id = c.tenant_id AND m.account = c.account AND m.chat_jid = c.jid
              AND m.id > ${afterId} AND m.from_me = 0 AND m.source = 'live'
              AND m.message_type NOT IN (${db.unsafe(NOT_UNREAD_TYPES_SQL)})
              AND ${db.unsafe(STATUS_RANK_SQL('m.status'))} < ${READ_RANK}
        )
        WHERE c.tenant_id = ${scope.tenantId} AND c.account = ${scope.account} AND c.jid = ${chatJid}
    `;
}

/** Oldest stored message of a chat (with raw payload) — anchor for on-demand history sync. */
export async function getOldestChatMessageRaw(
    scope: StoreScope,
    chatJid: string,
): Promise<{ raw: string; timestamp: number } | null> {
    const db = getDb();
    // a row with the message's own payload carries its own time (walks the chat/time index and
    // stops at the first match); rows built from an edit or a deletion (key only) may carry the
    // action's time, so they are used only when nothing else is stored
    const withPayload: Row[] = await db`
        SELECT raw, message_timestamp FROM whatsapp_messages
        WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
          AND chat_jid = ${chatJid} AND raw IS NOT NULL AND message_type <> 'revoked'
          AND JSON_EXISTS(raw, '$.message') = 1
        ORDER BY message_timestamp ASC, id ASC
        LIMIT 1
    `;
    const rows: Row[] = withPayload.length
        ? withPayload
        : await db`
              SELECT raw, message_timestamp FROM whatsapp_messages
              WHERE tenant_id = ${scope.tenantId} AND account = ${scope.account}
                AND chat_jid = ${chatJid} AND raw IS NOT NULL AND message_type <> 'revoked'
              ORDER BY message_timestamp ASC, id ASC
              LIMIT 1
          `;
    // the anchor time is the row's (a placeholder's payload may carry its revoke's time)
    return rows[0] ? { raw: String(rows[0].raw), timestamp: Number(rows[0].message_timestamp) } : null;
}
