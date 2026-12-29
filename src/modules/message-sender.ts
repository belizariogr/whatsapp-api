import type { AnyMessageContent, WASocket } from '@whiskeysockets/baileys';
import { getQuotableMessage } from './message-reader.ts';
import { whatsappManager } from './connection-manager.ts';
import {
    buildCtaUrlButton,
    sendInteractiveNativeFlowMessage,
} from '../utils/interactive-message.ts';
import { toWhatsAppJid, toWhatsAppJids } from '../utils/phone.ts';
import type {
    SendBulkPayload,
    SendImagePayload,
    SendLinkButtonPayload,
    SendLinkPayload,
    SendMediaPayload,
    SendPdfPayload,
    SendResult,
    SendTextPayload,
} from './types.ts';

async function ensureConnected(tenantId: number): Promise<WASocket> {
    return whatsappManager.ensureConnected(tenantId);
}

export async function sendTextMessage(
    tenantId: number,
    payload: SendTextPayload,
): Promise<SendResult> {
    const socket = await ensureConnected(tenantId);
    const jid = toWhatsAppJid(payload.to);
    const quoted = payload.quotedMessageId
        ? await getQuotableMessage(tenantId, jid, payload.quotedMessageId)
        : undefined;
    const result = await socket.sendMessage(jid, { text: payload.text }, ...(quoted ? [{ quoted }] : []));
    return {
        to: payload.to,
        jid,
        messageId: result?.key.id ?? undefined,
        success: true,
    };
}

export async function sendLinkMessage(
    tenantId: number,
    payload: SendLinkPayload,
): Promise<SendResult> {
    const socket = await ensureConnected(tenantId);
    const jid = toWhatsAppJid(payload.to);
    const result = await socket.sendMessage(jid, {
        text: payload.text,
    });
    return {
        to: payload.to,
        jid,
        messageId: result?.key.id ?? undefined,
        success: true,
    };
}

function mediaContent(payload: SendMediaPayload): AnyMessageContent {
    const file = Buffer.from(payload.base64, 'base64');
    if (!file.length) throw new Error('Empty file');
    const { mimetype, seconds } = payload;
    const caption = payload.caption || undefined;
    if (payload.type === 'image') return { image: file, mimetype, caption };
    if (payload.type === 'audio') return { audio: file, mimetype, ptt: payload.voice === true, ...(seconds === undefined ? {} : { seconds }) };
    return { document: file, mimetype, fileName: payload.fileName, caption };
}

/** Image, audio or any document, optionally as a reply to a stored message. */
export async function sendMediaMessage(
    tenantId: number,
    payload: SendMediaPayload,
): Promise<SendResult> {
    const content = mediaContent(payload);
    const socket = await ensureConnected(tenantId);
    const jid = toWhatsAppJid(payload.to);
    const quoted = payload.quotedMessageId
        ? await getQuotableMessage(tenantId, jid, payload.quotedMessageId)
        : undefined;
    const result = await socket.sendMessage(jid, content, ...(quoted ? [{ quoted }] : []));
    return {
        to: payload.to,
        jid,
        messageId: result?.key.id ?? undefined,
        success: true,
    };
}

export async function sendImageMessage(
    tenantId: number,
    payload: SendImagePayload,
): Promise<SendResult> {
    const socket = await ensureConnected(tenantId);
    const jid = toWhatsAppJid(payload.to);

    let imageContent: AnyMessageContent;
    if (payload.imageUrl) {
        imageContent = {
            image: { url: payload.imageUrl },
            caption: payload.caption,
        };
    } else if (payload.imageBase64) {
        const buffer = Buffer.from(payload.imageBase64, 'base64');
        imageContent = {
            image: buffer,
            caption: payload.caption,
        };
    } else {
        throw new Error('Either imageUrl or imageBase64 is required');
    }

    const result = await socket.sendMessage(jid, imageContent);
    return {
        to: payload.to,
        jid,
        messageId: result?.key.id ?? undefined,
        success: true,
    };
}

export async function sendPdfMessage(
    tenantId: number,
    payload: SendPdfPayload,
): Promise<SendResult> {
    const socket = await ensureConnected(tenantId);
    const jid = toWhatsAppJid(payload.to);
    const fileName = payload.fileName?.trim() || 'document.pdf';

    let documentContent: AnyMessageContent;
    if (payload.pdfUrl) {
        documentContent = {
            document: { url: payload.pdfUrl },
            mimetype: 'application/pdf',
            fileName,
            caption: payload.caption,
        };
    } else if (payload.pdfBase64) {
        const buffer = Buffer.from(payload.pdfBase64, 'base64');
        documentContent = {
            document: buffer,
            mimetype: 'application/pdf',
            fileName,
            caption: payload.caption,
        };
    } else {
        throw new Error('Either pdfUrl or pdfBase64 is required');
    }

    const result = await socket.sendMessage(jid, documentContent);
    return {
        to: payload.to,
        jid,
        messageId: result?.key.id ?? undefined,
        success: true,
    };
}

export async function sendLinkButtonMessage(
    tenantId: number,
    payload: SendLinkButtonPayload,
): Promise<SendResult> {
    const socket = await ensureConnected(tenantId);
    const jid = toWhatsAppJid(payload.to);

    const result = await sendInteractiveNativeFlowMessage(socket, jid, {
        text: payload.text,
        footer: payload.footer,
        buttons: [buildCtaUrlButton(payload.buttonText, payload.url)],
    });
    // relayMessage (unlike sendMessage) emits no local event — emit it so the message is stored.
    socket.ev?.emit('messages.upsert', { messages: [result], type: 'append' });

    return {
        to: payload.to,
        jid,
        messageId: result.key.id ?? undefined,
        success: true,
    };
}

export async function sendBulkMessage(
    tenantId: number,
    payload: SendBulkPayload,
): Promise<SendResult[]> {
    const jids = toWhatsAppJids(payload.recipients);
    const results: SendResult[] = [];

    for (let i = 0; i < payload.recipients.length; i++) {
        const recipient = payload.recipients[i]!;
        const jid = jids[i]!;

        try {
            let result: SendResult;
            switch (payload.message.type) {
                case 'text':
                    result = await sendTextMessage(tenantId, {
                        to: recipient,
                        text: payload.message.text ?? '',
                    });
                    break;
                case 'link':
                    result = await sendLinkMessage(tenantId, {
                        to: recipient,
                        text: payload.message.text ?? '',
                    });
                    break;
                case 'image':
                    result = await sendImageMessage(tenantId, {
                        to: recipient,
                        imageUrl: payload.message.imageUrl,
                        imageBase64: payload.message.imageBase64,
                        caption: payload.message.caption,
                    });
                    break;
                case 'link_button':
                    result = await sendLinkButtonMessage(tenantId, {
                        to: recipient,
                        text: payload.message.text ?? '',
                        footer: payload.message.footer,
                        buttonText: payload.message.buttonText ?? 'Abrir link',
                        url: payload.message.url ?? '',
                    });
                    break;
                case 'pdf':
                    result = await sendPdfMessage(tenantId, {
                        to: recipient,
                        pdfUrl: payload.message.pdfUrl,
                        pdfBase64: payload.message.pdfBase64,
                        fileName: payload.message.fileName,
                        caption: payload.message.caption,
                    });
                    break;
                default:
                    throw new Error(`Unsupported message type: ${payload.message.type}`);
            }
            results.push(result);
        } catch (error) {
            results.push({
                to: recipient,
                jid,
                messageId: undefined,
                success: false,
                error: error instanceof Error ? error.message : 'Unknown error',
            });
        }
    }

    return results;
}
