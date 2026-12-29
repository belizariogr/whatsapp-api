import { Hono } from 'hono';
import type { AuthVariables } from '../middleware/auth.ts';
import { jsonSuccess } from '../utils/response.ts';
import { sendTextMessage } from '../modules/message-sender.ts';
import { isValidRecipient } from '../utils/phone.ts';
import { isNonEmptyString } from '../utils/strings.ts';
import { getTenantId } from '../core/services/helpers.ts';

const app = new Hono<{ Variables: AuthVariables }>();

app.post('/messages/text', async (c) => {
    const body = await c.req.json<{ to?: string; text?: string; quotedMessageId?: unknown }>();
    if (!isValidRecipient(body.to) || !isNonEmptyString(body.text)) {
        return c.json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid to or text' } }, 400);
    }
    const { quotedMessageId } = body;
    if (quotedMessageId !== undefined && (typeof quotedMessageId !== 'string' || !quotedMessageId || quotedMessageId.length > 128)) {
        return c.json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid quotedMessageId' } }, 400);
    }
    const result = await sendTextMessage(getTenantId(c), { to: body.to, text: body.text, quotedMessageId });
    return jsonSuccess(c, result);
});

export default app;
