import { Hono, type Context } from 'hono';
import type { AuthVariables } from '../middleware/auth.ts';
import { jsonError, jsonSuccess } from '../utils/response.ts';
import { decodeMessageCursor, parseLimit, parseNonNegativeInt } from '../utils/pagination.ts';
import { resolveChatJid } from '../utils/phone.ts';
import { parseBooleanQueryParam } from '../utils/strings.ts';
import {
    getChatMessages,
    listChats,
    markChatRead,
    MAX_HISTORY_REQUEST,
    requestChatHistory,
} from '../modules/message-reader.ts';
import { getTenantId } from '../core/services/helpers.ts';

const app = new Hono<{ Variables: AuthVariables }>();

const DEFAULT_CHATS_LIMIT = 50;
const MAX_CHATS_LIMIT = 200;
const MAX_CHATS_OFFSET = 1_000_000;
const MAX_SEARCH_LENGTH = 100;
const DEFAULT_MESSAGES_LIMIT = 50;
const MAX_MESSAGES_LIMIT = 200;

function invalidChat(c: Context) {
    return jsonError(c, 'VALIDATION_ERROR', 'Invalid chat (phone number or JID)', 400);
}

/** Lists conversations of the connected number, most recent first. */
app.get('/chats', async (c) => {
    const limit = parseLimit(c.req.query('limit'), DEFAULT_CHATS_LIMIT, MAX_CHATS_LIMIT);
    const offset = parseNonNegativeInt(c.req.query('offset'));
    const unread = parseBooleanQueryParam(c.req.query('unread'));
    const type = c.req.query('type')?.trim().toLowerCase() || null;
    const search = c.req.query('search')?.trim() || null;

    if (limit === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid limit', 400);
    if (offset === null || (offset ?? 0) > MAX_CHATS_OFFSET) {
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid offset', 400);
    }
    if (unread === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid unread (use true or false)', 400);
    if (type !== null && type !== 'group' && type !== 'individual') {
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid type (use group or individual)', 400);
    }
    if (search !== null && search.length > MAX_SEARCH_LENGTH) {
        return jsonError(c, 'VALIDATION_ERROR', `search must have at most ${MAX_SEARCH_LENGTH} characters`, 400);
    }

    const chats = await listChats(getTenantId(c), {
        limit,
        offset: offset ?? 0,
        unreadOnly: unread ?? false,
        type,
        search,
    });
    return jsonSuccess(c, { chats, pagination: { limit, offset: offset ?? 0 } });
});

/** Reads a conversation. `:chat` is a phone number or a JID. */
app.get('/chats/:chat/messages', async (c) => {
    const chatJid = resolveChatJid(c.req.param('chat'));
    const limit = parseLimit(c.req.query('limit'), DEFAULT_MESSAGES_LIMIT, MAX_MESSAGES_LIMIT);
    const before = decodeMessageCursor(c.req.query('before'));
    const after = decodeMessageCursor(c.req.query('after'));

    if (!chatJid) return invalidChat(c);
    if (limit === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid limit', 400);
    if (before === null || after === null) {
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid cursor (expected <timestamp>_<seq>)', 400);
    }
    if (before && after) {
        return jsonError(c, 'VALIDATION_ERROR', 'Use either before or after, not both', 400);
    }

    const page = await getChatMessages(getTenantId(c), chatJid, { limit, before, after });
    return jsonSuccess(c, page);
});

/** Sends read receipts for the chat's unread messages and lowers its unread counter. */
app.post('/chats/:chat/read', async (c) => {
    const chatJid = resolveChatJid(c.req.param('chat'));
    if (!chatJid) return invalidChat(c);
    return jsonSuccess(c, await markChatRead(getTenantId(c), chatJid));
});

/** Requests older messages from the phone (async — re-list the chat after a few seconds). */
app.post('/chats/:chat/history', async (c) => {
    const chatJid = resolveChatJid(c.req.param('chat'));
    const count = parseLimit(c.req.query('count'), MAX_HISTORY_REQUEST, MAX_HISTORY_REQUEST);
    if (!chatJid) return invalidChat(c);
    if (count === null) return jsonError(c, 'VALIDATION_ERROR', 'Invalid count', 400);
    return jsonSuccess(c, await requestChatHistory(getTenantId(c), chatJid, count), 202);
});

export default app;
