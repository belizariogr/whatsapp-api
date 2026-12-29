import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import * as sender from '../../../src/modules/message-sender.ts';
import mediaRoute from '../../../src/routes/messages-media.route.ts';

const post = async (body: object) => {
    const app = new Hono<{ Variables: { tenantId: number } }>();
    app.use('*', async (c, next) => {
        c.set('tenantId', 5);
        await next();
    });
    app.route('/', mediaRoute);
    return await app.request('/messages/media', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
};
const valid = { to: '5511988887777', type: 'document', base64: 'QUJD', mimetype: 'application/pdf', fileName: 'a.pdf' };

describe('routes/messages media', () => {
    const send = spyOn(sender, 'sendMediaMessage').mockResolvedValue({ to: valid.to, jid: '', messageId: 'X', success: true });
    afterEach(() => send.mockClear());

    test('validates before sending', async () => {
        for (const wrong of [{ to: '1' }, { type: 'sticker' }, { base64: '' }, { mimetype: 'pdf' }, { mimetype: 'a/b\r\nX: y' }, { fileName: '' }, { caption: 1 }, { seconds: -1 }, { quotedMessageId: '' }])
            expect((await post({ ...valid, ...wrong })).status).toBe(400);
        expect(send).not.toHaveBeenCalled();
    });

    test('sends the voice message of the token tenant', async () => {
        const res = await post({ ...valid, type: 'audio', mimetype: 'audio/ogg; codecs=opus', fileName: undefined, voice: true, seconds: 4 });
        expect(res.status).toBe(200);
        expect(send.mock.calls[0]).toMatchObject([5, { type: 'audio', voice: true, seconds: 4 }]);
    });
});
