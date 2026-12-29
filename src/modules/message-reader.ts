import { Readable } from 'node:stream';
import {
    BufferJSON,
    DEFAULT_ORIGIN,
    extractMessageContent,
    getContentType,
    getMediaKeys,
    isJidGroup,
    proto,
    toNumber,
    type MediaType,
    type WAMessage,
    type WAMessageKey,
} from '@whiskeysockets/baileys';
import {
    ByteLimitExceededError,
    createByteLimitStream,
    createMediaDecryptStream,
    MediaIntegrityError,
    resolveTrustedMediaUrl,
    sanitizeMimetype,
} from '../utils/media.ts';
import { encodeMessageCursor } from '../utils/pagination.ts';
import { canonicalJid, isGroupJid, toAccountId } from '../utils/phone.ts';
import { hasAuthenticatedCreds, useDatabaseAuthState } from './auth-state.ts';
import { whatsappManager } from './connection-manager.ts';
import * as store from './message-store.ts';
import { announceConversationChange } from './realtime.ts';
import { runInTenantQueue } from './tenant-queue.ts';
import { historySyncTracker } from './history-sync.ts';
import {
    ChatNotFoundError,
    HistoryAnchorMissingError,
    MediaDownloadError,
    MediaTooLargeError,
    MediaUnavailableError,
    MessageHasNoMediaError,
    MessageNotFoundError,
    WhatsAppNotConnectedError,
    WhatsAppNotLoggedInError,
    isWhatsAppApiError,
    type ChangesPage,
    type ChangesQuery,
    type ChatChanges,
    type ChatMessagesPage,
    type ChatMessagesQuery,
    type ChatSummary,
    type ListChatsFilters,
    type MessagesFeedPage,
    type MessagesFeedQuery,
    type StoredMessage,
} from './types.ts';

/** Max read receipts sent in a single mark-as-read call. */
export const MAX_READ_RECEIPTS = 100;
/** WhatsApp caps on-demand history requests at 50 messages per call. */
export const MAX_HISTORY_REQUEST = 50;
/** Largest media streamed as a file response. */
export const MAX_MEDIA_FILE_BYTES = 100 * 1024 * 1024;
/** Largest media returned inline as base64 JSON. */
export const MAX_MEDIA_JSON_BYTES = 16 * 1024 * 1024;

const REUPLOAD_STATUS = new Set([404, 410]);
/** How long the sender's phone gets to re-upload expired media. */
const REUPLOAD_TIMEOUT_MS = 30_000;
/**
 * Baileys keeps a re-upload listener until the phone answers or the socket closes, so each
 * message gets at most one pending request, and a failed one is not retried for a while.
 */
const REUPLOAD_RETRY_AFTER_MS = 10 * 60_000;
type ReuploadState = { pending: Promise<WAMessage> | null; failedAt: number };
/** Per socket (so per tenant connection); entries go away with the socket. */
const reuploadsBySocket = new WeakMap<MediaSocket, Map<string, ReuploadState>>();

function requestReupload(socket: MediaSocket, message: WAMessage, key: string): Promise<WAMessage> {
    let reuploads = reuploadsBySocket.get(socket);
    if (!reuploads) {
        reuploads = new Map();
        reuploadsBySocket.set(socket, reuploads);
    }
    const entry = reuploads.get(key);
    if (entry?.pending) return entry.pending;
    if (entry && Date.now() - entry.failedAt < REUPLOAD_RETRY_AFTER_MS) {
        return Promise.reject(new MediaUnavailableError());
    }
    const pending = socket.updateMediaMessage(message);
    reuploads.set(key, { pending, failedAt: 0 });
    const states = reuploads;
    pending.then(
        () => states.delete(key),
        () => states.set(key, { pending: null, failedAt: Date.now() }),
    );
    return pending;
}

export interface MediaInfo {
    mimetype: string;
    fileName: string | null;
}

export interface MediaStream extends MediaInfo {
    stream: ReadableStream<Uint8Array>;
}

export interface MediaBuffer extends MediaInfo {
    buffer: Buffer;
}

export interface MarkReadResult {
    chatJid: string;
    markedCount: number;
    /** Unread messages left after this call (call again to continue). */
    remainingUnread: number;
}

export interface HistoryRequestResult {
    chatJid: string;
    requestId: string;
    requestedCount: number;
    /** ID of the oldest stored message used as anchor. */
    anchorMessageId: string;
}

type MediaSocket = {
    updateMediaMessage: (message: WAMessage) => Promise<WAMessage>;
};

/**
 * Rebuilds a stored WAMessage. Protobuf instances serialize bytes as base64 and longs as strings,
 * so the message is rebuilt with `fromObject` (restoring e.g. `mediaKey` as bytes); the key is
 * kept as stored because it carries Baileys-only fields (remoteJidAlt, participantAlt).
 */
export function parseRawMessage(raw: string): WAMessage {
    const parsed = JSON.parse(raw, BufferJSON.reviver) as WAMessage;
    const rebuilt = proto.WebMessageInfo.fromObject(parsed as unknown as Record<string, unknown>) as unknown as WAMessage;
    return { ...rebuilt, key: parsed.key } as WAMessage;
}

/**
 * Store scope of the tenant's paired number, taken from the stored credentials. Reading also
 * makes sure the socket is (re)connected — e.g. after a server restart — so new messages keep
 * flowing into the store even when the agent only reads.
 */
export async function requireScope(tenantId: number): Promise<store.StoreScope> {
    const { state } = await useDatabaseAuthState(tenantId);
    const account = hasAuthenticatedCreds(state.creds) ? toAccountId(state.creds.me?.id) : null;
    if (!account) throw new WhatsAppNotLoggedInError();
    whatsappManager.reconnectInBackground(tenantId);
    return { tenantId, account };
}

/**
 * A `?chat=` filter as stored: a LID (or phone JID) the client kept from an earlier response
 * resolves to the chat it was merged into, like the conversation endpoints do.
 */
async function resolveChatFilter(scope: store.StoreScope, chatJid: string | null): Promise<string | null> {
    if (!chatJid) return null;
    return (await store.findChat(scope, chatJid))?.jid ?? chatJid;
}

async function requireChat(scope: store.StoreScope, chatJid: string): Promise<ChatSummary> {
    const chat = await store.findChat(scope, chatJid);
    if (!chat) throw new ChatNotFoundError(chatJid);
    return chat;
}

export async function listChats(tenantId: number, filters: ListChatsFilters): Promise<ChatSummary[]> {
    return store.listChats(await requireScope(tenantId), filters);
}

export async function getChatMessages(
    tenantId: number,
    chatJid: string,
    query: ChatMessagesQuery,
): Promise<ChatMessagesPage> {
    const scope = await requireScope(tenantId);
    const chat = await requireChat(scope, chatJid);
    const { messages, hasMore } = await store.listChatMessages(scope, chat.jid, query);
    const oldest = messages[0];
    const newest = messages[messages.length - 1];
    return {
        chat,
        messages,
        pagination: {
            hasMore,
            before: oldest ? oldest.cursor : query.before ? encodeMessageCursor(query.before) : null,
            after: newest ? newest.cursor : query.after ? encodeMessageCursor(query.after) : null,
        },
    };
}

/** Chats with messages stored, edited or deleted since a position, holding only those messages. */
export async function getChanges(tenantId: number, query: ChangesQuery): Promise<ChangesPage> {
    const scope = await requireScope(tenantId);
    const { messages, hasMore, next } = await store.listChangedMessages(scope, query);
    const byChat = Map.groupBy(messages, (message) => message.chatJid);
    const summaries = new Map((await store.findChats(scope, [...byChat.keys()])).map((chat) => [chat.jid, chat]));
    const chats = [...byChat].map(([jid, changed]): ChatChanges => ({
        ...(summaries.get(jid) ?? store.mapChatRow({ jid, is_group: isGroupJid(jid) ? 1 : 0 })),
        messages: changed.sort((a, b) => a.timestamp - b.timestamp),
    }));
    return { chats, nextSince: encodeMessageCursor(next), hasMore };
}

export async function getMessagesFeed(
    tenantId: number,
    query: MessagesFeedQuery,
): Promise<MessagesFeedPage> {
    const scope = await requireScope(tenantId);
    const chatJid = await resolveChatFilter(scope, query.chatJid);
    const { messages, hasMore } = await store.listMessagesSince(scope, { ...query, chatJid });
    const last = messages[messages.length - 1];
    return {
        messages,
        nextSince: last ? last.seq : query.since,
        hasMore,
    };
}

export async function getMessage(
    tenantId: number,
    messageId: string,
    chatJid: string | null = null,
): Promise<StoredMessage> {
    const scope = await requireScope(tenantId);
    const stored = await store.getStoredMessage(scope, messageId, await resolveChatFilter(scope, chatJid));
    if (!stored) throw new MessageNotFoundError(messageId);
    return stored.message;
}

/**
 * Original message to quote in a reply. Only from the chat it is sent to; the key takes that chat's
 * JID, since the stored one may be the LID alias of the same contact. The store is searched by the
 * canonical JID: Brazilian mobiles are sent without the 9th digit but stored with it.
 */
export async function getQuotableMessage(tenantId: number, chatJid: string, messageId: string): Promise<WAMessage> {
    const scope = await requireScope(tenantId);
    const stored = await store.getStoredMessage(scope, messageId, await resolveChatFilter(scope, canonicalJid(chatJid)));
    const original = stored?.raw && !stored.message.isDeleted ? parseRawMessage(stored.raw) : null;
    if (!original?.message) throw new MessageNotFoundError(messageId);
    const isGroup = chatJid.endsWith('@g.us');
    return isGroup ? original : { ...original, participant: undefined, key: { ...original.key, remoteJid: chatJid, participant: undefined } };
}

function mediaContent(message: WAMessage) {
    const content = extractMessageContent(message.message);
    const type = getContentType(content);
    const media = type && content ? (content[type] as Record<string, unknown> | null) : null;
    if (!type || !media || typeof media !== 'object' || !media.mediaKey) return null;
    return {
        mediaType: type.replace('Message', '') as MediaType,
        mediaKey: media.mediaKey as Uint8Array,
        url: (media.url as string | null | undefined) ?? null,
        directPath: (media.directPath as string | null | undefined) ?? null,
    };
}

/**
 * Socket for a media reupload. A media read is a read: it uses the connected socket, or asks for a
 * passive reconnect (never bypassing the backoff nor a session taken over elsewhere) and reports
 * the media as temporarily unavailable.
 */
async function reuploadSocket(tenantId: number): Promise<MediaSocket> {
    const socket = whatsappManager.getConnectedSocket(tenantId);
    if (socket) return socket;
    whatsappManager.reconnectInBackground(tenantId);
    // temporary (retryable), unlike media gone for good (410)
    throw new WhatsAppNotConnectedError('WhatsApp is not connected: try the media again once the connection is back.');
}

/**
 * Baileys' reupload only accepts document/image/video/audio/sticker content: a video note
 * (`ptvMessage`, same keys as a video) is sent as a `videoMessage` with the same media fields.
 */
function reuploadable(message: WAMessage): WAMessage {
    const content = extractMessageContent(message.message);
    if (!content?.ptvMessage) return message;
    return { ...message, message: { videoMessage: content.ptvMessage } };
}

function httpStatus(error: unknown): number | null {
    const err = error as { status?: unknown; output?: { statusCode?: unknown } } | null;
    if (typeof err?.status === 'number') return err.status;
    if (typeof err?.output?.statusCode === 'number') return err.output.statusCode;
    return null;
}

/** Settles with `promise`, or rejects on timeout / client abort (the request is abandoned). */
function withDeadline<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => finish(() => reject(new Error('timeout'))), timeoutMs);
        const onAbort = () => finish(() => reject(new Error('aborted')));
        let settled = false;
        const finish = (settle: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            settle();
        };
        // handlers first, so a late rejection of `promise` is never unhandled
        promise.then(
            (value) => finish(() => resolve(value)),
            (error) => finish(() => reject(error)),
        );
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

class HttpStatusError extends Error {
    constructor(readonly status: number) {
        super(`Media server answered ${status}`);
    }
}

/**
 * Opens the decrypted media stream. Only trusted WhatsApp hosts are contacted and redirects
 * are refused (Baileys' own downloader follows them), so a sender can never steer the request.
 */
async function openMediaStream(
    message: WAMessage,
    messageId: string,
    clientSignal?: AbortSignal,
): Promise<Readable> {
    const media = mediaContent(message);
    if (!media) throw new MessageHasNoMediaError(messageId);
    const url = resolveTrustedMediaUrl(media);
    if (!url) throw new MediaUnavailableError('Media URL is missing or not a WhatsApp host.');

    const { cipherKey, iv, macKey } = await getMediaKeys(media.mediaKey, media.mediaType);
    const abort = new AbortController();
    // stop as soon as the API client goes away, even while waiting for headers
    const signal = clientSignal ? AbortSignal.any([abort.signal, clientSignal]) : abort.signal;
    const response = await fetch(url, {
        redirect: 'error',
        headers: { Origin: DEFAULT_ORIGIN },
        signal,
    });
    if (!response.ok || !response.body) {
        abort.abort();
        throw new HttpStatusError(response.status);
    }
    const encrypted = Readable.fromWeb(response.body as never);
    const decrypted = encrypted.pipe(createMediaDecryptStream(cipherKey, iv, macKey));
    encrypted.on('error', (error) => decrypted.destroy(error));
    decrypted.on('close', () => {
        if (!encrypted.destroyed) encrypted.destroy();
        abort.abort();
    });
    return decrypted;
}

/**
 * Downloads with one reupload attempt (asks the sender's phone to re-upload expired media).
 * The stored URL needs no WhatsApp connection: a socket is only acquired for the reupload, so a
 * media read never forces a reconnect (backoff, a session taken over elsewhere) on its own.
 */
async function downloadWithReupload(
    getSocket: () => Promise<MediaSocket>,
    message: WAMessage,
    messageId: string,
    clientSignal?: AbortSignal,
    onRefreshed?: (message: WAMessage) => Promise<void>,
): Promise<Readable> {
    try {
        return await openMediaStream(message, messageId, clientSignal);
    } catch (error) {
        if (!REUPLOAD_STATUS.has(httpStatus(error) ?? 0)) throw error;
    }
    const socket = await getSocket();
    let refreshed: WAMessage;
    try {
        if (clientSignal?.aborted) throw new MediaUnavailableError();
        const key = `${message.key.remoteJid}|${message.key.id}|${message.key.fromMe ? 1 : 0}`;
        refreshed = await withDeadline(
            requestReupload(socket, reuploadable(message), key),
            REUPLOAD_TIMEOUT_MS,
            clientSignal,
        );
    } catch {
        throw new MediaUnavailableError();
    }
    // keep the new location, so the next download does not ask the phone again
    if (copyMediaLocation(refreshed, message)) {
        await onRefreshed?.(message).catch((error) => console.error('[media] refreshed URL not stored:', error));
    }
    return openMediaStream(refreshed, messageId, clientSignal);
}

/** Copies the reuploaded media's URL / directPath into the stored message (same media keys). */
function copyMediaLocation(from: WAMessage, to: WAMessage): boolean {
    const media = (message: WAMessage) => {
        const content = extractMessageContent(message.message);
        const type = getContentType(content);
        return type && content ? (content[type] as { url?: string | null; directPath?: string | null } | null) : null;
    };
    const fresh = media(from);
    const stored = media(to);
    if (!fresh || !stored || fresh === stored) return Boolean(fresh && stored);
    stored.url = fresh.url ?? null;
    stored.directPath = fresh.directPath ?? null;
    return true;
}

/** Persists a refreshed media message (best effort). */
function storeRefreshed(scope: store.StoreScope, stored: StoredMessage): (message: WAMessage) => Promise<void> {
    return (message) =>
        store.updateMessageRaw(
            scope,
            { chatJid: stored.chatJid, messageId: stored.id, fromMe: stored.fromMe },
            JSON.stringify(message, BufferJSON.replacer),
        );
}

async function prepareMediaDownload(tenantId: number, messageId: string, chatJid: string | null) {
    const scope = await requireScope(tenantId);
    const stored = await store.getStoredMessage(scope, messageId, await resolveChatFilter(scope, chatJid));
    if (!stored) throw new MessageNotFoundError(messageId);
    const media = stored.message.media;
    // a deleted message keeps only its key: its media is gone too
    if (!media || !stored.raw || stored.message.isDeleted) throw new MessageHasNoMediaError(messageId);
    return { stored, media, onRefreshed: storeRefreshed(scope, stored.message) };
}

function toApiError(error: unknown): Error {
    if (error instanceof ByteLimitExceededError) return new MediaTooLargeError(error.maxBytes);
    const status = httpStatus(error);
    if (status && REUPLOAD_STATUS.has(status)) return new MediaUnavailableError();
    if (isWhatsAppApiError(error)) return error;
    if (error instanceof MediaIntegrityError) return new MediaDownloadError('Media failed the integrity check (MAC).');
    return new MediaDownloadError();
}

/** Media as a bounded stream (file responses). */
export async function streamMessageMedia(
    tenantId: number,
    messageId: string,
    chatJid: string | null = null,
    clientSignal?: AbortSignal,
): Promise<MediaStream> {
    const { stored, media, onRefreshed } = await prepareMediaDownload(tenantId, messageId, chatJid);
    if (media.fileLength && media.fileLength > MAX_MEDIA_FILE_BYTES) {
        throw new MediaTooLargeError(MAX_MEDIA_FILE_BYTES);
    }
    const getSocket = () => reuploadSocket(tenantId);
    let source: Readable;
    try {
        source = await downloadWithReupload(getSocket, parseRawMessage(stored.raw!), messageId, clientSignal, onRefreshed);
    } catch (error) {
        throw toApiError(error);
    }
    const limited = source.pipe(createByteLimitStream(MAX_MEDIA_FILE_BYTES));
    source.on('error', (error) => limited.destroy(error));
    // client went away or the limit was hit: stop downloading from WhatsApp
    limited.on('close', () => {
        if (!source.destroyed) source.destroy();
    });
    return {
        stream: Readable.toWeb(limited) as ReadableStream<Uint8Array>,
        mimetype: sanitizeMimetype(media.mimetype),
        fileName: media.fileName,
    };
}

/** Media fully buffered (base64 JSON responses), with a smaller size cap. */
export async function downloadMessageMedia(
    tenantId: number,
    messageId: string,
    chatJid: string | null = null,
    clientSignal?: AbortSignal,
): Promise<MediaBuffer> {
    const { stored, media, onRefreshed } = await prepareMediaDownload(tenantId, messageId, chatJid);
    if (media.fileLength && media.fileLength > MAX_MEDIA_JSON_BYTES) {
        throw new MediaTooLargeError(MAX_MEDIA_JSON_BYTES);
    }
    const getSocket = () => reuploadSocket(tenantId);
    try {
        const source = await downloadWithReupload(
            getSocket,
            parseRawMessage(stored.raw!),
            messageId,
            clientSignal,
            onRefreshed,
        );
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of source) {
            total += (chunk as Buffer).length;
            if (total > MAX_MEDIA_JSON_BYTES) {
                source.destroy();
                throw new ByteLimitExceededError(MAX_MEDIA_JSON_BYTES);
            }
            chunks.push(chunk as Buffer);
        }
        return {
            buffer: Buffer.concat(chunks),
            mimetype: sanitizeMimetype(media.mimetype),
            fileName: media.fileName,
        };
    } catch (error) {
        throw toApiError(error);
    }
}

/**
 * Key of an unread message for its read receipt. A group key needs the author as participant
 * (Baileys groups receipts by it); history keys can lack it, so the stored top-level
 * participant or the row's author fills it.
 */
function receiptKey(message: store.UnreadIncomingMessage): WAMessageKey {
    const parsed = parseRawMessage(message.raw);
    const key = { ...parsed.key };
    if (key.remoteJid && isJidGroup(key.remoteJid) && !key.fromMe && !key.participant) {
        key.participant = parsed.participant ?? message.senderJid ?? undefined;
    }
    return key;
}

/**
 * Sends read receipts (blue ticks) for the chat's unread messages — the newest `unreadCount`
 * incoming messages that count as unread — up to 100 per call. The store is then updated in the
 * tenant's write queue (never interleaving with synced messages):
 * - the acknowledged rows are marked read;
 * - when the whole window was acknowledged, older rows are marked read too and the counter is
 *   set to the unread messages that arrived during the call;
 * - when the counter covers messages that are not stored and no history can still bring them,
 *   the chat is read as well;
 * - otherwise the counter drops by the marked count (those rows stay in the next call's window)
 *   and the caller can call again for the rest.
 */
export async function markChatRead(tenantId: number, chatJid: string): Promise<MarkReadResult> {
    const scope = await requireScope(tenantId);
    // counter, window and row-id cutoff are captured together, between synced events
    const { chat, window } = await runInTenantQueue(tenantId, async () => {
        const current = await requireChat(scope, chatJid);
        return {
            chat: current,
            window: await store.getUnreadWindow(scope, current.jid, MAX_READ_RECEIPTS),
        };
    });
    const { candidates } = window;

    if (candidates.length > 0) {
        const keys: WAMessageKey[] = candidates.map(receiptKey);
        const socket = await whatsappManager.ensureConnected(tenantId);
        await socket.readMessages(keys);
    }

    // unread messages that are not stored yet may still come with the pairing history
    const allAcknowledged = window.unreadInWindow <= candidates.length;
    const syncing = await historySyncTracker.isSyncing(tenantId, scope.account);
    const mayStillArrive = window.exhausted && allAcknowledged && syncing;
    // the chat's history snapshot may still come: it counts older unread messages, so the rows
    // read now must stay in the window (acknowledged) for the snapshot's count to reach past them
    const baselinePending = !window.initialized && syncing;

    const result = await runInTenantQueue(tenantId, async () => {
        // the chat may have been merged into another (LID → phone JID) while the receipts were
        // sent: its window is stale, so only the acknowledged rows leave the merged counter
        const currentJid = (await store.findChat(scope, chat.jid))?.jid ?? chat.jid;
        // by row, or by message identity in the current chat (a merge may have kept the other
        // copy of an acknowledged message and deleted this one)
        const marked = await store.markRowsRead(scope, candidates, currentJid);
        if (currentJid !== chat.jid) {
            await store.acknowledgeChatUnread(scope, currentJid, marked);
            const merged = await store.findChat(scope, currentJid);
            return { chatJid: currentJid, markedCount: marked, remainingUnread: merged?.unreadCount ?? 0 };
        }
        // the counters changed between the two phases (the history snapshot landed, a LID chat was
        // folded in, new messages were counted): the window is stale, so only the acknowledged
        // rows leave the counter
        const state = await store.getUnreadState(scope, chat.jid);
        const baselineArrived = !window.initialized && state.initialized;
        const windowChanged = state.windowSize !== window.windowSize;
        if (baselineArrived || baselinePending || windowChanged) {
            await store.acknowledgeChatUnread(scope, chat.jid, marked);
        } else if (window.complete && allAcknowledged) {
            // every unread message is stored and acknowledged: older rows are read too
            if (window.oldest) {
                await store.markReadBeforeWindow(scope, chat.jid, window.oldest, window.snapshotMaxId);
            }
            await store.setUnreadToArrivalsAfter(scope, chat.jid, window.snapshotMaxId);
        } else if (window.exhausted && allAcknowledged && !mayStillArrive) {
            // the counter covers messages that were never stored (e.g. call notices) and none
            // can still arrive: every stored one is read, so is the chat
            await store.setUnreadToArrivalsAfter(scope, chat.jid, window.snapshotMaxId);
        } else {
            // some unread messages are missing or beyond this call: keep looking past the
            // acknowledged ones on the next call
            await store.acknowledgeChatUnread(scope, chat.jid, marked);
        }
        const refreshed = await store.findChat(scope, chat.jid);
        return {
            chatJid: chat.jid,
            markedCount: marked,
            remainingUnread: refreshed?.unreadCount ?? 0,
        };
    });
    // a chat marked as unread on the phone has a counter and no message to mark
    if (result.markedCount > 0 || result.remainingUnread < chat.unreadCount) announceConversationChange(tenantId);
    return result;
}

/**
 * Asks the linked phone for messages older than the oldest stored one. The phone answers
 * asynchronously (history sync), and the messages land in the store — re-list the chat after.
 */
export async function requestChatHistory(
    tenantId: number,
    chatJid: string,
    count: number,
): Promise<HistoryRequestResult> {
    const scope = await requireScope(tenantId);
    const chat = await requireChat(scope, chatJid);
    const anchor = await store.getOldestChatMessageRaw(scope, chat.jid);
    if (!anchor) throw new HistoryAnchorMissingError(chatJid);

    const oldest = parseRawMessage(anchor.raw);
    const requestedCount = Math.min(Math.max(count, 1), MAX_HISTORY_REQUEST);
    const socket = await whatsappManager.ensureConnected(tenantId);
    const requestId = await socket.fetchMessageHistory(requestedCount, oldest.key, anchor.timestamp * 1000);

    return {
        chatJid: chat.jid,
        requestId,
        requestedCount,
        anchorMessageId: oldest.key.id ?? '',
    };
}
