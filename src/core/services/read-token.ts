import { createHmac } from 'node:crypto';
import JWT from 'jsonwebtoken';
import { env } from '../../config/env.ts';
import { resolveChatJid } from '../../utils/phone.ts';

/** `aud` claim of a conversation read token. */
export const READ_TOKEN_AUDIENCE = 'whatsapp-read';

/** Longest accepted lifetime, counted from `iat`: a token issued by mistake without a short `exp` still dies. */
export const READ_TOKEN_MAX_AGE_SECONDS = 60 * 60;

export interface ReadToken {
    tenantId: number;
    /** Canonical JID of the only conversation the token reads. */
    chatJid: string;
}

/**
 * Signing key, derived from the service key: only the backend that holds `SERVICE_API_KEY` can issue read tokens (a
 * browser holding a tenant JWT cannot), and the service key itself never signs anything handed to an agent.
 */
export function readTokenKey(serviceKey: string): string {
    return createHmac('sha256', serviceKey).update(READ_TOKEN_AUDIENCE).digest('hex');
}

/** Validates a read token issued by the calling backend. Without a configured service key none is valid. */
export function verifyReadToken(token: string, serviceKey: string = env.serviceApiKey): ReadToken | null {
    if (!serviceKey) return null;
    try {
        const payload = JWT.verify(token, readTokenKey(serviceKey), {
            algorithms: ['HS256'],
            audience: READ_TOKEN_AUDIENCE,
            maxAge: READ_TOKEN_MAX_AGE_SECONDS,
        });
        if (typeof payload === 'string' || !payload.exp) return null;
        const chatJid = resolveChatJid(String(payload.chat ?? ''));
        const tenantId = Number(payload.id);
        return chatJid && Number.isSafeInteger(tenantId) && tenantId > 0 ? { tenantId, chatJid } : null;
    } catch {
        return null;
    }
}

/** Single message or its media; `/messages/last-received` belongs to no conversation. */
const MESSAGE_PATH = /^\/messages\/(?!last-received$)[^/]+(\/media)?$/;
const CHAT_MESSAGES_PATH = /^\/chats\/([^/]+)\/messages$/;

function decodePathSegment(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return '';
    }
}

/** A read token only GETs its own conversation: the messages, one message and its media. */
export function readTokenAllows(token: ReadToken, method: string, path: string, chatQuery?: string): boolean {
    if (method !== 'GET') return false;
    const chat = CHAT_MESSAGES_PATH.exec(path)?.[1];
    if (chat !== undefined) return resolveChatJid(decodePathSegment(chat)) === token.chatJid;
    return MESSAGE_PATH.test(path) && (!chatQuery?.trim() || resolveChatJid(chatQuery) === token.chatJid);
}
