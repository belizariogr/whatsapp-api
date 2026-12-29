import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as client from '../../../src/db/client.ts';
import * as store from '../../../src/modules/message-store.ts';
import { createFakeDb } from '../../helpers/fake-db.ts';

const SCOPE = { tenantId: 7, account: '5511900000000' };
const CHAT = '5511988887777@s.whatsapp.net';

function messageInput(overrides: Partial<store.MessageUpsert> = {}): store.MessageUpsert {
    return {
        chatJid: CHAT,
        messageId: 'M1',
        fromMe: false,
        senderJid: CHAT,
        pushName: 'João',
        messageType: 'conversation',
        text: 'oi',
        mediaType: null,
        mimetype: null,
        fileName: null,
        fileLength: null,
        quotedMessageId: null,
        status: null,
        timestamp: 1_700_000_000,
        source: 'live',
        raw: '{}',
        ...overrides,
    };
}

function messageRow(id: number, timestamp: number, extra: Record<string, unknown> = {}) {
    return {
        id,
        chat_jid: CHAT,
        message_id: `M${id}`,
        from_me: 0,
        sender_jid: CHAT,
        push_name: 'Jo',
        message_type: 'conversation',
        text: `t${id}`,
        media_type: null,
        mimetype: null,
        file_name: null,
        file_length: null,
        quoted_message_id: null,
        status: null,
        message_timestamp: timestamp,
        source: 'live',
        feed_seq: id + 1000,
        is_deleted: 0,
        edited_at: null,
        contact_name: null,
        contact_notify: null,
        ...extra,
    };
}

let fake: ReturnType<typeof createFakeDb>;
let restore: () => void;

describe('modules/message-store', () => {
    beforeEach(() => {
        fake = createFakeDb();
        const spy = spyOn(client, 'getDb').mockReturnValue(fake.db as never);
        restore = () => spy.mockRestore();
    });

    afterEach(() => restore());

    test('mapMessageRow exposes media, history origin and cursor', () => {
        const message = store.mapMessageRow(
            messageRow(5, 100, {
                media_type: 'document',
                mimetype: 'application/pdf',
                file_name: 'a.pdf',
                file_length: '2048',
                source: 'history',
                contact_name: 'João Silva',
                edited_at: 200_500,
            }),
        );
        expect(message).toMatchObject({
            seq: 1005,
            id: 'M5',
            senderPhone: '5511988887777',
            senderName: 'João Silva',
            media: { type: 'document', mimetype: 'application/pdf', fileName: 'a.pdf', fileLength: 2048 },
            fromHistory: true,
            cursor: '100_5',
            editedAt: new Date(200_500).toISOString(),
        });
    });

    test('mapChatRow falls back to contact names and flags deleted last message', () => {
        const chat = store.mapChatRow({
            jid: CHAT,
            name: null,
            is_group: 0,
            unread_count: 2,
            archived: 1,
            last_message_at: 100,
            contact_name: null,
            contact_notify: 'Jo',
            lm_id: 'X',
            lm_from_me: 1,
            lm_type: 'conversation',
            lm_text: null,
            lm_is_deleted: 1,
            lm_timestamp: 100,
        });
        expect(chat).toMatchObject({
            name: 'Jo',
            unreadCount: 2,
            archived: true,
            lastMessage: { id: 'X', fromMe: true, isDeleted: true },
        });
    });

    test('a snapshot applied late keeps the window past live messages already read', async () => {
        await store.upsertChat(SCOPE, { jid: CHAT, isGroup: false, initialUnreadCount: 2, fromHistory: true });
        const sql = fake.queries[0]!.sql;
        expect(sql).toContain('unread_acknowledged = IF(? IS NOT NULL AND unread_initialized = 0, GREATEST(unread_acknowledged, ( SELECT COUNT(*)');
        expect(sql.indexOf('unread_acknowledged = IF(')).toBeLessThan(sql.indexOf('unread_initialized = IF('));
    });

    test('the history anchor skips tombstones and uses the row time', async () => {
        fake.queue([{ raw: '{}', message_timestamp: 123 }]);
        expect(await store.getOldestChatMessageRaw(SCOPE, CHAT)).toEqual({ raw: '{}', timestamp: 123 });
        expect(fake.queries[0]!.sql).toContain("message_type <> 'revoked'");
        // first a row with its own payload, on the chat/time index
        expect(fake.queries[0]!.sql).toContain("JSON_EXISTS(raw, '$.message') = 1 ORDER BY message_timestamp ASC, id ASC LIMIT 1");
        expect(fake.queries).toHaveLength(1);

        fake.queries.length = 0;
        fake.queue([], [{ raw: '{"key":{}}', message_timestamp: 7 }]); // only key-only rows stored
        expect(await store.getOldestChatMessageRaw(SCOPE, CHAT)).toEqual({ raw: '{"key":{}}', timestamp: 7 });
        expect(fake.queries).toHaveLength(2);
    });

    test('history never overrides a chat name / archive state or contact names set live', async () => {
        await store.upsertChat(SCOPE, { jid: CHAT, isGroup: false, archived: false, fromHistory: true });
        await store.upsertContacts(SCOPE, [{ jid: CHAT, name: 'Old', fromHistory: true }]);
        const [chat, contact] = fake.queries;
        // per field: a live name does not stop history from filling the archive state, and back
        expect(chat!.sql).toContain('archived = IF(? = 1 AND archived_live = 1, archived, COALESCE(?, archived))');
        // history keeps a live name, but still fills one no live event provided
        expect(chat!.sql).toContain('name = IF(? = 1 AND name_live = 1, COALESCE(name, ?), COALESCE(?, name))');
        // flags are read before they change (left-to-right assignment)
        expect(chat!.sql.indexOf('archived = IF(')).toBeLessThan(chat!.sql.indexOf('archived_live = GREATEST('));
        expect(chat!.sql.indexOf('name = IF(')).toBeLessThan(chat!.sql.indexOf('name_live = GREATEST('));
        expect(contact!.sql).toContain('name = IF(VALUES(meta_live) = 0 AND meta_live = 1, COALESCE(name, VALUES(name)), COALESCE(VALUES(name), name))');
        expect(contact!.params).toContain(0); // history row: meta_live 0
    });

    test('every read and write is scoped by tenant and account', async () => {
        fake.queue([], [], [], [], [], [{ max_id: 5, window_size: 10 }], [], [], [], [], [], [], []);
        await store.listChats(SCOPE, { limit: 10, offset: 0, unreadOnly: false, type: null, search: null });
        await store.findChat(SCOPE, CHAT);
        await store.listChatMessages(SCOPE, CHAT, { limit: 5 });
        await store.listMessagesSince(SCOPE, { since: 0, limit: 5, fromMe: null, chatJid: null, includeHistory: false });
        await store.getStoredMessage(SCOPE, 'M1');
        await store.getUnreadWindow(SCOPE, CHAT, 100);
        await store.markRowsRead(SCOPE, [{ rowId: 1, messageId: 'M1' }], CHAT);
        await store.markReadBeforeWindow(SCOPE, CHAT, { timestamp: 1, id: 1 }, 5);
        await store.setUnreadToArrivalsAfter(SCOPE, CHAT, 5);
        await store.getOldestChatMessageRaw(SCOPE, CHAT);
        await store.upsertChat(SCOPE, { jid: CHAT, isGroup: false });
        await store.updateMessageStatus(SCOPE, { chatJid: CHAT, messageId: 'M1', fromMe: true }, 'read');
        await store.markMessageDeleted(SCOPE, { chatJid: CHAT, messageId: 'M1', fromMe: false, senderJid: CHAT });

        for (const query of fake.queries) {
            expect(query.sql).toContain('tenant_id');
            expect(query.sql).toContain('account');
            expect(query.params).toContain(SCOPE.tenantId);
            expect(query.params).toContain(SCOPE.account);
        }
    });

    test('listChangedMessages continues by change time + row id and never serves unsettled changes', async () => {
        fake.queue([{ jid: CHAT, lid: '9@lid' }], [
            { id: 7, message_id: 'A', chat_jid: CHAT, message_timestamp: 50, changed_at: 1000 },
            { id: 8, message_id: 'B', chat_jid: CHAT, message_timestamp: 40, changed_at: 1000 },
        ]);
        const before = Date.now();
        const page = await store.listChangedMessages(SCOPE, {
            since: { timestamp: 900, id: 3 }, chatJids: [CHAT], from: null, until: 60, limit: 1,
        });
        expect(page).toMatchObject({ hasMore: true, next: { timestamp: 1000, id: 7 } });
        expect(page.messages.map((m) => m.id)).toEqual(['A']);
        const { sql, params } = fake.queries[1]!;
        expect(sql).toContain('ORDER BY m.changed_at ASC, m.id ASC');
        expect(params).toContain('9@lid'); // the chat may still be stored under its LID
        const settled = params[3] as number;
        expect(settled).toBeGreaterThanOrEqual(before - store.CHANGE_SETTLE_MS);
        expect(settled).toBeLessThanOrEqual(Date.now() - store.CHANGE_SETTLE_MS);
    });

    test('listChangedMessages: an empty page keeps the position and a future date is pulled back', async () => {
        const query = { chatJids: null, from: null, until: null, limit: 5 };
        fake.queue([], []);
        expect((await store.listChangedMessages(SCOPE, { ...query, since: { timestamp: 900, id: 3 } })).next).toEqual({ timestamp: 900, id: 3 });
        const { next } = await store.listChangedMessages(SCOPE, { ...query, since: { timestamp: Date.now() + 60_000, id: 0 } });
        expect(next.timestamp).toBeLessThan(Date.now());
    });

    test('edits and deletions for everyone are stamped as changes', async () => {
        const target = { chatJid: CHAT, messageId: 'M1', fromMe: false, senderJid: CHAT };
        fake.queue({ affectedRows: 1 }, { affectedRows: 1 });
        await store.updateMessageContent(SCOPE, target, { messageType: 'conversation', text: 'x', mediaType: null, mimetype: null, fileName: null }, 5);
        expect(fake.queries[0]!.sql).toContain('changed_at = NULL');
        expect(fake.queries[1]!.sql).toStartWith('UPDATE whatsapp_messages SET changed_at = ?');

        fake.queries.length = 0;
        fake.queue([{ id: 1, raw: null }]);
        await store.markMessageDeleted(SCOPE, target);
        expect(fake.queries.some((q) => q.sql.includes('is_deleted = 1') && q.sql.includes('changed_at = NULL'))).toBe(true);
        expect(fake.queries.at(-1)!.sql).toStartWith('UPDATE whatsapp_messages SET changed_at = ?');
    });

    test('listChats escapes LIKE wildcards in search', async () => {
        fake.queue([]);
        await store.listChats(SCOPE, { limit: 10, offset: 0, unreadOnly: false, type: null, search: '50%_off!' });
        expect(fake.queries[0]!.params).toContain('%50!%!_off!!%');
        expect(fake.queries[0]!.sql).toContain("ESCAPE '!'");
    });

    test('listChatMessages returns chronological pages with hasMore', async () => {
        fake.queue([messageRow(3, 300), messageRow(2, 200), messageRow(1, 100)]);
        const page = await store.listChatMessages(SCOPE, CHAT, { limit: 2, before: { timestamp: 400, id: 9 } });
        expect(page.hasMore).toBe(true);
        expect(page.messages.map((m) => m.id)).toEqual(['M2', 'M3']);
        expect(fake.queries[0]!.sql).toContain('m.message_timestamp < ?');
        expect(fake.queries[0]!.sql).toContain('ORDER BY m.message_timestamp DESC');

        fake.queue([messageRow(4, 500)]);
        const after = await store.listChatMessages(SCOPE, CHAT, { limit: 2, after: { timestamp: 400, id: 9 } });
        expect(after.hasMore).toBe(false);
        expect(fake.queries[1]!.sql).toContain('m.message_timestamp > ?');
        expect(fake.queries[1]!.sql).toContain('ORDER BY m.message_timestamp ASC');
    });

    test('feed excludes history unless requested', async () => {
        fake.queue([], []);
        await store.listMessagesSince(SCOPE, { since: 3, limit: 10, fromMe: false, chatJid: CHAT, includeHistory: false });
        await store.listMessagesSince(SCOPE, { since: 3, limit: 10, fromMe: null, chatJid: null, includeHistory: true });
        expect(fake.queries[0]!.sql).toContain("m.source = 'live'");
        expect(fake.queries[0]!.sql).toContain('m.feed_seq > ?');
        expect(fake.queries[0]!.sql).toContain('ORDER BY m.feed_seq ASC');
        expect(fake.queries[0]!.params).toEqual(expect.arrayContaining([3, 0, CHAT]));
        expect(fake.queries[1]!.params).toContain(1);
    });

    test('upsertMessages merges duplicates only for the same author and never lowers status', async () => {
        fake.queue({ affectedRows: 1 });
        await store.upsertMessages(SCOPE, [messageInput({ source: 'history' })]);
        const sql = fake.queries[0]!.sql;
        expect(sql).toContain('ON DUPLICATE KEY UPDATE');
        expect(sql).toContain('from_me <=> VALUES(from_me) AND sender_jid <=> VALUES(sender_jid)');
        expect(sql).toContain("FIELD(COALESCE(VALUES(status), ''), 'pending', 'sent', 'delivered', 'error', 'read', 'played')");
        expect(sql).toContain("VALUES(source) = 'live', 'live', source");
        // the original arriving after its revoke gives the tombstone its real type (its unread slot)
        expect(sql).toContain("((is_deleted = 0 AND edited_at IS NULL) OR message_type = 'revoked'), VALUES(message_type), message_type");
    });

    test('stored messages get a feed position; a history copy arriving live is re-queued', async () => {
        fake.queue({ affectedRows: 1 }, { affectedRows: 0 }, [], { affectedRows: 0 }, { affectedRows: 0 }, { affectedRows: 1 });
        await store.upsertMessages(SCOPE, [messageInput({ source: 'live' })]);
        const [insert, purgeCleared, lateDeleted, purgeDeleted, activity, assign] = fake.queries;
        // a key deleted before its copy arrived releases the copy from the unread window once
        expect(lateDeleted!.sql).toContain('k.unread_released = 0 AND c.unread_initialized = 1');
        expect(lateDeleted!.sql).toContain('ORDER BY m.chat_jid, m.message_timestamp ASC, m.id ASC');
        // suppression is limited to the chats of the batch
        expect(purgeCleared!.sql).toContain('m.chat_jid IN (?)');
        expect(purgeCleared!.sql).toContain("m.source = 'history' AND m.message_timestamp <= c.history_cleared_at");
        // chat activity is derived from the rows that remain
        // (strictly: a chat whose remaining rows are all gone or deleted leaves the listing)
        expect(activity!.sql).toContain('SET c.last_message_at = ( SELECT m.message_timestamp');
        expect(activity!.sql).not.toContain('GREATEST');
        expect(activity!.sql).toContain('ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1');
        // suppression runs in the same transaction as the insert, before the feed position
        expect(purgeCleared!.sql).toContain('m.message_timestamp <= c.cleared_at');
        expect(purgeDeleted!.sql).toContain('JOIN whatsapp_deleted_keys k');
        // a later original fixes the time of a row first stored from an edit/revoke
        expect(insert!.sql).toContain('message_timestamp = IF((from_me <=> VALUES(from_me) AND sender_jid <=> VALUES(sender_jid)), LEAST(message_timestamp, VALUES(message_timestamp)), message_timestamp)');
        expect(insert!.sql).toContain(
            "feed_seq = IF((from_me <=> VALUES(from_me) AND sender_jid <=> VALUES(sender_jid)) AND is_deleted = 0 AND VALUES(source) = 'live' AND source = 'history', NULL, feed_seq)",
        );
        // feed_seq is reset before source flips (assignments run left to right)
        expect(insert!.sql.indexOf('feed_seq = IF')).toBeLessThan(insert!.sql.indexOf('source = IF'));
        expect(assign!.sql).toBe(
            'UPDATE whatsapp_messages SET feed_seq = NEXTVAL(whatsapp_feed_seq) WHERE tenant_id = ? AND account = ? AND feed_seq IS NULL ORDER BY id',
        );
    });

    test('insertMessagesIfAbsent never overwrites stored messages', async () => {
        fake.queue({ affectedRows: 0 }, { affectedRows: 0 });
        await store.insertMessagesIfAbsent(SCOPE, [messageInput({ messageType: 'unverifiedEdit', text: null })]);
        expect(fake.queries[0]!.sql).toStartWith('INSERT IGNORE INTO whatsapp_messages');
        expect(fake.queries[0]!.sql).not.toContain('ON DUPLICATE KEY UPDATE');
    });

    test('upsertMessages retries a failing batch row by row and clamps long fields', async () => {
        const errors: string[] = [];
        fake.queue(new Error('batch failed'), { affectedRows: 1 }, new Error('row failed'), { affectedRows: 1 });
        const failed = await store.upsertMessages(
            SCOPE,
            [
                messageInput({ messageId: 'OK', mimetype: 'x/'.padEnd(300, 'y'), fileName: '😀'.repeat(300), source: 'history' }),
                messageInput({ messageId: 'BAD', source: 'history' }),
                messageInput({ messageId: 'X'.repeat(200), source: 'history' }),
            ],
            (message) => errors.push(message.messageId),
        );
        expect(failed).toBe(2);
        expect(errors).toEqual(['X'.repeat(200), 'BAD']);
        const okParams = fake.queries[1]!.params;
        const mimetype = okParams.find((p) => typeof p === 'string' && p.startsWith('x/')) as string;
        const fileName = okParams.find((p) => typeof p === 'string' && p.startsWith('😀')) as string;
        expect(mimetype.length).toBe(128);
        expect(Array.from(fileName).length).toBe(255);
    });

    test('status and content updates report whether a row changed', async () => {
        fake.queue({ affectedRows: 1 }, { affectedRows: 0 });
        const target = { chatJid: CHAT, messageId: 'M1', fromMe: false, senderJid: CHAT };
        expect(await store.updateMessageStatus(SCOPE, target, 'read')).toBe(true);
        expect(
            await store.updateMessageContent(
                SCOPE,
                target,
                { messageType: 'conversation', text: 'x', mediaType: null, mimetype: null, fileName: null },
                1,
            ),
        ).toBe(false);
        expect(fake.queries[1]!.sql).toContain('sender_jid = ?');
        expect(fake.queries[1]!.sql).toContain('edited_at IS NULL OR edited_at < ?');
    });

    test('getUnreadWindow: the window starts at the N-th newest countable row; oldest unread first', async () => {
        fake.queue(
            [{ max_id: 50, window_size: 1500 }],
            [{ id: 6, message_timestamp: 60 }], // boundary
            [{ unread: 3 }],
            [
                { id: 6, message_id: 'M6', message_timestamp: 60, raw: '{}' },
                { id: 8, message_id: 'M8', message_timestamp: 80, raw: '{}' },
            ],
        );
        const window = await store.getUnreadWindow(SCOPE, CHAT, 2);
        const [snapshot, boundary, count, candidates] = fake.queries;
        expect(snapshot!.sql).toContain('MAX(m.id)');
        // the window also covers the rows already acknowledged through the API
        expect(snapshot!.sql).toContain('c.unread_count + c.unread_acknowledged');
        // no size cap: a backlog above 1000 is still located (oldest row of the window)
        expect(boundary!.sql).toContain('ORDER BY message_timestamp DESC, id DESC LIMIT 1 OFFSET ?');
        expect(boundary!.params).toContain(1499);
        // a "message deleted" placeholder takes its slot (as on the phone) and is acknowledged by key
        expect(boundary!.sql).not.toContain('is_deleted');
        expect(candidates!.sql).not.toContain('is_deleted');
        expect(count!.sql).not.toContain('is_deleted');
        expect(boundary!.sql).toContain("message_type NOT IN ('reactionMessage', 'revoked')");
        expect(count!.sql).toContain('message_timestamp > ? OR (message_timestamp = ? AND id >= ?)');
        expect(candidates!.sql).toContain('ORDER BY message_timestamp ASC, id ASC LIMIT ?');
        expect(candidates!.sql).toContain('id <= ?');
        expect(window).toEqual({
            candidates: [
                { rowId: 6, messageId: 'M6', timestamp: 60, raw: '{}', senderJid: null },
                { rowId: 8, messageId: 'M8', timestamp: 80, raw: '{}', senderJid: null },
            ],
            unreadInWindow: 3,
            oldest: { timestamp: 60, id: 6 },
            snapshotMaxId: 50,
            complete: true,
            exhausted: false,
            initialized: false,
            windowSize: 1500,
        });
    });

    test('getUnreadWindow: fewer stored rows than the window → incomplete and exhausted', async () => {
        fake.queue([{ max_id: 9, window_size: 5 }], [], [{ unread: 2 }], [{ id: 1, message_id: 'M1', message_timestamp: 1, raw: '{}' }]);
        const partial = await store.getUnreadWindow(SCOPE, CHAT, 100);
        expect(partial.complete).toBe(false);
        expect(partial.exhausted).toBe(true);
        expect(partial.oldest).toBeNull();
        expect(fake.queries[2]!.params).toEqual(expect.arrayContaining([-1]));
    });

    test('acknowledgeChatUnread keeps the acknowledged rows in the next window', async () => {
        await store.acknowledgeChatUnread(SCOPE, CHAT, 3);
        const [update] = fake.queries;
        const sql = update!.sql;
        expect(sql).not.toContain('unread_initialized');
        expect(sql.indexOf('unread_acknowledged = unread_acknowledged + LEAST(?, unread_count)')).toBeLessThan(
            sql.indexOf('unread_count = GREATEST(unread_count - ?, 0)'),
        );
    });

    test('absolute unread values clear the acknowledged count', async () => {
        await store.applyChatUnreadUpdate(SCOPE, CHAT, 0);
        await store.resetChatUnread(SCOPE, CHAT);
        await store.setUnreadToArrivalsAfter(SCOPE, CHAT, 5);
        expect(fake.queries[0]!.sql).toContain('unread_acknowledged = IF(? > 0, unread_acknowledged, 0)');
        expect(fake.queries[1]!.sql).toContain('unread_acknowledged = 0');
        expect(fake.queries[2]!.sql).toContain('c.unread_acknowledged = 0');
        // only a snapshot or a phone read sets the baseline: an API read never does
        expect(fake.queries[2]!.sql).not.toContain('unread_initialized');
    });

    test('mark-read writes are bounded by row id, never by timestamp alone', async () => {
        // row 1 found by id; row 2 not (a merge kept the other copy): found by identity
        fake.queue({ affectedRows: 1 }, { affectedRows: 0 }, { affectedRows: 1 }, { affectedRows: 3 }, { affectedRows: 1 });
        expect(await store.markRowsRead(SCOPE, [{ rowId: 1, messageId: 'A' }, { rowId: 2, messageId: 'B' }], CHAT)).toBe(2);
        expect(fake.queries[0]!.sql).toContain('WHERE id = ? AND tenant_id = ?');
        expect(fake.queries[2]!.sql).toContain('chat_jid = ? AND message_id = ? AND from_me = 0');
        expect(fake.queries).toHaveLength(3); // identity only when the row was not found
        await store.markReadBeforeWindow(SCOPE, CHAT, { timestamp: 60, id: 6 }, 50);
        await store.setUnreadToArrivalsAfter(SCOPE, CHAT, 50);
        const [, , , before, arrivals] = fake.queries;
        expect(before!.sql).toContain('id <= ?');
        expect(before!.sql).toContain('message_timestamp < ? OR (message_timestamp = ? AND id < ?)');
        expect(arrivals!.sql).toContain('m.id > ?');
        expect(arrivals!.sql).toContain("m.message_type NOT IN ('reactionMessage', 'revoked')");
    });

    test('mergeLidIntoPhoneJid does nothing when the LID is unknown', async () => {
        fake.queue([{ chats: 0, contacts: 0, senders: 0 }]);
        expect(await store.mergeLidIntoPhoneJid(SCOPE, '1@lid', CHAT)).toBe(false);
        expect(fake.queries).toHaveLength(1);
    });

    test('mergeLidIntoPhoneJid moves messages, chat and contact to the phone JID', async () => {
        fake.queue(
            [{ chats: 1, contacts: 1, senders: 0, deleted_keys: 0 }],
            { affectedRows: 0 }, // sender rewrite
            [{ size: 2 }], // LID unread window size
            [{ id: 3, message_timestamp: 30 }], // ... and its oldest row
            [{ size: 4 }], // phone chat unread window size
            [], // fewer rows than the window: all inside
            [{ n: 1 }], // incoming messages stored in both chats, inside both windows
            { affectedRows: 1 }, // keep deletion
            { affectedRows: 0 }, // keep newest edit
            { affectedRows: 0 }, // keep highest status
            { affectedRows: 0 }, // keep a live copy in the live feed
            { affectedRows: 2 }, // move
            { affectedRows: 0 }, // drop duplicates
            { affectedRows: 0 }, // move deleted-for-me keys
            { affectedRows: 0 }, // drop duplicate keys
            [{ name: null, is_group: 0, unread_count: 2, unread_initialized: 1, archived: 0, last_message_at: 50, cleared_at: 40 }],
            { affectedRows: 1 },
            { affectedRows: 1 },
            [{ name: 'Lidia', notify: null, verified_name: null }],
            { affectedRows: 1 },
            { affectedRows: 1 },
        );
        expect(await store.mergeLidIntoPhoneJid(SCOPE, '1@lid', CHAT)).toBe(true);
        const sql = fake.queries.map((q) => q.sql);
        expect(sql.some((s) => s.startsWith('UPDATE IGNORE whatsapp_messages SET chat_jid = ?'))).toBe(true);
        const reconcile = sql.filter((s) => s.startsWith('UPDATE whatsapp_messages p JOIN whatsapp_messages l'));
        expect(reconcile).toHaveLength(4);
        expect(reconcile[0]).toContain('p.is_deleted = 1, p.text = NULL, p.raw = l.raw');
        // a live copy under the LID promotes the phone row (keeping its feed position)
        expect(reconcile[3]).toContain("SET p.source = 'live', p.feed_seq = l.feed_seq");
        expect(reconcile[3]).toContain("p.source = 'history' AND l.source = 'live' AND p.is_deleted = 0");
        // reconciliation runs before rows are moved and leftovers deleted
        expect(sql.indexOf(reconcile[3]!)).toBeLessThan(sql.findIndex((s) => s.startsWith('UPDATE IGNORE')));
        expect(sql.some((s) => s.startsWith('DELETE FROM whatsapp_chats'))).toBe(true);
        expect(sql.some((s) => s.startsWith('DELETE FROM whatsapp_contacts'))).toBe(true);
        const chatInsert = fake.queries.find((q) => q.sql.startsWith('INSERT INTO whatsapp_chats'))!;
        expect(chatInsert.sql).toContain('cleared_at = NULLIF(GREATEST(');
        // both counters are added, minus the messages stored in both chats (counted by both)
        expect(chatInsert.sql).toContain('unread_count = GREATEST(unread_count + VALUES(unread_count) - ?, 0)');
        expect(chatInsert.params).toContain(1); // overlap = min(LID unread 2, 1 duplicate)
        const overlapQuery = fake.queries.find((q) => q.sql.startsWith('SELECT COUNT(*) AS n FROM whatsapp_messages l'))!;
        expect(overlapQuery.params).toEqual(expect.arrayContaining([30, 3, -1]));
        expect(chatInsert.params).toEqual(expect.arrayContaining([CHAT, 1, 40]));
        expect(sql.some((s) => s.startsWith('UPDATE IGNORE whatsapp_deleted_keys SET chat_jid = ?'))).toBe(true);
        // moved rows are suppressed too (cutoffs + deleted keys of the phone chat)
        expect(sql.some((s) => s.includes('JOIN whatsapp_deleted_keys k') && s.includes('m.chat_jid IN (?)'))).toBe(true);
        const contactInsert = fake.queries.find((q) => q.sql.startsWith('INSERT INTO whatsapp_contacts'))!;
        expect(contactInsert.params).toEqual(expect.arrayContaining([CHAT, '1@lid', 'Lidia']));
    });

    test('deleteTenantData removes the tenant rows of every account', async () => {
        fake.queue({ affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 });
        await store.deleteTenantData(7);
        expect(fake.queries.map((q) => q.sql)).toEqual([
            'DELETE FROM whatsapp_messages WHERE tenant_id = ?',
            'DELETE FROM whatsapp_chats WHERE tenant_id = ?',
            'DELETE FROM whatsapp_contacts WHERE tenant_id = ?',
            'DELETE FROM whatsapp_deleted_keys WHERE tenant_id = ?',
        ]);
    });

    test('deleteForMe remembers the key and removes the row, creating nothing visible', async () => {
        fake.queue([], { affectedRows: 1 }, { affectedRows: 0 });
        await store.deleteForMe(SCOPE, { chatJid: CHAT, messageId: 'M9', fromMe: false });
        expect(fake.queries.map((q) => q.sql.split(' (')[0])).toEqual([
            expect.stringContaining('SELECT id, message_timestamp, from_me, is_deleted, message_type'),
            'INSERT INTO whatsapp_deleted_keys',
            'DELETE FROM whatsapp_messages WHERE tenant_id = ? AND account = ? AND chat_jid = ? AND message_id = ? AND from_me = ?',
        ]);
        // not stored yet: released later, when its copy arrives
        expect(fake.queries[1]!.params.at(-1)).toBe(0);
        expect(fake.queries[1]!.sql).toContain('unread_released = GREATEST(unread_released, VALUES(unread_released))');
    });

    test('deleteForMe of a stored message recomputes the chat activity from what remains', async () => {
        fake.queue([], { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 });
        await store.deleteForMe(SCOPE, { chatJid: CHAT, messageId: 'M9', fromMe: false });
        const recompute = fake.queries[3]!.sql;
        expect(recompute).toContain('SET c.last_message_at = ( SELECT m.message_timestamp');
        expect(recompute).toContain('m.is_deleted = 0');
        expect(recompute).not.toContain('GREATEST');
    });

    const target = (unread: boolean) => ({
        id: 7, message_timestamp: 70, from_me: 0, is_deleted: 0, message_type: 'conversation', is_unread: unread ? 1 : 0,
    });

    test('deleting an unread message inside the window lowers the unread counter', async () => {
        fake.queue([target(true)], [{ unread_count: 2, unread_acknowledged: 0, newer: 1 }], { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 });
        await store.deleteForMe(SCOPE, { chatJid: CHAT, messageId: 'M7', fromMe: false });
        expect(fake.queries[1]!.sql).toContain('m.message_timestamp > ? OR (m.message_timestamp = ? AND m.id > ?)');
        expect(fake.queries[2]!.sql).toContain('SET unread_count = unread_count - 1');
        expect(fake.queries[3]!.params.at(-1)).toBe(1); // released now
        expect(fake.queries[4]!.sql).toStartWith('DELETE FROM whatsapp_messages');
    });

    test('deleting an acknowledged message inside the window shrinks the acknowledged part', async () => {
        fake.queue([target(false)], [{ unread_count: 1, unread_acknowledged: 3, newer: 2 }], { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 });
        await store.deleteForMe(SCOPE, { chatJid: CHAT, messageId: 'M7', fromMe: false });
        expect(fake.queries[2]!.sql).toContain('SET unread_acknowledged = unread_acknowledged - 1');
    });

    test('deleting an unread placeholder for me lowers the unread counter; a tombstone has no slot', async () => {
        fake.queue(
            [{ ...target(true), is_deleted: 1 }],
            [{ unread_count: 2, unread_acknowledged: 0, newer: 0 }],
            { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 },
        );
        await store.deleteForMe(SCOPE, { chatJid: CHAT, messageId: 'M7', fromMe: false });
        expect(fake.queries[2]!.sql).toContain('SET unread_count = unread_count - 1');

        fake.queries.length = 0;
        fake.queue([{ ...target(true), is_deleted: 1, message_type: 'revoked' }], { affectedRows: 1 }, { affectedRows: 1 }, { affectedRows: 1 });
        await store.deleteForMe(SCOPE, { chatJid: CHAT, messageId: 'T1', fromMe: false });
        expect(fake.queries.some((q) => q.sql.includes('unread_count - 1'))).toBe(false);
    });

    test('a deleted record is stored with its key only, never its content', async () => {
        const raw = JSON.stringify({ key: { remoteJid: CHAT, id: 'D1' }, messageTimestamp: 5, message: { conversation: 'gone' } });
        fake.queue({ affectedRows: 1 });
        await store.upsertMessages(SCOPE, [messageInput({ messageId: 'D1', isDeleted: true, raw })]);
        const params = fake.queries[0]!.params.map(String);
        expect(params.some((p) => p.includes('gone'))).toBe(false);
        expect(params).toContain(JSON.stringify({ key: { remoteJid: CHAT, id: 'D1' }, messageTimestamp: 5 }));
    });

    test('a message deleted for everyone keeps its slot and only its key (for the read receipt)', async () => {
        const raw = JSON.stringify({ key: { remoteJid: CHAT, id: 'M7', fromMe: false }, messageTimestamp: 70, message: { conversation: 'secret' } });
        fake.queue([{ id: 7, raw }], { affectedRows: 1 }, { affectedRows: 1 });
        expect(await store.markMessageDeleted(SCOPE, { chatJid: CHAT, messageId: 'M7', fromMe: false, senderJid: null })).toBe(true);
        expect(fake.queries.some((q) => q.sql.includes('unread_count - 1') || q.sql.includes('unread_acknowledged - 1'))).toBe(false);
        const update = fake.queries[1]!;
        expect(update.sql).toContain('SET is_deleted = 1, text = NULL, raw = ?, media_type = NULL, mimetype = NULL, file_name = NULL, file_length = NULL');
        const kept = JSON.parse(String(update.params[0]));
        expect(kept).toEqual({ key: { remoteJid: CHAT, id: 'M7', fromMe: false }, messageTimestamp: 70 });
        expect(String(update.params[0])).not.toContain('secret');

        fake.queries.length = 0;
        fake.queue([]); // already deleted: nothing to do
        expect(await store.markMessageDeleted(SCOPE, { chatJid: CHAT, messageId: 'M7', fromMe: false, senderJid: null })).toBe(false);
    });

    test('clearChat: stored rows up to the newest one go, history copies up to now are dropped', async () => {
        fake.queue([{ newest: 500 }], { affectedRows: 1 }, { affectedRows: 3 }, { affectedRows: 1 });
        await store.clearChat(SCOPE, CHAT, 900);
        const [newest, upsert, del, reset] = fake.queries;
        expect(newest!.sql).toContain('SELECT MAX(message_timestamp) AS newest');
        expect(upsert!.sql).toContain('history_cleared_at = GREATEST(');
        expect(upsert!.params).toEqual(expect.arrayContaining([500, 900]));
        expect(del!.params).toContain(500);
        expect(reset!.sql).toContain('SET last_message_at = NULL');

        fake.queries.length = 0;
        fake.queue([{ newest: null }]); // nothing stored yet: the cutoff is still recorded
        await store.clearChat(SCOPE, CHAT, 900);
        expect(fake.queries.map((q) => q.sql.split(' ')[0])).toEqual(['SELECT', 'INSERT', 'UPDATE']);
    });

});
