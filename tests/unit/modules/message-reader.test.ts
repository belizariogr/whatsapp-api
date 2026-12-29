import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { BufferJSON, getMediaKeys, type WAMessage, type WASocket } from '@whiskeysockets/baileys';
import * as authState from '../../../src/modules/auth-state.ts';
import * as store from '../../../src/modules/message-store.ts';
import * as realtime from '../../../src/modules/realtime.ts';
import { whatsappManager } from '../../../src/modules/connection-manager.ts';
import { historySyncTracker } from '../../../src/modules/history-sync.ts';
import {
    downloadMessageMedia,
    getChanges,
    getChatMessages,
    getMessage,
    getMessagesFeed,
    getQuotableMessage,
    markChatRead,
    parseRawMessage,
    MAX_MEDIA_FILE_BYTES,
    MAX_MEDIA_JSON_BYTES,
    requestChatHistory,
    requireScope,
    streamMessageMedia,
} from '../../../src/modules/message-reader.ts';
import { encryptMedia } from '../../helpers/media.ts';
import type { ChatSummary, StoredMessage } from '../../../src/modules/types.ts';

const CHAT_JID = '5511988887777@s.whatsapp.net';
const SCOPE = { tenantId: 1, account: '5511900000000' };

const chat: ChatSummary = {
    jid: CHAT_JID,
    phoneNumber: '5511988887777',
    name: 'João',
    isGroup: false,
    unreadCount: 2,
    archived: false,
    lastMessageAt: null,
    lastMessage: null,
};

function storedMessage(seq: number, timestamp: number, extra: Partial<StoredMessage> = {}): StoredMessage {
    return {
        seq,
        id: `M${seq}`,
        chatJid: CHAT_JID,
        fromMe: false,
        sender: CHAT_JID,
        senderPhone: '5511988887777',
        senderName: 'João',
        type: 'conversation',
        text: `msg ${seq}`,
        media: null,
        quotedMessageId: null,
        status: null,
        timestamp,
        date: null,
        isDeleted: false,
        editedAt: null,
        fromHistory: false,
        cursor: `${timestamp}_${seq}`,
        ...extra,
    };
}

function raw(id: string, timestamp = 1700000000, message: unknown = { conversation: 'x' }): string {
    return JSON.stringify(
        { key: { remoteJid: '99887766@lid', id, fromMe: false }, messageTimestamp: timestamp, message },
        BufferJSON.replacer,
    );
}

const spies: Array<{ mockRestore: () => void }> = [];
function track<T extends { mockRestore: () => void }>(spy: T): T {
    spies.push(spy);
    return spy;
}

let ensureConnectedSpy: ReturnType<typeof spyOn> | null = null;
let backgroundSpy: ReturnType<typeof spyOn> | null = null;

/** Paired tenant: credentials with `me.id`; the background reconnect is stubbed. */
function loggedIn(meId: string | null = '5511900000000:7@s.whatsapp.net') {
    track(
        spyOn(authState, 'useDatabaseAuthState').mockResolvedValue({
            state: { creds: { me: meId ? { id: meId } : undefined }, keys: {} },
            saveCreds: async () => undefined,
        } as never),
    );
    backgroundSpy = track(spyOn(whatsappManager, 'reconnectInBackground').mockImplementation(() => undefined));
    mockSocket({});
}

let connectedSpy: ReturnType<typeof spyOn> | null = null;

function mockSocket(partial: Partial<WASocket>) {
    // the connected socket (media reuploads use it without ever connecting)
    if (connectedSpy) connectedSpy.mockImplementation((() => partial as WASocket) as never);
    else connectedSpy = track(spyOn(whatsappManager, 'getConnectedSocket').mockImplementation((() => partial as WASocket) as never));
    if (ensureConnectedSpy) {
        ensureConnectedSpy.mockImplementation((async () => partial as WASocket) as never);
        return ensureConnectedSpy;
    }
    ensureConnectedSpy = track(
        spyOn(whatsappManager, 'ensureConnected').mockImplementation((async () => partial as WASocket) as never),
    );
    return ensureConnectedSpy;
}

describe('modules/message-reader', () => {
    afterEach(() => {
        while (spies.length) spies.pop()!.mockRestore();
        ensureConnectedSpy = null;
        connectedSpy = null;
    });

    test('requireScope uses the paired number and only asks for a passive background reconnect', async () => {
        loggedIn('551188880000:3@s.whatsapp.net');
        expect(await requireScope(1)).toEqual({ tenantId: 1, account: '5511988880000' });
        expect(backgroundSpy).toHaveBeenCalledWith(1);
        expect(ensureConnectedSpy).not.toHaveBeenCalled(); // never bypasses backoff / a 440 stop
    });

    test('requireScope rejects tenants without credentials', async () => {
        loggedIn(null);
        await expect(requireScope(1)).rejects.toMatchObject({ code: 'NOT_LOGGED_IN', statusCode: 401 });
        expect(backgroundSpy).not.toHaveBeenCalled();
    });

    test('getChatMessages reads the stored chat with cursors', async () => {
        loggedIn();
        const findChat = track(spyOn(store, 'findChat').mockResolvedValue(chat));
        const list = track(
            spyOn(store, 'listChatMessages').mockResolvedValue({
                messages: [storedMessage(1, 100), storedMessage(2, 200)],
                hasMore: true,
            }),
        );
        const page = await getChatMessages(1, CHAT_JID, { limit: 2 });
        expect(findChat).toHaveBeenCalledWith(SCOPE, CHAT_JID);
        expect(list).toHaveBeenCalledWith(SCOPE, CHAT_JID, { limit: 2 });
        expect(page.pagination).toEqual({ hasMore: true, before: '100_1', after: '200_2' });
    });

    test('getChatMessages: unknown chat → CHAT_NOT_FOUND; empty page keeps cursor', async () => {
        loggedIn();
        const findChat = track(spyOn(store, 'findChat').mockResolvedValue(null));
        await expect(getChatMessages(1, CHAT_JID, { limit: 10 })).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
        findChat.mockResolvedValue(chat);
        track(spyOn(store, 'listChatMessages').mockResolvedValue({ messages: [], hasMore: false }));
        const page = await getChatMessages(1, CHAT_JID, { limit: 10, after: { timestamp: 300, id: 9 } });
        expect(page.pagination).toEqual({ hasMore: false, before: null, after: '300_9' });
    });

    test('getMessagesFeed returns nextSince for polling', async () => {
        loggedIn();
        const query = { since: 10, limit: 100, fromMe: false, chatJid: null, includeHistory: false };
        const list = track(
            spyOn(store, 'listMessagesSince').mockResolvedValue({ messages: [storedMessage(11, 1), storedMessage(12, 2)], hasMore: false }),
        );
        expect((await getMessagesFeed(1, query)).nextSince).toBe(12);
        expect(list).toHaveBeenCalledWith(SCOPE, query);
        list.mockResolvedValue({ messages: [], hasMore: false });
        expect((await getMessagesFeed(1, { ...query, since: 12 })).nextSince).toBe(12);
    });

    test('getChanges groups the changed messages by chat, in chronological order', async () => {
        loggedIn();
        const OTHER = '5511900000000@s.whatsapp.net';
        track(spyOn(store, 'listChangedMessages').mockResolvedValue({
            messages: [storedMessage(2, 20), { ...storedMessage(3, 5), chatJid: OTHER }, storedMessage(1, 10)],
            hasMore: true,
            next: { timestamp: 1000, id: 9 },
        }));
        track(spyOn(store, 'findChats').mockResolvedValue([chat]));
        const page = await getChanges(1, { chatJids: null, from: null, until: null, limit: 3 });
        expect(page).toMatchObject({ nextSince: '1000_9', hasMore: true });
        expect(page.chats.map((c) => [c.jid, c.messages.map((m) => m.timestamp)])).toEqual([
            [CHAT_JID, [10, 20]],
            [OTHER, [5]], // no chat row: still delivered
        ]);
    });

    test('getMessage passes the optional chat and throws MESSAGE_NOT_FOUND', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue(null));
        const get = track(spyOn(store, 'getStoredMessage').mockResolvedValue(null));
        await expect(getMessage(1, 'NOPE', CHAT_JID)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
        expect(get).toHaveBeenCalledWith(SCOPE, 'NOPE', CHAT_JID);
    });

    test('a chat filter given as an old LID resolves to the chat it was merged into', async () => {
        loggedIn();
        const PHONE_CHAT = '5511977770000@s.whatsapp.net';
        const findChat = track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, jid: PHONE_CHAT }));
        const get = track(spyOn(store, 'getStoredMessage').mockResolvedValue({ message: storedMessage(1, 1), raw: null }));
        const feed = track(spyOn(store, 'listMessagesSince').mockResolvedValue({ messages: [], hasMore: false }));
        await getMessage(1, 'M1', '123@lid');
        await getMessagesFeed(1, { since: 0, limit: 10, fromMe: null, chatJid: '123@lid', includeHistory: false });
        expect(findChat).toHaveBeenCalledWith(SCOPE, '123@lid');
        expect(get).toHaveBeenCalledWith(SCOPE, 'M1', PHONE_CHAT);
        expect(feed.mock.calls[0]![1]).toMatchObject({ chatJid: PHONE_CHAT });
    });

    test('media: no media → NO_MEDIA; declared size above the caps → MEDIA_TOO_LARGE', async () => {
        loggedIn();
        const get = track(spyOn(store, 'getStoredMessage').mockResolvedValue({ message: storedMessage(1, 1), raw: raw('M1') }));
        await expect(downloadMessageMedia(1, 'M1')).rejects.toMatchObject({ code: 'NO_MEDIA', statusCode: 422 });

        const media = { type: 'document' as const, mimetype: 'application/pdf', fileName: 'a.pdf' };
        get.mockResolvedValue({ message: storedMessage(1, 1, { media: { ...media, fileLength: MAX_MEDIA_JSON_BYTES + 1 } }), raw: raw('M1') });
        await expect(downloadMessageMedia(1, 'M1')).rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE', statusCode: 413 });
        get.mockResolvedValue({ message: storedMessage(1, 1, { media: { ...media, fileLength: MAX_MEDIA_FILE_BYTES + 1 } }), raw: raw('M1') });
        await expect(streamMessageMedia(1, 'M1')).rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE' });
    });

    test('media: trusted URL fetched without redirects and decrypted', async () => {
        loggedIn();
        const mediaKey = randomBytes(32);
        const plain = Buffer.from('conteúdo do pdf '.repeat(20));
        const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'document');
        const encrypted = encryptMedia(plain, cipherKey, iv, macKey);
        const fetchSpy = track(
            spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(encrypted)) as never),
        );
        track(
            spyOn(store, 'getStoredMessage').mockResolvedValue({
                message: storedMessage(1, 1, { media: { type: 'document', mimetype: 'application/pdf', fileName: 'a.pdf', fileLength: plain.length } }),
                raw: raw('M1', 1, { documentMessage: { directPath: '/v/t62/doc', mediaKey } }),
            }),
        );
        const media = await downloadMessageMedia(1, 'M1');
        expect(media.buffer.equals(plain)).toBe(true);
        expect(media.mimetype).toBe('application/pdf');
        // a valid stored URL needs no WhatsApp connection (no forced reconnect)
        expect(ensureConnectedSpy).not.toHaveBeenCalled();
        const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://mmg.whatsapp.net/v/t62/doc');
        expect(init.redirect).toBe('error');
    });

    test('media: a download whose MAC does not match is refused', async () => {
        loggedIn();
        const mediaKey = randomBytes(32);
        const plain = Buffer.from('conteúdo adulterado '.repeat(20));
        const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'document');
        const encrypted = encryptMedia(plain, cipherKey, iv, macKey);
        encrypted[encrypted.length - 1]! ^= 0xff;
        track(spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(encrypted)) as never));
        track(
            spyOn(store, 'getStoredMessage').mockResolvedValue({
                message: storedMessage(1, 1, { media: { type: 'document', mimetype: 'application/pdf', fileName: 'a.pdf', fileLength: plain.length } }),
                raw: raw('M1', 1, { documentMessage: { directPath: '/v/t62/doc', mediaKey } }),
            }),
        );
        await expect(downloadMessageMedia(1, 'M1')).rejects.toMatchObject({ code: 'MEDIA_DOWNLOAD_FAILED', statusCode: 502 });
    });

    test('media: an expired video note is reuploaded as a video (Baileys only accepts that type)', async () => {
        loggedIn();
        const mediaKey = randomBytes(32);
        const plain = Buffer.from('ptv bytes '.repeat(10));
        const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'video');
        const encrypted = encryptMedia(plain, cipherKey, iv, macKey);
        let calls = 0;
        track(
            spyOn(globalThis, 'fetch').mockImplementation((async () =>
                ++calls === 1 ? new Response(null, { status: 410 }) : new Response(encrypted)) as never),
        );
        track(
            spyOn(store, 'getStoredMessage').mockResolvedValue({
                message: storedMessage(1, 1, { media: { type: 'video', mimetype: 'video/mp4', fileName: null, fileLength: plain.length } }),
                raw: raw('PTV', 1, { ptvMessage: { directPath: '/v/t62/old', mediaKey } }),
            }),
        );
        const updateMediaMessage = mock(async (m: WAMessage) => {
            expect(m.message?.videoMessage).toBeDefined(); // adapted for Baileys
            m.message!.videoMessage!.directPath = '/v/t62/new';
            return m;
        });
        mockSocket({ updateMediaMessage } as unknown as Partial<WASocket>);
        const saveRaw = track(spyOn(store, 'updateMessageRaw').mockResolvedValue(undefined));
        const media = await downloadMessageMedia(1, 'PTV');
        expect(media.buffer.equals(plain)).toBe(true);
        expect(updateMediaMessage).toHaveBeenCalledTimes(1);
        // the new location is kept (still as the original video note) for the next download
        const [, target, savedRaw] = saveRaw.mock.calls[0] as unknown as [unknown, { messageId: string }, string];
        expect(target.messageId).toBe('M1');
        expect(savedRaw).toContain('/v/t62/new');
        expect(JSON.parse(savedRaw).message.ptvMessage).toBeDefined();
    });

    test('media: an expired URL while disconnected never forces a reconnect', async () => {
        loggedIn();
        track(spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(null, { status: 404 })) as never));
        track(
            spyOn(store, 'getStoredMessage').mockResolvedValue({
                message: storedMessage(1, 1, { media: { type: 'document', mimetype: 'application/pdf', fileName: 'a.pdf', fileLength: 10 } }),
                raw: raw('M1', 1, { documentMessage: { directPath: '/v/t62/doc', mediaKey: randomBytes(32) } }),
            }),
        );
        connectedSpy!.mockImplementation((() => null) as never); // not connected (e.g. after a 440)
        // temporary (503, retryable), not "gone" (410)
        await expect(downloadMessageMedia(1, 'M1')).rejects.toMatchObject({ code: 'NOT_CONNECTED', statusCode: 503 });
        expect(ensureConnectedSpy).not.toHaveBeenCalled();
        expect(backgroundSpy).toHaveBeenCalledWith(1); // passive policy decides
    });

    test('media: a message deleted for everyone has no media (only its key is kept)', async () => {
        loggedIn();
        const media = { type: 'image' as const, mimetype: 'image/jpeg', fileName: null, fileLength: 10 };
        track(
            spyOn(store, 'getStoredMessage').mockResolvedValue({
                message: storedMessage(1, 1, { media, isDeleted: true }),
                raw: raw('M1'),
            }),
        );
        await expect(downloadMessageMedia(1, 'M1')).rejects.toMatchObject({ code: 'NO_MEDIA' });
    });

    test('media: a sender-chosen host is never contacted', async () => {
        loggedIn();
        const fetchSpy = track(spyOn(globalThis, 'fetch'));
        mockSocket({ updateMediaMessage: mock(async () => { throw new Error('no'); }) } as unknown as Partial<WASocket>);
        track(
            spyOn(store, 'getStoredMessage').mockResolvedValue({
                message: storedMessage(1, 1, { media: { type: 'document', mimetype: 'text/html', fileName: 'x', fileLength: 10 } }),
                raw: raw('M1', 1, {
                    documentMessage: { url: 'http://169.254.169.254/latest', directPath: '/v/t62/x', mediaKey: Buffer.alloc(32, 1) },
                }),
            }),
        );
        await expect(downloadMessageMedia(1, 'M1')).rejects.toMatchObject({ code: 'MEDIA_UNAVAILABLE', statusCode: 410 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    function markReadSpies(window: Awaited<ReturnType<typeof store.getUnreadWindow>>, marked: number) {
        return {
            window: track(spyOn(store, 'getUnreadWindow').mockResolvedValue(window)),
            rows: track(spyOn(store, 'markRowsRead').mockResolvedValue(marked)),
            before: track(spyOn(store, 'markReadBeforeWindow').mockResolvedValue(undefined)),
            arrivals: track(spyOn(store, 'setUnreadToArrivalsAfter').mockResolvedValue(undefined)),
            acknowledge: track(spyOn(store, 'acknowledgeChatUnread').mockResolvedValue(undefined)),
            syncing: track(spyOn(historySyncTracker, 'isSyncing').mockResolvedValue(false)),
            // unchanged between the two phases unless a test says otherwise
            state: track(
                spyOn(store, 'getUnreadState').mockResolvedValue({
                    initialized: window.initialized,
                    windowSize: window.windowSize,
                }),
            ),
        };
    }

    const win = (
        partial: Partial<Awaited<ReturnType<typeof store.getUnreadWindow>>>,
    ): Awaited<ReturnType<typeof store.getUnreadWindow>> => ({
        candidates: [],
        unreadInWindow: 0,
        oldest: null,
        snapshotMaxId: 0,
        complete: true,
        exhausted: false,
        initialized: true,
        windowSize: 2,
        ...partial,
    });

    test('markChatRead: whole window acknowledged → older rows read, counter = arrivals', async () => {
        loggedIn();
        const findChat = track(spyOn(store, 'findChat').mockResolvedValue(chat));
        // snapshot, re-resolution in the final phase (same chat), refreshed counter
        findChat.mockResolvedValueOnce(chat).mockResolvedValueOnce(chat).mockResolvedValueOnce({ ...chat, unreadCount: 0 });
        const spies = markReadSpies(
            {
                candidates: [
                    { rowId: 11, messageId: 'B', timestamp: 200, raw: raw('B') },
                    { rowId: 10, messageId: 'A', timestamp: 100, raw: raw('A') },
                ],
                unreadInWindow: 2,
                oldest: { timestamp: 100, id: 10 },
                snapshotMaxId: 11,
                complete: true,
                exhausted: false,
                initialized: true,
                windowSize: 2,
            },
            2,
        );
        const readMessages = mock(async () => undefined);
        mockSocket({ readMessages } as Partial<WASocket>);

        const result = await markChatRead(1, CHAT_JID);

        expect(spies.window).toHaveBeenCalledWith(SCOPE, CHAT_JID, 100);
        expect(readMessages).toHaveBeenCalledWith([
            { remoteJid: '99887766@lid', id: 'B', fromMe: false },
            { remoteJid: '99887766@lid', id: 'A', fromMe: false },
        ]);
        expect(spies.rows).toHaveBeenCalledWith(
            SCOPE,
            [expect.objectContaining({ rowId: 11, messageId: 'B' }), expect.objectContaining({ rowId: 10, messageId: 'A' })],
            CHAT_JID,
        );
        expect(spies.before).toHaveBeenCalledWith(SCOPE, CHAT_JID, { timestamp: 100, id: 10 }, 11);
        expect(spies.arrivals).toHaveBeenCalledWith(SCOPE, CHAT_JID, 11);
        expect(spies.acknowledge).not.toHaveBeenCalled();
        expect(result).toEqual({ chatJid: CHAT_JID, markedCount: 2, remainingUnread: 0 });
    });

    test('markChatRead: more unread than one page → only the marked count is subtracted', async () => {
        loggedIn();
        const findChat = track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 130 }));
        findChat
            .mockResolvedValueOnce({ ...chat, unreadCount: 130 })
            .mockResolvedValueOnce({ ...chat, unreadCount: 130 })
            .mockResolvedValueOnce({ ...chat, unreadCount: 30 });
        const candidates = Array.from({ length: 100 }, (_, i) => ({ rowId: i + 1, messageId: `M${i}`, timestamp: i, raw: raw(`M${i}`) }));
        const spies = markReadSpies(win({ candidates, unreadInWindow: 130, oldest: { timestamp: 0, id: 1 }, snapshotMaxId: 200 }), 100);
        mockSocket({ readMessages: mock(async () => undefined) } as Partial<WASocket>);

        const result = await markChatRead(1, CHAT_JID);

        expect(spies.acknowledge).toHaveBeenCalledWith(SCOPE, CHAT_JID, 100);
        expect(spies.before).not.toHaveBeenCalled();
        expect(spies.arrivals).not.toHaveBeenCalled();
        expect(result.remainingUnread).toBe(30);
    });

    test('markChatRead: nothing unread stored → no receipts, stale counter cleared', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 1 }));
        const spies = markReadSpies(win({ oldest: { timestamp: 50, id: 5 }, snapshotMaxId: 9 }), 0);
        const readMessages = mock(async () => undefined);
        mockSocket({ readMessages } as Partial<WASocket>);
        await markChatRead(1, CHAT_JID);
        expect(readMessages).not.toHaveBeenCalled();
        expect(spies.arrivals).toHaveBeenCalledWith(SCOPE, CHAT_JID, 9);
    });

    test('markChatRead: a chat marked as unread on the phone is announced once, when its counter clears', async () => {
        loggedIn();
        let unreadCount = 1;
        track(spyOn(store, 'findChat').mockImplementation(async () => ({ ...chat, unreadCount })));
        const spies = markReadSpies(win({ oldest: { timestamp: 50, id: 5 }, snapshotMaxId: 9 }), 0);
        spies.arrivals.mockImplementation(async () => {
            unreadCount = 0;
        });
        const announce = track(spyOn(realtime, 'announceConversationChange').mockImplementation(() => undefined));

        expect(await markChatRead(1, CHAT_JID)).toEqual({ chatJid: CHAT_JID, markedCount: 0, remainingUnread: 0 });
        expect(announce).toHaveBeenCalledTimes(1);

        // nothing changed: no new announcement, so screens never loop
        await markChatRead(1, CHAT_JID);
        expect(announce).toHaveBeenCalledTimes(1);
    });

    test('requestChatHistory anchors on the oldest message (timestamp in ms) and caps count', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue(chat));
        // the anchor time is the row's column, not the payload's
        const oldest = track(
            spyOn(store, 'getOldestChatMessageRaw').mockResolvedValue({ raw: raw('OLD', 1700000000), timestamp: 1600000000 }),
        );
        const fetchMessageHistory = mock(async () => 'REQ-1');
        mockSocket({ fetchMessageHistory } as unknown as Partial<WASocket>);

        const result = await requestChatHistory(1, CHAT_JID, 500);

        expect(oldest).toHaveBeenCalledWith(SCOPE, CHAT_JID);
        expect(fetchMessageHistory).toHaveBeenCalledWith(
            50,
            { remoteJid: '99887766@lid', id: 'OLD', fromMe: false },
            1600000000000,
        );
        expect(result).toEqual({ chatJid: CHAT_JID, requestId: 'REQ-1', requestedCount: 50, anchorMessageId: 'OLD' });
    });

    test('requestChatHistory needs an anchor message', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue(chat));
        track(spyOn(store, 'getOldestChatMessageRaw').mockResolvedValue(null));
        await expect(requestChatHistory(1, CHAT_JID, 10)).rejects.toMatchObject({ code: 'NO_HISTORY_ANCHOR' });
    });

    test('parseRawMessage restores protobuf bytes and keeps Baileys-only key fields', async () => {
        const { proto } = await import('@whiskeysockets/baileys');
        const decoded = proto.WebMessageInfo.decode(
            proto.WebMessageInfo.encode({
                key: { remoteJid: CHAT_JID, id: 'IMG' },
                messageTimestamp: 1700000000,
                message: { imageMessage: { mediaKey: new Uint8Array([1, 2, 3]) } },
            }).finish(),
        );
        const stored = JSON.stringify(
            { ...decoded.toJSON(), key: { remoteJid: CHAT_JID, id: 'IMG', remoteJidAlt: '1@lid' } },
            BufferJSON.replacer,
        );
        const parsed = parseRawMessage(stored);
        expect(Buffer.from(parsed.message!.imageMessage!.mediaKey!)).toEqual(Buffer.from([1, 2, 3]));
        expect(parsed.key.remoteJidAlt).toBe('1@lid');
    });

    test('markChatRead never resets the counter when unread messages are not all stored', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 5 }));
        const spies = markReadSpies(
            {
                candidates: [{ rowId: 1, messageId: 'A', timestamp: 1, raw: raw('A') }],
                unreadInWindow: 1,
                oldest: { timestamp: 1, id: 1 },
                snapshotMaxId: 1,
                complete: false,
                exhausted: true,
                initialized: true,
                windowSize: 5,
            },
            1,
        );
        // the pairing history may still bring the missing unread messages
        spies.syncing.mockResolvedValue(true);
        mockSocket({ readMessages: mock(async () => undefined) } as Partial<WASocket>);
        await markChatRead(1, CHAT_JID);
        expect(spies.arrivals).not.toHaveBeenCalled();
        expect(spies.before).not.toHaveBeenCalled();
        expect(spies.acknowledge).toHaveBeenCalledWith(SCOPE, CHAT_JID, 1);
    });

    test('markChatRead: a group key without participant gets the stored author', async () => {
        loggedIn();
        const GROUP_JID = '120363000000000009@g.us';
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, jid: GROUP_JID, unreadCount: 1 }));
        const groupRaw = JSON.stringify({ key: { remoteJid: GROUP_JID, id: 'GH', fromMe: false }, messageTimestamp: 1 });
        markReadSpies(
            win({ candidates: [{ rowId: 1, messageId: 'GH', timestamp: 1, raw: groupRaw, senderJid: '5511944440000@s.whatsapp.net' }], unreadInWindow: 1, oldest: { timestamp: 1, id: 1 }, snapshotMaxId: 1 }),
            1,
        );
        const readMessages = mock(async () => undefined);
        mockSocket({ readMessages } as Partial<WASocket>);
        await markChatRead(1, GROUP_JID);
        expect(readMessages).toHaveBeenCalledWith([
            { remoteJid: GROUP_JID, id: 'GH', fromMe: false, participant: '5511944440000@s.whatsapp.net' },
        ]);
    });

    test('markChatRead: a chat merged into its phone JID meanwhile only loses the acknowledged rows', async () => {
        loggedIn();
        const PHONE_CHAT = '5511977771111@s.whatsapp.net';
        const findChat = track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, jid: PHONE_CHAT, unreadCount: 2 }));
        findChat.mockResolvedValueOnce({ ...chat, unreadCount: 1 }); // the LID chat when the call starts
        const spies = markReadSpies(
            win({ candidates: [{ rowId: 5, messageId: 'L5', timestamp: 5, raw: raw('L5') }], unreadInWindow: 1, oldest: { timestamp: 5, id: 5 }, snapshotMaxId: 5 }),
            1,
        );
        mockSocket({ readMessages: mock(async () => undefined) } as Partial<WASocket>);
        const result = await markChatRead(1, CHAT_JID);
        expect(spies.acknowledge).toHaveBeenCalledWith(SCOPE, PHONE_CHAT, 1);
        expect(spies.arrivals).not.toHaveBeenCalled();
        expect(spies.before).not.toHaveBeenCalled();
        expect(result.chatJid).toBe(PHONE_CHAT);
    });

    test('markChatRead: counters that changed between the two phases are never reset', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 1 }));
        const spies = markReadSpies(
            win({ candidates: [{ rowId: 1, messageId: 'A', timestamp: 1, raw: raw('A') }], unreadInWindow: 1, oldest: { timestamp: 1, id: 1 }, snapshotMaxId: 1, windowSize: 1 }),
            1,
        );
        spies.state.mockResolvedValue({ initialized: true, windowSize: 3 }); // e.g. a LID chat folded in meanwhile
        mockSocket({ readMessages: mock(async () => undefined) } as Partial<WASocket>);
        await markChatRead(1, CHAT_JID);
        expect(spies.arrivals).not.toHaveBeenCalled();
        expect(spies.acknowledge).toHaveBeenCalledWith(SCOPE, CHAT_JID, 1);
    });

    test('markChatRead: a history baseline landing between the two phases is preserved', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 0 }));
        const spies = markReadSpies(win({ snapshotMaxId: 4, initialized: false }), 0);
        spies.state.mockResolvedValue({ initialized: true, windowSize: 0 }); // the snapshot arrived meanwhile
        mockSocket({ readMessages: mock(async () => undefined) } as Partial<WASocket>);
        await markChatRead(1, CHAT_JID);
        expect(spies.arrivals).not.toHaveBeenCalled();
        expect(spies.before).not.toHaveBeenCalled();
        expect(spies.acknowledge).toHaveBeenCalledWith(SCOPE, CHAT_JID, 0);
    });

    test('markChatRead while the chat snapshot may still come keeps the read rows in the window', async () => {
        loggedIn();
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 1 }));
        const spies = markReadSpies(
            win({
                candidates: [{ rowId: 9, messageId: 'LIVE', timestamp: 9, raw: raw('LIVE') }],
                unreadInWindow: 1,
                oldest: { timestamp: 9, id: 9 },
                snapshotMaxId: 9,
                initialized: false,
            }),
            1,
        );
        spies.syncing.mockResolvedValue(true);
        spies.state.mockResolvedValue({ initialized: false, windowSize: 2 });
        mockSocket({ readMessages: mock(async () => undefined) } as Partial<WASocket>);
        await markChatRead(1, CHAT_JID);
        // no reset: the snapshot's older unread messages must still be reachable after it lands
        expect(spies.arrivals).not.toHaveBeenCalled();
        expect(spies.before).not.toHaveBeenCalled();
        expect(spies.acknowledge).toHaveBeenCalledWith(SCOPE, CHAT_JID, 1);
    });

    test('markChatRead: a repeated call after a partial one never clears missing unread messages', async () => {
        loggedIn();
        // 5 unread, 2 of them stored and already read by the first call: the window (counter +
        // acknowledged) still reaches past them, so nothing is reset while history may deliver
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 3 }));
        const spies = markReadSpies(
            win({ unreadInWindow: 0, oldest: { timestamp: 1, id: 1 }, snapshotMaxId: 2, complete: false, exhausted: true }),
            0,
        );
        spies.syncing.mockResolvedValue(true);
        const readMessages = mock(async () => undefined);
        mockSocket({ readMessages } as Partial<WASocket>);
        const result = await markChatRead(1, CHAT_JID);
        expect(readMessages).not.toHaveBeenCalled();
        expect(spies.arrivals).not.toHaveBeenCalled();
        expect(spies.acknowledge).toHaveBeenCalledWith(SCOPE, CHAT_JID, 0);
        expect(result.remainingUnread).toBe(3);
    });

    test('markChatRead: unread messages that can never be stored do not keep the chat unread', async () => {
        loggedIn();
        // e.g. a call notice counted by WhatsApp but never stored, and no history sync running
        track(spyOn(store, 'findChat').mockResolvedValue({ ...chat, unreadCount: 1 }));
        const spies = markReadSpies(
            win({
                candidates: [{ rowId: 3, messageId: 'A', timestamp: 3, raw: raw('A') }],
                unreadInWindow: 1,
                oldest: { timestamp: 3, id: 3 },
                snapshotMaxId: 3,
                complete: false,
                exhausted: true,
            }),
            1,
        );
        spies.syncing.mockResolvedValue(false);
        mockSocket({ readMessages: mock(async () => undefined) } as Partial<WASocket>);
        await markChatRead(1, CHAT_JID);
        expect(spies.arrivals).toHaveBeenCalledWith(SCOPE, CHAT_JID, 3);
        expect(spies.acknowledge).not.toHaveBeenCalled();
    });

    test('getQuotableMessage finds the message of a Brazilian mobile sent without the 9th digit', async () => {
        loggedIn();
        const sendJid = '551188887777@s.whatsapp.net';
        const findChat = track(spyOn(store, 'findChat').mockResolvedValue(chat));
        const get = track(spyOn(store, 'getStoredMessage').mockResolvedValue({ message: storedMessage(1, 1700000000), raw: raw('M1') }));
        const quoted = await getQuotableMessage(1, sendJid, 'M1');
        expect(findChat).toHaveBeenCalledWith(SCOPE, CHAT_JID);
        expect(get).toHaveBeenCalledWith(SCOPE, 'M1', CHAT_JID);
        expect(quoted.key).toMatchObject({ id: 'M1', remoteJid: sendJid });
    });
});
