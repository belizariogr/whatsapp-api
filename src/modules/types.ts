export type LoginStatus = 'logged_out' | 'logged_in' | 'qr_pending';

export type SocketConnectionStatus = 'disconnected' | 'connecting' | 'connected';

export type HistorySyncStatus = 'idle' | 'syncing' | 'completed';

/** Progress of the message history the phone sends after pairing. */
export interface HistorySyncInfo {
    /** idle = no sync for this pairing; syncing = chunks still arriving; completed = done. */
    status: HistorySyncStatus;
    /** Percentage reported by WhatsApp for the full history (approximate), or null. */
    progress: number | null;
    /** Totals stored so far for the connected number. */
    chats: number;
    messages: number;
    contacts: number;
    startedAt: string | null;
    completedAt: string | null;
    /** History chunks that could not be stored (> 0: the history may be incomplete). */
    failedChunks: number;
}

export interface ConnectionInfo {
    status: LoginStatus;
    connectionStatus: SocketConnectionStatus;
    phoneNumber: string | null;
    qrCode?: string;
    lastConnectedAt: string | null;
    historySync: HistorySyncInfo;
}

export class WhatsAppApiError extends Error {
    readonly code: string;
    readonly statusCode: number;

    constructor(code: string, message: string, statusCode: number) {
        super(message);
        this.name = 'WhatsAppApiError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

export class WhatsAppNotLoggedInError extends WhatsAppApiError {
    constructor(message = 'WhatsApp not logged in. Call POST /login first.') {
        super('NOT_LOGGED_IN', message, 401);
        this.name = 'WhatsAppNotLoggedInError';
    }
}

export class WhatsAppNotConnectedError extends WhatsAppApiError {
    constructor(message: string) {
        super('NOT_CONNECTED', message, 503);
        this.name = 'WhatsAppNotConnectedError';
    }
}

export class WhatsAppQrPendingError extends WhatsAppApiError {
    constructor(
        message = 'Wait for the WhatsApp connection to complete before sending messages.',
    ) {
        super('QR_PENDING', message, 409);
        this.name = 'WhatsAppQrPendingError';
    }
}

export class TenantAlreadyLoggedInError extends WhatsAppApiError {
    constructor() {
        super('ALREADY_LOGGED_IN', 'Tenant is already logged in to WhatsApp.', 409);
        this.name = 'TenantAlreadyLoggedInError';
    }
}

export class ChatNotFoundError extends WhatsAppApiError {
    constructor(chat: string) {
        super('CHAT_NOT_FOUND', `Chat not found: ${chat}`, 404);
        this.name = 'ChatNotFoundError';
    }
}

export class MessageNotFoundError extends WhatsAppApiError {
    constructor(messageId: string) {
        super('MESSAGE_NOT_FOUND', `Message not found: ${messageId}`, 404);
        this.name = 'MessageNotFoundError';
    }
}

export class MessageHasNoMediaError extends WhatsAppApiError {
    constructor(messageId: string) {
        super('NO_MEDIA', `Message has no downloadable media: ${messageId}`, 422);
        this.name = 'MessageHasNoMediaError';
    }
}

export class HistoryAnchorMissingError extends WhatsAppApiError {
    constructor(chat: string) {
        super(
            'NO_HISTORY_ANCHOR',
            `No stored message in chat ${chat} to anchor a history request.`,
            409,
        );
        this.name = 'HistoryAnchorMissingError';
    }
}

export class MediaTooLargeError extends WhatsAppApiError {
    constructor(maxBytes: number) {
        super('MEDIA_TOO_LARGE', `Media exceeds the ${maxBytes} bytes limit for this response.`, 413);
        this.name = 'MediaTooLargeError';
    }
}

export class MediaUnavailableError extends WhatsAppApiError {
    constructor(message = 'Media is no longer available on WhatsApp servers.') {
        super('MEDIA_UNAVAILABLE', message, 410);
        this.name = 'MediaUnavailableError';
    }
}

export class MediaDownloadError extends WhatsAppApiError {
    constructor(message = 'Failed to download media from WhatsApp.') {
        super('MEDIA_DOWNLOAD_FAILED', message, 502);
        this.name = 'MediaDownloadError';
    }
}

export function isWhatsAppApiError(error: unknown): error is WhatsAppApiError {
    return error instanceof WhatsAppApiError;
}

export interface SendTextPayload {
    to: string;
    text: string;
    /** Stored message of the same chat that this text replies to. */
    quotedMessageId?: string;
}

export interface SendLinkPayload {
    to: string;
    text: string;
}

export interface SendMediaPayload {
    to: string;
    type: 'image' | 'audio' | 'document';
    base64: string;
    mimetype: string;
    /** Required for documents. */
    fileName?: string;
    /** Images and documents only: WhatsApp has no audio caption. */
    caption?: string;
    /** Audio recorded in the app, shown as a voice message (Ogg/Opus). */
    voice?: boolean;
    /** Audio length; without it, it is read from the file. */
    seconds?: number;
    /** Stored message of the same chat that this file replies to. */
    quotedMessageId?: string;
}

export interface SendImagePayload {
    to: string;
    imageUrl?: string;
    imageBase64?: string;
    caption?: string;
}

export interface SendPdfPayload {
    to: string;
    pdfUrl?: string;
    pdfBase64?: string;
    fileName?: string;
    caption?: string;
}

export interface SendLinkButtonPayload {
    to: string;
    text: string;
    footer?: string;
    buttonText: string;
    url: string;
}

export interface SendBulkPayload {
    recipients: string[];
    message: {
        type: 'text' | 'link' | 'image' | 'link_button' | 'pdf';
        text?: string;
        imageUrl?: string;
        imageBase64?: string;
        pdfUrl?: string;
        pdfBase64?: string;
        fileName?: string;
        caption?: string;
        footer?: string;
        buttonText?: string;
        url?: string;
    };
}

export interface SendResult {
    to: string;
    jid: string;
    messageId: string | undefined;
    success: boolean;
    error?: string;
}

export interface SendBulkResponse {
    results: SendResult[];
}

export interface ReceivedMessageInfo {
    remoteJid: string;
    messageId: string;
    messageType: string;
    content: string | null;
    receivedAt: string;
}

export type MessageMediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker';

export interface StoredMessageMedia {
    type: MessageMediaType;
    mimetype: string | null;
    fileName: string | null;
    /** Size declared by the sender, in bytes. */
    fileLength: number | null;
}

/** Message as exposed by the read API (agent-friendly). */
export interface StoredMessage {
    /** Monotonic row sequence — use with GET /messages?since= to poll new messages. */
    seq: number;
    id: string;
    chatJid: string;
    fromMe: boolean;
    sender: string | null;
    senderPhone: string | null;
    senderName: string | null;
    type: string;
    text: string | null;
    media: StoredMessageMedia | null;
    quotedMessageId: string | null;
    status: string | null;
    timestamp: number;
    date: string | null;
    isDeleted: boolean;
    editedAt: string | null;
    /** True when the message was delivered by a history sync (not received live). */
    fromHistory: boolean;
    /** Position cursor for GET /chats/:chat/messages?before= / ?after= */
    cursor: string;
}

export interface ChatLastMessage {
    id: string;
    fromMe: boolean;
    type: string;
    text: string | null;
    isDeleted: boolean;
    timestamp: number;
    date: string | null;
}

export interface ChatSummary {
    jid: string;
    phoneNumber: string | null;
    name: string | null;
    isGroup: boolean;
    unreadCount: number;
    archived: boolean;
    lastMessageAt: string | null;
    lastMessage: ChatLastMessage | null;
}

export interface ListChatsFilters {
    limit: number;
    offset: number;
    unreadOnly: boolean;
    type: 'group' | 'individual' | null;
    search: string | null;
}

export interface ChatMessagesQuery {
    limit: number;
    before?: { timestamp: number; id: number };
    after?: { timestamp: number; id: number };
}

export interface ChatMessagesPage {
    chat: ChatSummary;
    messages: StoredMessage[];
    pagination: {
        /** True when more messages exist in the requested direction. */
        hasMore: boolean;
        /** Cursor of the oldest returned message (use as ?before= for older messages). */
        before: string | null;
        /** Cursor of the newest returned message (use as ?after= for newer messages). */
        after: string | null;
    };
}

export interface ChangesQuery {
    /** Position to continue from (time of the change + row id); absent = from the beginning. */
    since?: { timestamp: number; id: number };
    /** Only these chats (canonical JIDs); null = every chat. */
    chatJids: string[] | null;
    /** Range of the messages' own date (unix seconds, inclusive). */
    from: number | null;
    until: number | null;
    limit: number;
}

export interface ChatChanges extends ChatSummary {
    /** Only the messages that changed, in chronological order and in their current state. */
    messages: StoredMessage[];
}

export interface ChangesPage {
    chats: ChatChanges[];
    /** Pass as ?since= on the next call. */
    nextSince: string;
    hasMore: boolean;
}

export interface MessagesFeedQuery {
    since: number;
    limit: number;
    fromMe: boolean | null;
    chatJid: string | null;
    /** Include messages delivered by history sync (default false: only live messages). */
    includeHistory: boolean;
}

export interface MessagesFeedPage {
    messages: StoredMessage[];
    /** Pass as ?since= on the next call to receive only newer messages. */
    nextSince: number;
    hasMore: boolean;
}
