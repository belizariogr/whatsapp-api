import {
    getContentType,
    normalizeMessageContent,
    proto,
    toNumber,
    type WAMessage,
} from '@whiskeysockets/baileys';
import type { MessageMediaType } from '../modules/types.ts';

export type ParsedReceivedMessage = {
    messageType: string;
    content: string | null;
};

export function parseReceivedMessage(msg: WAMessage): ParsedReceivedMessage | null {
    const normalized = normalizeMessageContent(msg.message ?? undefined);
    if (!normalized) {
        return null;
    }

    const messageType = Object.keys(normalized)[0] ?? 'unknown';
    const content =
        normalized.conversation ??
        normalized.extendedTextMessage?.text ??
        normalized.imageMessage?.caption ??
        null;

    return { messageType, content };
}

/** Normalized, storage-friendly view of a WhatsApp message content. */
export interface MessageDetails {
    messageType: string;
    text: string | null;
    mediaType: MessageMediaType | null;
    mimetype: string | null;
    fileName: string | null;
    /** Declared media size in bytes (sender-provided), or null. */
    fileLength: number | null;
    quotedMessageId: string | null;
}

/** Content types that carry no conversational value (protocol/internal). */
const IGNORED_CONTENT_TYPES = new Set<string>([
    'protocolMessage',
    'senderKeyDistributionMessage',
    'pollUpdateMessage',
    'keepInChatMessage',
    'encReactionMessage',
    'encEventResponseMessage',
    'messageContextInfo',
    // scheduled message, still encrypted: Baileys delivers the real one (same id) at its time
    'conditionalRevealMessage',
]);

function nonEmpty(value: string | null | undefined): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function declaredLength(value: number | Long | null | undefined): number | null {
    const length = toNumber(value);
    return Number.isFinite(length) && length > 0 ? length : null;
}

function joinParts(parts: Array<string | null | undefined>, separator = '\n'): string | null {
    const filtered = parts.map(nonEmpty).filter((p): p is string => p !== null);
    return filtered.length > 0 ? filtered.join(separator) : null;
}

function findQuotedMessageId(content: proto.IMessage, type: keyof proto.IMessage): string | null {
    const inner = content[type] as { contextInfo?: proto.IContextInfo | null } | null | undefined;
    if (inner && typeof inner === 'object' && 'contextInfo' in inner) {
        return nonEmpty(inner.contextInfo?.stanzaId);
    }
    return null;
}

/**
 * Extracts type, readable text, media metadata and reply reference from a message.
 * Returns null for empty/protocol-only messages that should not be stored as conversation.
 */
export function extractMessageDetails(
    message: proto.IMessage | null | undefined,
): MessageDetails | null {
    const content = normalizeMessageContent(message ?? undefined);
    const type = getContentType(content);
    if (!content || !type || IGNORED_CONTENT_TYPES.has(type)) {
        return null;
    }

    const details: MessageDetails = {
        messageType: type,
        text: null,
        mediaType: null,
        mimetype: null,
        fileName: null,
        fileLength: null,
        quotedMessageId: findQuotedMessageId(content, type),
    };

    switch (type) {
        case 'conversation':
            details.text = nonEmpty(content.conversation);
            break;
        case 'extendedTextMessage':
            details.text = nonEmpty(content.extendedTextMessage?.text);
            break;
        case 'imageMessage':
            details.mediaType = 'image';
            details.text = nonEmpty(content.imageMessage?.caption);
            details.mimetype = nonEmpty(content.imageMessage?.mimetype);
            details.fileLength = declaredLength(content.imageMessage?.fileLength);
            break;
        case 'videoMessage':
        case 'ptvMessage': {
            const video = content.videoMessage ?? content.ptvMessage;
            details.mediaType = 'video';
            details.text = nonEmpty(video?.caption);
            details.mimetype = nonEmpty(video?.mimetype);
            details.fileLength = declaredLength(video?.fileLength);
            break;
        }
        case 'audioMessage':
            details.mediaType = 'audio';
            details.mimetype = nonEmpty(content.audioMessage?.mimetype);
            details.fileLength = declaredLength(content.audioMessage?.fileLength);
            break;
        case 'documentMessage':
            details.mediaType = 'document';
            details.text = nonEmpty(content.documentMessage?.caption);
            details.mimetype = nonEmpty(content.documentMessage?.mimetype);
            details.fileName =
                nonEmpty(content.documentMessage?.fileName) ?? nonEmpty(content.documentMessage?.title);
            details.fileLength = declaredLength(content.documentMessage?.fileLength);
            break;
        case 'stickerMessage':
            details.mediaType = 'sticker';
            details.mimetype = nonEmpty(content.stickerMessage?.mimetype);
            details.fileLength = declaredLength(content.stickerMessage?.fileLength);
            break;
        case 'locationMessage':
        case 'liveLocationMessage': {
            const location = content.locationMessage ?? content.liveLocationMessage;
            const coords =
                location?.degreesLatitude != null && location?.degreesLongitude != null
                    ? `${location.degreesLatitude},${location.degreesLongitude}`
                    : null;
            details.text = joinParts([
                content.locationMessage?.name,
                content.locationMessage?.address,
                content.liveLocationMessage?.caption,
                coords,
            ]);
            break;
        }
        case 'contactMessage':
            details.text = nonEmpty(content.contactMessage?.displayName);
            break;
        case 'contactsArrayMessage':
            details.text = joinParts(
                (content.contactsArrayMessage?.contacts ?? []).map((c) => c.displayName),
                ', ',
            );
            break;
        case 'reactionMessage': {
            const emoji = nonEmpty(content.reactionMessage?.text);
            if (!emoji) return null;
            details.text = emoji;
            details.quotedMessageId = nonEmpty(content.reactionMessage?.key?.id);
            break;
        }
        case 'pollCreationMessage':
        case 'pollCreationMessageV2':
        case 'pollCreationMessageV3': {
            const poll =
                content.pollCreationMessage ??
                content.pollCreationMessageV2 ??
                content.pollCreationMessageV3;
            details.text = joinParts([
                poll?.name,
                ...(poll?.options ?? []).map((o) => (o.optionName ? `- ${o.optionName}` : null)),
            ]);
            break;
        }
        case 'buttonsResponseMessage':
            details.text =
                nonEmpty(content.buttonsResponseMessage?.selectedDisplayText) ??
                nonEmpty(content.buttonsResponseMessage?.selectedButtonId);
            break;
        case 'listResponseMessage':
            details.text =
                nonEmpty(content.listResponseMessage?.title) ??
                nonEmpty(content.listResponseMessage?.singleSelectReply?.selectedRowId);
            break;
        case 'templateButtonReplyMessage':
            details.text = nonEmpty(content.templateButtonReplyMessage?.selectedDisplayText);
            break;
        case 'interactiveResponseMessage':
            details.text = nonEmpty(content.interactiveResponseMessage?.body?.text);
            break;
        case 'interactiveMessage':
            details.text = joinParts([
                content.interactiveMessage?.header?.title,
                content.interactiveMessage?.body?.text,
                content.interactiveMessage?.footer?.text,
            ]);
            break;
        case 'buttonsMessage':
            details.text = nonEmpty(content.buttonsMessage?.contentText);
            break;
        case 'listMessage':
            details.text = joinParts([
                content.listMessage?.title,
                content.listMessage?.description,
            ]);
            break;
        case 'groupInviteMessage':
            details.text = joinParts([
                content.groupInviteMessage?.groupName,
                content.groupInviteMessage?.caption,
            ]);
            break;
        default:
            break;
    }

    return details;
}

const MESSAGE_STATUS_NAMES: Record<number, string> = {
    0: 'error',
    1: 'pending',
    2: 'sent',
    3: 'delivered',
    4: 'read',
    5: 'played',
};

/** Maps `proto.WebMessageInfo.Status` to a readable name (sent, delivered, read...). */
export function messageStatusName(status: number | null | undefined): string | null {
    if (typeof status !== 'number') return null;
    return MESSAGE_STATUS_NAMES[status] ?? null;
}

export interface HistoryEdit {
    /** ID of the message that was edited. */
    targetMessageId: string;
    details: MessageDetails;
    /** Edit time in unix milliseconds as set by the editor, or null. */
    timestampMs: number | null;
}

/**
 * Edits arrive as raw protocol messages (live and in history sync). Returns the edit target,
 * its new content and its time, or null when the message is not an edit.
 */
export function extractHistoryEdit(message: proto.IMessage | null | undefined): HistoryEdit | null {
    const protocol = normalizeMessageContent(message ?? undefined)?.protocolMessage;
    if (protocol?.type !== proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) return null;
    const targetMessageId = nonEmpty(protocol.key?.id);
    const details = extractMessageDetails(protocol.editedMessage);
    const timestampMs = toNumber(protocol.timestampMs);
    return targetMessageId && details
        ? { targetMessageId, details, timestampMs: timestampMs > 0 ? timestampMs : null }
        : null;
}

export interface RevokeTarget {
    id: string;
    /** Direction of the revoked message, from the revoker's point of view. */
    fromMe: boolean | null;
    /** Author of the revoked message in groups (when the revoker is not the author). */
    participant: string | null;
}

/** The message a raw "delete for everyone" protocol message revokes, or null. */
export function extractRevokeTarget(message: proto.IMessage | null | undefined): RevokeTarget | null {
    const protocol = normalizeMessageContent(message ?? undefined)?.protocolMessage;
    if (protocol?.type !== proto.Message.ProtocolMessage.Type.REVOKE) return null;
    const id = nonEmpty(protocol.key?.id);
    if (!id) return null;
    return {
        id,
        fromMe: typeof protocol.key?.fromMe === 'boolean' ? protocol.key.fromMe : null,
        participant: nonEmpty(protocol.key?.participant),
    };
}
