import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { WAMessage } from '@whiskeysockets/baileys';
import * as store from '../../../src/modules/message-store.ts';
import * as realtime from '../../../src/modules/realtime.ts';
import {
    buildMessageUpsert,
    clearTenantStore,
    enqueueTenantTask,
    JidResolver,
    MessageSync,
} from '../../../src/modules/message-sync.ts';

const OWN = '5511900000000@s.whatsapp.net';
const ACCOUNT = '5511900000000';
const CONTACT_PN = '5511988887777@s.whatsapp.net';
const CONTACT_LEGACY = '551188887777@s.whatsapp.net';
const CONTACT_LID = '99887766@lid';
const GROUP = '120363000000000000@g.us';
const ADMIN = '5511955550000@s.whatsapp.net';
const MEMBER = '5511944440000@s.whatsapp.net';
const TENANT = 1;
const SCOPE = { tenantId: TENANT, account: ACCOUNT };

const lidToPn: Record<string, string> = { [CONTACT_LID]: CONTACT_LEGACY };

function fakeSocket(userId: string | null = '5511900000000:3@s.whatsapp.net') {
    return {
        ev: new EventEmitter(),
        user: userId ? { id: userId } : undefined,
        signalRepository: {
            lidMapping: { getPNForLID: async (lid: string) => lidToPn[lid] ?? null },
        },
        groupMetadata: mock(async (id: string) => ({
            id,
            participants: [
                { id: ADMIN, admin: 'admin' },
                { id: MEMBER, admin: null },
            ],
        })),
    };
}

type FakeSocket = ReturnType<typeof fakeSocket>;

function message(partial: Partial<WAMessage> & { key: WAMessage['key'] }): WAMessage {
    return { messageTimestamp: 1700000000, ...partial } as WAMessage;
}

function fakeTracker() {
    return {
        chunkQueued: mock((_tenantId: number, _account: string, _info: unknown) => true),
        chunkStored: mock(async () => undefined),
        reset: mock(async () => undefined),
    };
}

function createSync(socket: FakeSocket = fakeSocket(), tracker = fakeTracker(), isSessionCurrent = () => true) {
    const sync = new MessageSync(TENANT, socket as never, tracker, isSessionCurrent);
    sync.attach(socket.ev as never);
    return { sync, socket, tracker, emit: (event: string, data: unknown) => socket.ev.emit(event, data) };
}

const flush = () => enqueueTenantTask(TENANT, 'flush', async () => undefined);

let protocolSeq = 0;
/** Raw protocol message as WhatsApp sends it: the actor's own key plus the action. */
function protocol(actorKey: WAMessage['key'], action: Record<string, unknown>, ts = 1700000100): WAMessage {
    return message({
        key: { ...actorKey, id: `PROTO${++protocolSeq}` },
        messageTimestamp: ts,
        message: { protocolMessage: action } as WAMessage['message'],
    });
}
const revoke = (actorKey: WAMessage['key'], id: string) => protocol(actorKey, { type: 0, key: { id } });
const editOf = (actorKey: WAMessage['key'], id: string, text: string, timestampMs?: number) =>
    protocol(actorKey, { type: 14, key: { id }, editedMessage: { conversation: text }, ...(timestampMs ? { timestampMs } : {}) });

const spies: Array<{ mockRestore: () => void }> = [];
function spyStore<K extends keyof typeof store>(name: K, impl: (...args: never[]) => unknown = async () => undefined) {
    const spy = spyOn(store, name).mockImplementation(impl as never);
    spies.push(spy);
    return spy;
}

describe('modules/message-sync', () => {
    let upsertChat: ReturnType<typeof spyStore>;
    let upsertMessages: ReturnType<typeof spyStore>;
    let upsertContacts: ReturnType<typeof spyStore>;
    let applyChatUnreadUpdate: ReturnType<typeof spyStore>;
    let decrementChatUnread: ReturnType<typeof spyStore>;
    let markMessageDeleted: ReturnType<typeof spyStore>;
    let updateMessageContent: ReturnType<typeof spyStore>;
    let updateMessageStatus: ReturnType<typeof spyStore>;
    let clearChat: ReturnType<typeof spyStore>;
    let mergeLid: ReturnType<typeof spyStore>;
    let insertIfAbsent: ReturnType<typeof spyStore>;
    let findRef: ReturnType<typeof spyStore>;

    beforeEach(() => {
        upsertChat = spyStore('upsertChat');
        upsertMessages = spyStore('upsertMessages', async () => 0);
        upsertContacts = spyStore('upsertContacts');
        applyChatUnreadUpdate = spyStore('applyChatUnreadUpdate');
        decrementChatUnread = spyStore('decrementChatUnread');
        markMessageDeleted = spyStore('markMessageDeleted', async () => true);
        updateMessageContent = spyStore('updateMessageContent', async () => true);
        updateMessageStatus = spyStore('updateMessageStatus', async () => true);
        clearChat = spyStore('clearChat');
        mergeLid = spyStore('mergeLidIntoPhoneJid', async () => true);
        insertIfAbsent = spyStore('insertMessagesIfAbsent');
        findRef = spyStore('findMessageRef', async () => ({ senderJid: MEMBER, isDeleted: false }));
    });

    afterEach(() => {
        while (spies.length) spies.pop()!.mockRestore();
    });

    test('announces changes of individual chats, not of groups', async () => {
        const announce = spyOn(realtime, 'announceConversationChange').mockImplementation(() => undefined);
        try {
            const { emit } = createSync();
            emit('messages.upsert', { type: 'notify', messages: [message({ key: { remoteJid: GROUP, id: 'G1' }, message: { conversation: '1' } })] });
            emit('chats.update', [{ id: GROUP, unreadCount: 1 }]);
            await flush();
            expect(announce).toHaveBeenCalledTimes(0);
            emit('messages.upsert', { type: 'notify', messages: [message({ key: { remoteJid: CONTACT_LID, id: 'A1' }, message: { conversation: '1' } })] });
            emit('chats.update', [{ id: CONTACT_PN, unreadCount: 0 }]);
            await flush();
            expect(announce.mock.calls).toEqual([[TENANT], [TENANT]]);
        } finally {
            announce.mockRestore();
        }
    });

    test('JidResolver canonicalizes phone JIDs and maps LIDs', async () => {
        const resolver = new JidResolver(fakeSocket() as never);
        expect(resolver.ownJid()).toBe(OWN);
        expect(resolver.account()).toBe(ACCOUNT);
        expect(await resolver.canonical(CONTACT_LEGACY)).toBe(CONTACT_PN);
        expect(await resolver.canonical('551188887777:4@s.whatsapp.net')).toBe(CONTACT_PN);
        expect(await resolver.canonical(CONTACT_LID)).toBe(CONTACT_PN);
        expect(await resolver.canonical('222@lid')).toBe('222@lid'); // unknown LID stays
        expect(await resolver.canonical('111@lid', '5511977776666@s.whatsapp.net')).toBe(
            '5511977776666@s.whatsapp.net',
        );
        // a mapping learned once is remembered (Baileys does not always persist it)
        expect(await resolver.canonical('111@lid')).toBe('5511977776666@s.whatsapp.net');
        expect(await resolver.canonical(GROUP)).toBe(GROUP);
        expect(await resolver.canonical(null)).toBeNull();
    });

    test('buildMessageUpsert for an incoming message addressed by LID', async () => {
        const record = await buildMessageUpsert(
            message({
                key: { remoteJid: CONTACT_LID, id: 'MSG1', fromMe: false },
                pushName: 'João',
                status: 3,
                message: { documentMessage: { fileName: 'a.pdf', mimetype: 'application/pdf', fileLength: 10 } },
            }),
            new JidResolver(fakeSocket() as never),
            'history',
        );
        expect(record).toMatchObject({
            chatJid: CONTACT_PN,
            senderJid: CONTACT_PN,
            pushName: 'João',
            mediaType: 'document',
            fileLength: 10,
            status: 'delivered',
            source: 'history',
        });
        expect(JSON.parse(record!.raw!).key.id).toBe('MSG1');
    });

    test('buildMessageUpsert: group participant, own messages and broadcast lists', async () => {
        const resolver = new JidResolver(fakeSocket() as never);
        const group = await buildMessageUpsert(
            message({ key: { remoteJid: GROUP, id: 'G1', participant: CONTACT_LID }, message: { conversation: 'oi' } }),
            resolver,
            'live',
        );
        expect(group).toMatchObject({ chatJid: GROUP, senderJid: CONTACT_PN });

        const mine = await buildMessageUpsert(
            message({ key: { remoteJid: CONTACT_PN, id: 'ME1', fromMe: true }, pushName: 'Eu', message: { conversation: 'r' } }),
            resolver,
            'live',
        );
        expect(mine).toMatchObject({ fromMe: true, senderJid: OWN, pushName: null });

        const broadcast = await buildMessageUpsert(
            message({ key: { remoteJid: '123@broadcast', id: 'B1', participant: CONTACT_LEGACY }, message: { conversation: 'promo' } }),
            resolver,
            'live',
        );
        expect(broadcast).toMatchObject({ chatJid: CONTACT_PN, senderJid: CONTACT_PN });
    });

    test('buildMessageUpsert skips status broadcast and protocol messages', async () => {
        const resolver = new JidResolver(fakeSocket() as never);
        expect(
            await buildMessageUpsert(
                message({ key: { remoteJid: 'status@broadcast', id: 'S1' }, message: { conversation: 'story' } }),
                resolver,
                'live',
            ),
        ).toBeNull();
        expect(
            await buildMessageUpsert(
                message({ key: { remoteJid: CONTACT_PN, id: 'P1' }, message: { protocolMessage: { type: 0 } } }),
                resolver,
                'live',
            ),
        ).toBeNull();
    });

    test('live upsert stores chat, messages (scoped by account) and sender names', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [
                message({ key: { remoteJid: CONTACT_LEGACY, id: 'A' }, pushName: 'João', message: { conversation: '1' } }),
                message({ key: { remoteJid: CONTACT_PN, id: 'B' }, messageTimestamp: 1700000050, message: { conversation: '2' } }),
            ],
        });
        await flush();
        expect(upsertChat).toHaveBeenCalledTimes(1);
        // activity time comes from the stored rows (purgeSuppressed), not from the batch
        expect(upsertChat).toHaveBeenCalledWith(SCOPE, { jid: CONTACT_PN, isGroup: false });
        const [scope, records] = upsertMessages.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(scope).toEqual(SCOPE);
        expect(records.map((r) => [r.messageId, r.chatJid, r.source])).toEqual([
            ['A', CONTACT_PN, 'live'],
            ['B', CONTACT_PN, 'live'],
        ]);
        expect(upsertContacts).toHaveBeenCalledWith(SCOPE, [{ jid: CONTACT_PN, notify: 'João', fromHistory: false }]);
    });

    test('events are skipped while the account is unknown', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        const { emit } = createSync(fakeSocket(null));
        emit('messages.upsert', { type: 'notify', messages: [message({ key: { remoteJid: CONTACT_PN, id: 'A' }, message: { conversation: '1' } })] });
        await flush();
        warn.mockRestore();
        expect(upsertMessages).not.toHaveBeenCalled();
    });

    test('edits and deletes come only from raw protocol messages, bound to their actor', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [
                editOf({ remoteJid: CONTACT_LEGACY, fromMe: false }, 'E1', 'novo', 1700000100123),
                revoke({ remoteJid: GROUP, fromMe: false, participant: MEMBER }, 'G1'),
            ],
        });
        await flush();
        expect(updateMessageContent).toHaveBeenCalledWith(
            SCOPE,
            { chatJid: CONTACT_PN, messageId: 'E1', fromMe: false, senderJid: CONTACT_PN },
            expect.objectContaining({ text: 'novo' }),
            1700000100123,
        );
        expect(markMessageDeleted).toHaveBeenCalledWith(SCOPE, {
            chatJid: GROUP,
            messageId: 'G1',
            fromMe: false,
            senderJid: MEMBER,
        });
        expect(upsertMessages).not.toHaveBeenCalled(); // protocol messages are not conversation rows
    });

    test('messages.update edit/revoke payloads are ignored (only status is trusted)', async () => {
        const { emit } = createSync();
        emit('messages.update', [
            { key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: MEMBER }, update: { message: { editedMessage: { message: { conversation: 'x' } } } } },
            { key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: MEMBER }, update: { message: null } },
        ]);
        await flush();
        expect(updateMessageContent).not.toHaveBeenCalled();
        expect(markMessageDeleted).not.toHaveBeenCalled();
    });

    test('group revoke of another member only applies when the actor is an admin', async () => {
        markMessageDeleted.mockImplementation((async (_scope: unknown, target: store.MessageTarget) =>
            target.senderJid === null) as never);
        const { emit, socket } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [
                revoke({ remoteJid: GROUP, fromMe: false, participant: MEMBER }, 'G2'),
                revoke({ remoteJid: GROUP, fromMe: false, participant: ADMIN }, 'G3'),
            ],
        });
        await flush();
        const calls = markMessageDeleted.mock.calls as unknown as Array<[unknown, store.MessageTarget]>;
        expect(calls.filter(([, t]) => t.senderJid === null).map(([, t]) => t.messageId)).toEqual(['G3']);
        expect(socket.groupMetadata).toHaveBeenCalledTimes(1); // cached
    });

    test('read on another device lowers unread once; statuses only move forward in the store', async () => {
        updateMessageStatus.mockImplementationOnce((async () => true) as never);
        updateMessageStatus.mockImplementationOnce((async () => true) as never);
        updateMessageStatus.mockImplementationOnce((async () => false) as never);
        const { emit } = createSync();
        emit('messages.update', [
            { key: { remoteJid: CONTACT_PN, id: 'R1', fromMe: false }, update: { status: 4 } },
            { key: { remoteJid: CONTACT_PN, id: 'R1', fromMe: false }, update: { status: 4 } },
        ]);
        await flush();
        expect(decrementChatUnread).toHaveBeenCalledTimes(1);
        expect(decrementChatUnread).toHaveBeenCalledWith(SCOPE, CONTACT_PN, 1);
    });

    test('group receipts update the status of own messages', async () => {
        const { emit } = createSync();
        emit('message-receipt.update', [
            { key: { remoteJid: GROUP, id: 'O1', fromMe: true }, receipt: { userJid: MEMBER, readTimestamp: 1 } },
            { key: { remoteJid: GROUP, id: 'O2', fromMe: true }, receipt: { userJid: MEMBER, receiptTimestamp: 1 } },
        ]);
        await flush();
        const calls = updateMessageStatus.mock.calls as unknown as Array<[unknown, store.MessageTarget, string]>;
        expect(calls.map(([, t, s]) => [t.messageId, t.fromMe, s])).toEqual([
            ['O1', true, 'read'],
            ['O2', true, 'delivered'],
        ]);
    });

    test('chats.update applies unread deltas; history chats only set unread on insert', async () => {
        const { emit } = createSync();
        emit('chats.update', [{ id: CONTACT_LID, unreadCount: 1 }]);
        await flush();
        expect(upsertChat).toHaveBeenCalledWith(SCOPE, expect.objectContaining({ jid: CONTACT_PN, initialUnreadCount: null }));
        expect(applyChatUnreadUpdate).toHaveBeenCalledWith(SCOPE, CONTACT_PN, 1);

        emit('messaging-history.set', {
            syncType: 2,
            progress: 10,
            contacts: [],
            chats: [{ id: GROUP, name: 'Equipe', unreadCount: 4, conversationTimestamp: 1700000500 }],
            messages: [],
        });
        await flush();
        expect(upsertChat).toHaveBeenCalledWith(SCOPE, {
            jid: GROUP,
            name: 'Equipe',
            isGroup: true,
            initialUnreadCount: 4,
            archived: null,
            lastMessageAt: 1700000500,
            fromHistory: true,
        });
    });

    test('history chunk: counted on arrival, history source, edits and LID mappings', async () => {
        const tracker = fakeTracker();
        const order: string[] = [];
        tracker.chunkQueued.mockImplementation(((..._args: unknown[]) => order.push('queued') > 0) as never);
        tracker.chunkStored.mockImplementation((async () => order.push('stored')) as never);
        upsertMessages.mockImplementation((async () => {
            order.push('messages');
            return 0;
        }) as never);
        const { emit } = createSync(fakeSocket(), tracker);
        emit('messaging-history.set', {
            syncType: 2,
            progress: 40,
            contacts: [{ id: CONTACT_LID, phoneNumber: CONTACT_LEGACY, name: 'João Silva' }],
            chats: [],
            messages: [
                message({ key: { remoteJid: GROUP, id: 'H1', participant: CONTACT_PN }, message: { conversation: 'antiga' } }),
                message({
                    key: { remoteJid: CONTACT_PN, id: 'EDIT', fromMe: false },
                    message: { protocolMessage: { type: 14, key: { id: 'H0' }, editedMessage: { conversation: 'corrigida' } } },
                }),
            ],
            lidPnMappings: [{ lid: '555@lid', pn: '551177776666@s.whatsapp.net' }],
        });
        expect(order).toEqual(['queued']); // counted synchronously, before the queue runs
        await flush();

        expect(order).toEqual(['queued', 'messages', 'stored']);
        expect(tracker.chunkQueued).toHaveBeenCalledWith(TENANT, ACCOUNT, { syncType: 2, progress: 40 });
        expect(upsertContacts).toHaveBeenCalledWith(SCOPE, [
            { jid: CONTACT_PN, lid: CONTACT_LID, name: 'João Silva', notify: null, verifiedName: null, fromHistory: true },
        ]);
        const [, records] = upsertMessages.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(records.map((r) => [r.messageId, r.source])).toEqual([['H1', 'history']]);
        expect(updateMessageContent).toHaveBeenCalledWith(
            SCOPE,
            { chatJid: CONTACT_PN, messageId: 'H0', fromMe: false, senderJid: CONTACT_PN },
            expect.objectContaining({ text: 'corrigida' }),
            1700000000000, // no timestampMs: envelope time in ms
        );
        expect(mergeLid).toHaveBeenCalledWith(SCOPE, '555@lid', '5511977776666@s.whatsapp.net');
    });

    test('lid-mapping.update merges the LID conversation into the phone JID', async () => {
        const { emit } = createSync();
        emit('lid-mapping.update', { lid: '42:3@lid', pn: '551166665555:1@s.whatsapp.net' });
        await flush();
        expect(mergeLid).toHaveBeenCalledWith(SCOPE, '42@lid', '5511966665555@s.whatsapp.net');
    });

    test('delete-for-me suppresses the key; deleting a chat clears it', async () => {
        const deleteForMe = spyStore('deleteForMe');
        const { emit } = createSync();
        emit('messages.delete', { keys: [{ remoteJid: CONTACT_LEGACY, id: 'D1', fromMe: true }] });
        emit('chats.delete', [CONTACT_LID]);
        await flush();
        expect(deleteForMe).toHaveBeenCalledWith(SCOPE, expect.objectContaining({ chatJid: CONTACT_PN, messageId: 'D1', fromMe: true }));
        expect(insertIfAbsent).not.toHaveBeenCalled(); // nothing visible is created
        expect(clearChat).toHaveBeenCalledWith(SCOPE, CONTACT_PN, expect.any(Number));
    });

    test('a positive unread delta folded into chats.upsert is applied', async () => {
        const { emit } = createSync();
        emit('chats.upsert', [{ id: CONTACT_PN, unreadCount: 2 }]);
        await flush();
        expect(applyChatUnreadUpdate).toHaveBeenCalledWith(SCOPE, CONTACT_PN, 2);
    });

    test('pending statuses keep the strongest value and an early own read lowers unread on store', async () => {
        updateMessageStatus.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('messages.update', [
            { key: { remoteJid: CONTACT_PN, id: 'OUT', fromMe: true }, update: { status: 4 } },
            { key: { remoteJid: CONTACT_PN, id: 'OUT', fromMe: true }, update: { status: 3 } },
        ]);
        emit('message-receipt.update', [
            { key: { remoteJid: GROUP, id: 'IN', fromMe: true }, receipt: { userJid: '5511900000000:2@s.whatsapp.net', readTimestamp: 1 } },
        ]);
        await flush();
        emit('messages.upsert', {
            type: 'append',
            messages: [
                message({ key: { remoteJid: CONTACT_PN, id: 'OUT', fromMe: true }, status: 2, message: { conversation: 'x' } }),
                message({ key: { remoteJid: GROUP, id: 'IN', participant: MEMBER }, message: { conversation: 'y' } }),
            ],
        });
        await flush();
        const [, records] = upsertMessages.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(records.map((r) => [r.messageId, r.status])).toEqual([
            ['OUT', 'read'],
            ['IN', 'read'],
        ]);
        expect(decrementChatUnread).toHaveBeenCalledWith(SCOPE, GROUP, 1);
    });

    test('only history snapshots set the unread baseline of a chat', async () => {
        const { emit } = createSync();
        emit('chats.upsert', [{ id: CONTACT_PN, unreadCount: 3 }]);
        await flush();
        expect(upsertChat).toHaveBeenCalledWith(SCOPE, expect.objectContaining({ jid: CONTACT_PN, initialUnreadCount: null }));
    });

    test('this account revoking another member message leaves the tombstone in the original direction', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'append',
            messages: [protocol({ remoteJid: GROUP, fromMe: true }, { type: 0, key: { id: 'G7', fromMe: false, participant: MEMBER } })],
        });
        await flush();
        const [, rows] = insertIfAbsent.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(rows[0]).toMatchObject({ messageId: 'G7', fromMe: false, senderJid: MEMBER, isDeleted: true });
        // the placeholder keeps the original's key as we see it (never the revoker's fromMe: true)
        expect(JSON.parse(rows[0]!.raw!).key).toEqual({ remoteJid: GROUP, id: 'G7', fromMe: false, participant: MEMBER });
    });

    test('an admin deleting our message still queued in history leaves the tombstone on OUR row', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [protocol({ remoteJid: GROUP, fromMe: false, participant: ADMIN }, { type: 0, key: { id: 'MINE', fromMe: false, participant: OWN } })],
        });
        await flush();
        const [, rows] = insertIfAbsent.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(rows[0]).toMatchObject({ messageId: 'MINE', fromMe: true, senderJid: OWN, isDeleted: true });
        expect(JSON.parse(rows[0]!.raw!).key).toEqual({ remoteJid: GROUP, id: 'MINE', fromMe: true });
    });

    test('a non-admin cannot leave a tombstone for another member\'s message', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [protocol({ remoteJid: GROUP, fromMe: false, participant: MEMBER }, { type: 0, key: { id: 'X9', fromMe: false, participant: ADMIN } })],
        });
        await flush();
        expect(insertIfAbsent).not.toHaveBeenCalled();
    });

    test('a member deleting their own message still leaves a tombstone', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [protocol({ remoteJid: GROUP, fromMe: false, participant: MEMBER }, { type: 0, key: { id: 'OWNDEL', fromMe: true, participant: '999@lid' } })],
        });
        await flush();
        const [, rows] = insertIfAbsent.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(rows[0]).toMatchObject({ messageId: 'OWNDEL', fromMe: false, senderJid: MEMBER, isDeleted: true });
        // a member deleting their own message: they are the participant of the original
        expect(JSON.parse(rows[0]!.raw!).key).toEqual({ remoteJid: GROUP, id: 'OWNDEL', fromMe: false, participant: MEMBER });
    });

    test('an original folded into its revoke by the buffer keeps its slot (validated by the protocol revoke)', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        const { proto } = await import('@whiskeysockets/baileys');
        // as Baileys' buffer leaves it: the original's timestamp, the REVOKE's own key, no content
        const protocolRevoke = revoke({ remoteJid: CONTACT_PN, fromMe: false }, 'FOLD1');
        const folded = message({
            key: protocolRevoke.key,
            messageTimestamp: 1700000010,
            message: null,
            messageStubType: proto.WebMessageInfo.StubType.REVOKE,
        });
        emit('messages.upsert', { type: 'notify', messages: [folded, protocolRevoke] });
        await flush();
        expect(upsertMessages).not.toHaveBeenCalled(); // the folded record itself is never stored
        const [, rows] = insertIfAbsent.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(rows[0]).toMatchObject({ messageId: 'FOLD1', messageType: 'deleted', timestamp: 1700000010, isDeleted: true });
        expect(JSON.parse(rows[0]!.raw!).key).toEqual({ remoteJid: CONTACT_PN, id: 'FOLD1', fromMe: false });
    });

    test('a folded original and its revoke in different events still meet (either order)', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const place = spyStore('placeFoldedOriginal');
        const { proto } = await import('@whiskeysockets/baileys');
        const { emit } = createSync();
        const foldedOf = (revokeKey: WAMessage['key'], ts: number) =>
            message({ key: revokeKey, messageTimestamp: ts, message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE });

        // revoke first (live upserts), folded original later (history set of the same flush)
        const first = revoke({ remoteJid: CONTACT_PN, fromMe: false }, 'X1');
        emit('messages.upsert', { type: 'notify', messages: [first] });
        await flush();
        emit('messaging-history.set', { syncType: 2, progress: 50, chats: [], contacts: [], messages: [foldedOf(first.key, 1700000001)] });
        await enqueueTenantTask(TENANT, 'flush', async () => undefined, 'history');
        expect(place).toHaveBeenCalledWith(SCOPE, { chatJid: CONTACT_PN, messageId: 'X1', fromMe: false }, 'deleted', 1700000001);

        // folded original first, revoke later
        const second = revoke({ remoteJid: CONTACT_PN, fromMe: false }, 'X2');
        emit('messages.upsert', { type: 'notify', messages: [foldedOf(second.key, 1700000002)] });
        await flush();
        emit('messages.upsert', { type: 'notify', messages: [second] });
        await flush();
        const rows = insertIfAbsent.mock.calls.map((call) => (call as unknown as [unknown, store.MessageUpsert[]])[1][0]!);
        expect(rows.find((row) => row.messageId === 'X2')).toMatchObject({ messageType: 'deleted', timestamp: 1700000002 });
    });

    test('a folded original without a validated revoke is ignored', async () => {
        const { emit } = createSync();
        const { proto } = await import('@whiskeysockets/baileys');
        emit('messages.upsert', {
            type: 'notify',
            messages: [
                message({
                    key: { remoteJid: CONTACT_PN, id: 'FOLD2', fromMe: false },
                    message: null,
                    messageStubType: proto.WebMessageInfo.StubType.REVOKE,
                }),
            ],
        });
        await flush();
        expect(upsertMessages).not.toHaveBeenCalled();
        expect(insertIfAbsent).not.toHaveBeenCalled();
    });

    test('a failing item does not stop the rest of the batch', async () => {
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        updateMessageStatus.mockImplementationOnce((async () => {
            throw new Error('db down');
        }) as never);
        const { emit } = createSync();
        emit('messages.update', [
            { key: { remoteJid: CONTACT_PN, id: 'F1', fromMe: true }, update: { status: 3 } },
            { key: { remoteJid: CONTACT_PN, id: 'F2', fromMe: true }, update: { status: 3 } },
        ]);
        await flush();
        errorSpy.mockRestore();
        expect(updateMessageStatus).toHaveBeenCalledTimes(2);
    });

    test('writes of every socket of a tenant share one queue; clear runs after pending writes', async () => {
        const order: string[] = [];
        upsertMessages.mockImplementation((async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            order.push('write');
            return 0;
        }) as never);
        const deleteTenantData = spyStore('deleteTenantData', async () => {
            order.push('clear');
        });
        const first = createSync();
        const second = createSync();
        first.emit('messages.upsert', { type: 'notify', messages: [message({ key: { remoteJid: CONTACT_PN, id: 'Q1' }, message: { conversation: 'a' } })] });
        second.emit('messages.upsert', { type: 'notify', messages: [message({ key: { remoteJid: CONTACT_PN, id: 'Q2' }, message: { conversation: 'b' } })] });
        const tracker = fakeTracker();
        await clearTenantStore(TENANT, tracker);
        expect(order).toEqual(['write', 'write', 'clear']);
        expect(deleteTenantData).toHaveBeenCalledWith(TENANT);
        expect(tracker.reset).toHaveBeenCalledWith(TENANT);
    });

    const historyChunk = () => ({
        syncType: 2,
        progress: 10,
        contacts: [],
        chats: [],
        messages: [message({ key: { remoteJid: CONTACT_PN, id: 'X' }, message: { conversation: 'x' } })],
    });
    const flushHistory = () => enqueueTenantTask(TENANT, 'flush', async () => undefined, 'history');

    test('a history chunk that cannot be stored is retried, then reported as failed (never blocks completion)', async () => {
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        upsertMessages.mockImplementation((async () => {
            throw new Error('db down');
        }) as never);
        const tracker = fakeTracker();
        const { emit } = createSync(fakeSocket(), tracker);
        emit('messaging-history.set', historyChunk());
        await flushHistory();
        errorSpy.mockRestore();
        expect(upsertMessages).toHaveBeenCalledTimes(3); // attempts
        expect(tracker.chunkStored).toHaveBeenCalledTimes(1);
        expect(tracker.chunkStored).toHaveBeenCalledWith(TENANT, { syncType: 2, progress: 10 }, true);
    }, 10_000);

    test('a retried history chunk still gets the statuses remembered before it', async () => {
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        updateMessageStatus.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        let calls = 0;
        upsertMessages.mockImplementation((async () => {
            if (++calls === 1) throw new Error('db blip');
            return 0;
        }) as never);
        const { emit } = createSync();
        emit('messages.update', [{ key: { remoteJid: CONTACT_PN, id: 'OWNX', fromMe: true }, update: { status: 4 } }]);
        await flush();
        emit('messaging-history.set', {
            ...historyChunk(),
            messages: [message({ key: { remoteJid: CONTACT_PN, id: 'OWNX', fromMe: true }, status: 2, message: { conversation: 'x' } })],
        });
        await flushHistory();
        errorSpy.mockRestore();
        const [, records] = upsertMessages.mock.calls[1] as unknown as [unknown, store.MessageUpsert[]];
        expect(records[0]!.status).toBe('read'); // given back after the failed attempt
    }, 10_000);

    test('a history chunk that fails once is stored on the retry', async () => {
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        let calls = 0;
        upsertMessages.mockImplementation((async () => {
            if (++calls === 1) throw new Error('db blip');
            return 0;
        }) as never);
        const tracker = fakeTracker();
        const { emit } = createSync(fakeSocket(), tracker);
        emit('messaging-history.set', historyChunk());
        await flushHistory();
        errorSpy.mockRestore();
        expect(calls).toBe(2);
        expect(tracker.chunkStored).toHaveBeenCalledWith(TENANT, { syncType: 2, progress: 10 }, false);
    }, 10_000);

    test('buffered edits never overwrite: placeholder if absent, protocol edit with author check', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [
                // Baileys folded an edit into G1 (original author: MEMBER); its actor is unknown here
                message({ key: { remoteJid: GROUP, id: 'G1', participant: MEMBER }, message: { editedMessage: { message: { conversation: 'spoof' } } } }),
                editOf({ remoteJid: GROUP, fromMe: false, participant: ADMIN }, 'G1', 'spoof'),
                editOf({ remoteJid: GROUP, fromMe: false, participant: MEMBER }, 'G1', 'ok'),
            ],
        });
        await flush();
        expect(upsertMessages).not.toHaveBeenCalled();
        const [, placeholders] = insertIfAbsent.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(placeholders.map((r) => [r.messageId, r.messageType, r.text])).toEqual([['G1', 'unverifiedEdit', null]]);
        const edits = updateMessageContent.mock.calls as unknown as Array<[unknown, store.MessageTarget, { text: string }]>;
        expect(edits.map(([, t, d]) => [t.messageId, t.senderJid, d.text])).toEqual([
            ['G1', ADMIN, 'spoof'], // rejected by the store's author check (sender_jid = MEMBER)
            ['G1', MEMBER, 'ok'],
        ]);
    });

    test('this account can delete other members\' messages when it is a group admin', async () => {
        markMessageDeleted.mockImplementation((async (_scope: unknown, target: store.MessageTarget) =>
            target.senderJid === null) as never);
        const socket = fakeSocket();
        socket.groupMetadata.mockImplementation((async (id: string) => ({
            id,
            participants: [{ id: OWN, admin: 'admin' }],
        })) as never);
        const { emit } = createSync(socket);
        emit('messages.upsert', { type: 'append', messages: [revoke({ remoteJid: GROUP, fromMe: true }, 'G9')] });
        await flush();
        const calls = markMessageDeleted.mock.calls as unknown as Array<[unknown, store.MessageTarget]>;
        expect(calls.at(-1)?.[1]).toEqual({ chatJid: GROUP, messageId: 'G9', fromMe: null, senderJid: null });
    });

    test('participant changes drop the cached admin list, even during a lookup', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        const { emit, socket } = createSync();
        const revokeByAdmin = () =>
            emit('messages.upsert', { type: 'notify', messages: [revoke({ remoteJid: GROUP, fromMe: false, participant: ADMIN }, 'G1')] });
        revokeByAdmin();
        await flush();
        emit('group-participants.update', { id: GROUP, author: ADMIN, participants: [], action: 'demote' });
        revokeByAdmin();
        await flush();
        expect(socket.groupMetadata).toHaveBeenCalledTimes(2);

        // a demotion while the metadata request is in flight: the answer is not trusted
        markMessageDeleted.mockClear();
        let release: () => void = () => undefined;
        socket.groupMetadata.mockImplementation((async (id: string) => {
            await new Promise<void>((resolve) => (release = resolve));
            return { id, participants: [{ id: ADMIN, admin: 'admin' }] };
        }) as never);
        emit('group-participants.update', { id: GROUP, author: ADMIN, participants: [], action: 'promote' });
        revokeByAdmin();
        await new Promise((resolve) => setTimeout(resolve, 5));
        emit('group-participants.update', { id: GROUP, author: ADMIN, participants: [], action: 'demote' });
        release();
        await flush();
        const forced = (markMessageDeleted.mock.calls as unknown as Array<[unknown, store.MessageTarget]>).filter(
            ([, t]) => t.senderJid === null,
        );
        expect(forced).toHaveLength(0);
    });

    test('incoming broadcast messages: revokes use the same chat as inserts', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [revoke({ remoteJid: '123@broadcast', fromMe: false, participant: CONTACT_LEGACY }, 'B1')],
        });
        await flush();
        expect(markMessageDeleted).toHaveBeenCalledWith(SCOPE, {
            chatJid: CONTACT_PN,
            messageId: 'B1',
            fromMe: false,
            senderJid: CONTACT_PN,
        });
    });

    test('receipts folded into an upsert (userReceipt) become the stored status, without extra writes', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'append',
            messages: [
                message({
                    key: { remoteJid: GROUP, id: 'MINE', fromMe: true },
                    status: 2,
                    message: { conversation: 'oi' },
                    userReceipt: [
                        { userJid: MEMBER, receiptTimestamp: 1 },
                        { userJid: MEMBER, readTimestamp: 2 },
                    ],
                } as Partial<WAMessage> & { key: WAMessage['key'] }),
            ],
        });
        await flush();
        const [, records] = upsertMessages.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(records[0]!.status).toBe('read');
        expect(updateMessageStatus).not.toHaveBeenCalled();
    });

    test('an own read receipt folded into a LIVE incoming message lowers the unread counter', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [
                message({
                    key: { remoteJid: GROUP, id: 'IN', fromMe: false, participant: MEMBER },
                    message: { conversation: 'oi' },
                    userReceipt: [{ userJid: '5511900000000:2@s.whatsapp.net', readTimestamp: 1 }],
                } as Partial<WAMessage> & { key: WAMessage['key'] }),
            ],
        });
        await flush();
        expect(decrementChatUnread).toHaveBeenCalledWith(SCOPE, GROUP, 1);
    });

    test('a revoke seen before its message leaves a tombstone; an edit of an unknown message is stored', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        updateMessageContent.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [
                revoke({ remoteJid: CONTACT_PN, fromMe: false }, 'GONE'),
                editOf({ remoteJid: CONTACT_PN, fromMe: false }, 'NEVER', 'editado', 1700000100500),
            ],
        });
        await flush();
        const inserted = (insertIfAbsent.mock.calls as unknown as Array<[unknown, store.MessageUpsert[]]>).flatMap(
            ([, rows]) => rows,
        );
        expect(inserted.find((r) => r.messageId === 'GONE')).toMatchObject({
            isDeleted: true,
            senderJid: CONTACT_PN,
            messageType: 'revoked',
        });
        expect(inserted.find((r) => r.messageId === 'NEVER')).toMatchObject({
            text: 'editado',
            editedAtMs: 1700000100500,
            senderJid: CONTACT_PN,
        });
    });

    test('a group edit or revoke without a known actor is ignored', async () => {
        const { emit } = createSync();
        emit('messaging-history.set', {
            syncType: 2,
            progress: 1,
            contacts: [],
            chats: [],
            messages: [
                editOf({ remoteJid: GROUP, fromMe: false }, 'G1', 'sem autor'),
                revoke({ remoteJid: GROUP, fromMe: false }, 'G1'),
            ],
        });
        await flush();
        await enqueueTenantTask(TENANT, 'flush', async () => undefined, 'history');
        expect(updateMessageContent).not.toHaveBeenCalled();
        expect(markMessageDeleted).not.toHaveBeenCalled();
    });

    test('an already deleted message never triggers a group admin lookup', async () => {
        markMessageDeleted.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => ({ senderJid: MEMBER, isDeleted: true })) as never);
        const { emit, socket } = createSync();
        emit('messages.upsert', { type: 'notify', messages: [revoke({ remoteJid: GROUP, fromMe: false, participant: ADMIN }, 'G1')] });
        await flush();
        expect(socket.groupMetadata).not.toHaveBeenCalled();
    });

    test('a LID mapped while resolving a mutation is reconciled BEFORE the write', async () => {
        const order: string[] = [];
        mergeLid.mockImplementation((async () => order.push('merge')) as never);
        markMessageDeleted.mockImplementation((async () => {
            order.push('revoke');
            return true;
        }) as never);
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [revoke({ remoteJid: '654@lid', remoteJidAlt: '5511944443333@s.whatsapp.net', fromMe: false }, 'L1')],
        });
        await flush();
        expect(order).toEqual(['merge', 'revoke']);
        expect(mergeLid).toHaveBeenCalledWith(SCOPE, '654@lid', '5511944443333@s.whatsapp.net');
    });

    test('a phone-number key with a LID alternate also reconciles the LID', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [message({ key: { remoteJid: '5511944442222@s.whatsapp.net', remoteJidAlt: '777@lid', id: 'P' }, message: { conversation: 'x' } })],
        });
        await flush();
        expect(mergeLid).toHaveBeenCalledWith(SCOPE, '777@lid', '5511944442222@s.whatsapp.net');
    });

    test('a group message without key.participant uses the top-level participant', async () => {
        const { emit } = createSync();
        emit('messages.upsert', {
            type: 'notify',
            messages: [message({ key: { remoteJid: GROUP, id: 'HP' }, participant: MEMBER, message: { conversation: 'x' } })],
        });
        await flush();
        const [, records] = upsertMessages.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(records[0]!.senderJid).toBe(MEMBER);
    });

    test('a read receipt from this account marks the incoming group message read', async () => {
        const { emit } = createSync();
        emit('message-receipt.update', [
            { key: { remoteJid: GROUP, id: 'IN1', fromMe: true }, receipt: { userJid: '5511900000000:2@s.whatsapp.net', readTimestamp: 1 } },
        ]);
        await flush();
        expect(updateMessageStatus).toHaveBeenCalledWith(
            SCOPE,
            { chatJid: GROUP, messageId: 'IN1', fromMe: false, senderJid: null },
            'read',
        );
        expect(decrementChatUnread).toHaveBeenCalledWith(SCOPE, GROUP, 1);
    });

    test('an own "sender" receipt seen before our message is stored leaves no pending incoming read', async () => {
        updateMessageStatus.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('message-receipt.update', [
            { key: { remoteJid: GROUP, id: 'OWN1', fromMe: true }, receipt: { userJid: '5511900000000:2@s.whatsapp.net', readTimestamp: 1 } },
        ]);
        await flush();
        emit('messages.upsert', {
            type: 'append',
            messages: [message({ key: { remoteJid: GROUP, id: 'OWN1', fromMe: true }, message: { conversation: 'mine' } })],
        });
        await flush();
        emit('messages.upsert', {
            type: 'notify',
            messages: [message({ key: { remoteJid: GROUP, id: 'OWN1', fromMe: false, participant: MEMBER }, message: { conversation: 'theirs' } })],
        });
        await flush();
        const [, incoming] = upsertMessages.mock.calls[1] as unknown as [unknown, store.MessageUpsert[]];
        expect(incoming[0]!.fromMe).toBe(false);
        expect(incoming[0]!.status).not.toBe('read');
        expect(decrementChatUnread).not.toHaveBeenCalled();
    });

    test('LIDs resolved to a phone JID in any path are reconciled once', async () => {
        const { emit } = createSync();
        const lidMessage = (id: string) =>
            message({ key: { remoteJid: '321@lid', remoteJidAlt: '5511955554444@s.whatsapp.net', id }, message: { conversation: id } });
        emit('messages.upsert', { type: 'notify', messages: [lidMessage('A')] });
        emit('messages.upsert', { type: 'notify', messages: [lidMessage('B')] });
        await flush();
        expect(mergeLid).toHaveBeenCalledTimes(1);
        expect(mergeLid).toHaveBeenCalledWith(SCOPE, '321@lid', '5511955554444@s.whatsapp.net');
    });

    test('after a reconnect a mapping learned again merges the LID rows stored meanwhile', async () => {
        const lidMessage = (id: string) =>
            message({ key: { remoteJid: '654@lid', remoteJidAlt: '5511944443333@s.whatsapp.net', id }, message: { conversation: id } });
        const first = createSync();
        first.emit('messages.upsert', { type: 'notify', messages: [lidMessage('A')] });
        await flush();
        const second = createSync(); // new socket of the same tenant: fresh resolver
        second.emit('messages.upsert', { type: 'notify', messages: [lidMessage('B')] });
        await flush();
        expect(mergeLid).toHaveBeenCalledTimes(2);
    });

    test('events of a logged-out session never reach the store', async () => {
        let current = true;
        const { emit, tracker } = createSync(fakeSocket(), fakeTracker(), () => current);
        current = false; // logout: Baileys may still flush buffered events while closing
        emit('messages.upsert', {
            type: 'notify',
            messages: [message({ key: { remoteJid: CONTACT_PN, id: 'LATE1' }, message: { conversation: 'x' } })],
        });
        emit('messaging-history.set', { syncType: 2, progress: 50, chats: [], contacts: [], messages: [] });
        emit('chats.update', [{ id: CONTACT_PN, unreadCount: 1 }]);
        await flush();
        await enqueueTenantTask(TENANT, 'flush', async () => undefined, 'history');
        expect(upsertMessages).not.toHaveBeenCalled();
        expect(applyChatUnreadUpdate).not.toHaveBeenCalled();
        expect(tracker.chunkQueued).not.toHaveBeenCalled();
    });

    test('clearTenantStore propagates a failed wipe and still resets the tracker', async () => {
        spyStore('deleteTenantData', async () => {
            throw new Error('db down');
        });
        const tracker = fakeTracker();
        await expect(clearTenantStore(TENANT, tracker)).rejects.toThrow('db down');
        expect(tracker.reset).toHaveBeenCalledWith(TENANT);
    });

    test('a status for a message not stored yet is applied when the message arrives', async () => {
        updateMessageStatus.mockImplementation((async () => false) as never);
        findRef.mockImplementation((async () => null) as never);
        const { emit } = createSync();
        emit('messages.update', [{ key: { remoteJid: CONTACT_PN, id: 'LATE', fromMe: true }, update: { status: 4 } }]);
        await flush();
        emit('messages.upsert', {
            type: 'append',
            messages: [message({ key: { remoteJid: CONTACT_PN, id: 'LATE', fromMe: true }, status: 2, message: { conversation: 'x' } })],
        });
        await flush();
        const [, records] = upsertMessages.mock.calls[0] as unknown as [unknown, store.MessageUpsert[]];
        expect(records[0]!.status).toBe('read');
    });
});
