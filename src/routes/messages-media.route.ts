import { Hono } from 'hono';
import type { AuthVariables } from '../middleware/auth.ts';
import { jsonError, jsonSuccess } from '../utils/response.ts';
import { sendMediaMessage } from '../modules/message-sender.ts';
import type { SendMediaPayload } from '../modules/types.ts';
import { isValidRecipient } from '../utils/phone.ts';
import { isNonEmptyString } from '../utils/strings.ts';
import { getTenantId } from '../core/services/helpers.ts';

const app = new Hono<{ Variables: AuthVariables }>();

const MEDIA_TYPES = ['image', 'audio', 'document'];
const MIMETYPE = /^[\w.+-]+\/[\w.+-]+(; ?codecs=[\w.]+)?$/;

app.post('/messages/media', async (c) => {
    const body = await c.req.json<Partial<SendMediaPayload>>();
    const { to, type, base64, mimetype, fileName, caption, voice, seconds, quotedMessageId } = body;

    if (!isValidRecipient(to) || !type || !MEDIA_TYPES.includes(type))
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid to or type (image, audio or document)', 400);
    if (!isNonEmptyString(base64)) return jsonError(c, 'VALIDATION_ERROR', 'base64 is required', 400);
    if (!isNonEmptyString(mimetype) || mimetype.length > 100 || !MIMETYPE.test(mimetype))
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid mimetype', 400);
    if (type === 'document' && (!isNonEmptyString(fileName) || fileName.length > 255))
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid fileName', 400);
    if (caption !== undefined && typeof caption !== 'string')
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid caption', 400);
    if (seconds !== undefined && !(Number.isInteger(seconds) && seconds >= 0 && seconds < 86_400))
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid seconds', 400);
    if (quotedMessageId !== undefined && (!isNonEmptyString(quotedMessageId) || quotedMessageId.length > 128))
        return jsonError(c, 'VALIDATION_ERROR', 'Invalid quotedMessageId', 400);

    const result = await sendMediaMessage(getTenantId(c), {
        to, type, base64, mimetype, fileName, caption, voice: voice === true, seconds, quotedMessageId,
    });
    return jsonSuccess(c, result);
});

export default app;
