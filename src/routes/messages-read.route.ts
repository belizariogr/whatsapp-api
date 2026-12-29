import { Hono, type Context } from 'hono';
import type { AuthVariables } from '../middleware/auth.ts';
import { jsonError, jsonSuccess } from '../utils/response.ts';
import { parseLimit, parseNonNegativeInt } from '../utils/pagination.ts';
import { resolveChatJid } from '../utils/phone.ts';
import { parseBooleanQueryParam } from '../utils/strings.ts';
import {
    downloadMessageMedia,
    getMessage,
    getMessagesFeed,
    streamMessageMedia,
} from '../modules/message-reader.ts';
import { getTenantId } from '../core/services/helpers.ts';

const app = new Hono<{ Variables: AuthVariables }>();

const DEFAULT_FEED_LIMIT = 100;
const MAX_FEED_LIMIT = 500;
const MAX_MESSAGE_ID_LENGTH = 128;

/** Optional `?chat=` (phone or JID): undefined when absent, null when invalid. A read token always reads its own chat. */
function optionalChat(c: Context): string | null | undefined {
    const readChatJid: string | undefined = c.get('readChatJid');
    if (readChatJid) return readChatJid;
    const raw = c.req.query('chat')?.trim();
    if (!raw) return undefined;
    return resolveChatJid(raw);
}

function validMessageId(id: string): boolean {
    return id.length > 0 && id.length <= MAX_MESSAGE_ID_LENGTH;
}

/**
 * Feed of the connected number in arrival order — poll with ?since=<nextSince>.
 * Only live messages by default; `includeHistory=true` also returns history-synced ones.
 */
app.get('/messages', async (c) => {
    const since = parseNonNegativeInt(c.req.query('since'));
    const limit = parseLimit(c.req.query('limit'), DEFAULT_FEED_LIMIT, MAX_FEED_LIMIT);
    const fromMe = parseBooleanQueryParam(c.req.query('fromMe'));
    const includeHistory = parseBooleanQueryParam(c.req.query('includeHistory'));
    const chatJid = optionalChat(c);

    if (since === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid since', 400);
    if (limit === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid limit', 400);
    if (fromMe === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid fromMe (use true or false)', 400);
    if (includeHistory === null) {
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid includeHistory (use true or false)', 400);
    }
    if (chatJid === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid chat (phone number or JID)', 400);

    const page = await getMessagesFeed(getTenantId(c), {
        since: since ?? 0,
        limit,
        fromMe: fromMe ?? null,
        chatJid: chatJid ?? null,
        includeHistory: includeHistory ?? false,
    });
    return jsonSuccess(c, page);
});

/** One stored message; `?chat=` disambiguates ids reused across chats. */
app.get('/messages/:messageId', async (c) => {
    const messageId = c.req.param('messageId');
    const chatJid = optionalChat(c);
    if (!validMessageId(messageId)) return jsonError(c, 'VALIDATION_ERROR', 'Invalid messageId', 400);
    if (chatJid === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid chat (phone number or JID)', 400);
    return jsonSuccess(c, await getMessage(getTenantId(c), messageId, chatJid ?? null));
});

/** Downloads the media of a message: streamed file by default, `?type=json` for base64. */
app.get('/messages/:messageId/media', async (c) => {
    const messageId = c.req.param('messageId');
    const chatJid = optionalChat(c);
    const type = (c.req.query('type') ?? 'file').toLowerCase();
    if (!validMessageId(messageId)) return jsonError(c, 'VALIDATION_ERROR', 'Invalid messageId', 400);
    if (chatJid === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid chat (phone number or JID)', 400);
    if (type !== 'file' && type !== 'json') {
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid type. Use file or json.', 400);
    }

    const tenantId = getTenantId(c);
    if (type === 'json') {
        const media = await downloadMessageMedia(tenantId, messageId, chatJid ?? null, c.req.raw.signal);
        return jsonSuccess(c, {
            mimetype: media.mimetype,
            fileName: media.fileName,
            size: media.buffer.length,
            base64: media.buffer.toString('base64'),
        });
    }

    const media = await streamMessageMedia(tenantId, messageId, chatJid ?? null, c.req.raw.signal);
    const fileName = media.fileName ?? `${messageId}`;
    return new Response(media.stream, {
        status: 200,
        headers: {
            'Content-Type': media.mimetype,
            // never rendered by a browser in the API origin
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Cache-Control': 'no-store',
        },
    });
});

export default app;
