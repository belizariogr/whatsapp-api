import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createApp } from '../../../src/app.ts';
import { requireServiceKey } from '../../../src/middleware/service-key.ts';
import { createTestToken } from '../../helpers/jwt.ts';

function request(expected: string, headers: Record<string, string> = {}) {
    const app = new Hono();
    app.use('*', requireServiceKey(expected));
    app.get('/', (c) => c.text('ok'));
    return app.request('/', { headers });
}

describe('middleware/service-key', () => {
    test('only the configured key passes; without one the route stays closed', async () => {
        expect((await request('secret', { 'X-Service-Key': 'secret' })).status).toBe(200);
        expect((await request('secret', { 'X-Service-Key': 'other' })).status).toBe(403);
        expect((await request('secret')).status).toBe(403);
        expect((await request('')).status).toBe(503);
        expect((await request('', { 'X-Service-Key': '' })).status).toBe(503);
    });

    test('a tenant token alone never reads conversations, but still sends', async () => {
        const app = createApp();
        const headers = { Authorization: `Bearer ${createTestToken({ id: 1 })}` };
        for (const path of [
            '/chats', '/chats/changes', '/chats/5511988887777/messages',
            '/messages', '/messages/ABC', '/messages/ABC/media', '/messages/last-received',
        ]) {
            expect([403, 503]).toContain((await app.request(path, { headers })).status);
        }
        expect([403, 503]).toContain((await app.request('/chats/5511988887777/read', { method: 'POST', headers })).status);
        // reaches the route (payload validation), not the key check
        const send = await app.request('/messages/text', { method: 'POST', headers, body: '{}' });
        expect(send.status).toBe(400);
    });

    test('no public route issues tokens', async () => {
        const res = await createApp().request('/register', { method: 'POST', body: '{"id":1}' });
        expect(res.status).toBe(401);
    });
});
