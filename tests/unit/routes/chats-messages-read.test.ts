import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import * as reader from '../../../src/modules/message-reader.ts';
import chatsRoute from '../../../src/routes/chats.route.ts';
import messagesReadRoute from '../../../src/routes/messages-read.route.ts';
import type { ApiError } from '../../../src/utils/response.ts';

function createTestApp() {
    const app = new Hono<{ Variables: { tenantId: number } }>();
    app.use('*', async (c, next) => {
        c.set('tenantId', 5);
        await next();
    });
    app.route('/', chatsRoute);
    app.route('/', messagesReadRoute);
    return app;
}

async function expectValidationError(path: string, method = 'GET') {
    const res = await createTestApp().request(path, { method });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiError;
    expect(body.error.code).toBe('VALIDATION_ERROR');
}

const spies: Array<{ mockRestore: () => void }> = [];

describe('routes/chats + messages read', () => {
    afterEach(() => {
        while (spies.length) spies.pop()!.mockRestore();
    });

    test('GET /chats validates query params', async () => {
        await expectValidationError('/chats?limit=0');
        await expectValidationError('/chats?limit=1e30');
        await expectValidationError('/chats?offset=-1');
        await expectValidationError('/chats?offset=99999999999999999999');
        await expectValidationError('/chats?unread=maybe');
        await expectValidationError('/chats?type=channel');
        await expectValidationError(`/chats?search=${'a'.repeat(101)}`);
    });

    test('GET /chats passes tenant and filters to the reader', async () => {
        const listChats = spyOn(reader, 'listChats').mockResolvedValue([]);
        spies.push(listChats);
        const res = await createTestApp().request('/chats?unread=true&type=group&search=ana&limit=10&offset=20');
        expect(res.status).toBe(200);
        expect(listChats).toHaveBeenCalledWith(5, { limit: 10, offset: 20, unreadOnly: true, type: 'group', search: 'ana' });
    });

    test('GET /chats/:chat/messages validates chat and cursors and canonicalizes the chat', async () => {
        await expectValidationError('/chats/abc/messages');
        await expectValidationError('/chats/5511988887777/messages?before=bad');
        await expectValidationError(`/chats/5511988887777/messages?before=${'9'.repeat(310)}_1`);
        await expectValidationError('/chats/5511988887777/messages?before=1_1&after=2_2');

        const get = spyOn(reader, 'getChatMessages').mockResolvedValue({} as never);
        spies.push(get);
        await createTestApp().request('/chats/551188887777/messages?before=100_5');
        expect(get).toHaveBeenCalledWith(5, '5511988887777@s.whatsapp.net', {
            limit: 50,
            before: { timestamp: 100, id: 5 },
            after: undefined,
        });
    });

    test('GET /chats/changes accepts a date or a cursor and a list of numbers', async () => {
        await expectValidationError('/chats/changes?since=yesterday');
        await expectValidationError('/chats/changes?since=2026-12-28T10:00:00'); // no time zone
        await expectValidationError('/chats/changes?until=2026-12-28');
        await expectValidationError('/chats/changes?chat=5511988887777,abc');
        await expectValidationError(`/chats/changes?chat=${Array(201).fill('5511988887777').join(',')}`);

        const changes = spyOn(reader, 'getChanges').mockResolvedValue({ chats: [], nextSince: '1_0', hasMore: false });
        spies.push(changes);
        const app = createTestApp();
        await app.request('/chats/changes');
        expect(changes).toHaveBeenLastCalledWith(5, { since: undefined, chatJids: null, from: null, until: null, limit: 200 });
        await app.request('/chats/changes?since=2026-12-28T10:00:00-03:00&until=2026-12-28T13:00:01Z&chat=551188887777,120363@g.us&limit=10');
        expect(changes).toHaveBeenLastCalledWith(5, {
            since: { timestamp: Date.parse('2026-12-28T13:00:00Z'), id: 0 },
            chatJids: ['5511988887777@s.whatsapp.net', '120363@g.us'],
            from: null,
            until: Date.parse('2026-12-28T13:00:01Z') / 1000,
            limit: 10,
        });
        await app.request('/chats/changes?since=1766926800000_42');
        expect(changes.mock.calls.at(-1)![1].since).toEqual({ timestamp: 1766926800000, id: 42 });
    });

    test('POST /chats/:chat/read and /history validate chat', async () => {
        await expectValidationError('/chats/not-a-chat/read', 'POST');
        await expectValidationError('/chats/5511988887777/history?count=0', 'POST');
    });

    test('GET /messages validates and builds the feed query', async () => {
        await expectValidationError('/messages?since=-5');
        await expectValidationError('/messages?fromMe=x');
        await expectValidationError('/messages?includeHistory=x');
        await expectValidationError('/messages?chat=invalid');

        const feed = spyOn(reader, 'getMessagesFeed').mockResolvedValue({ messages: [], nextSince: 40, hasMore: false });
        spies.push(feed);
        const res = await createTestApp().request('/messages?since=40&fromMe=false&chat=120363@g.us');
        expect(res.status).toBe(200);
        expect(feed).toHaveBeenCalledWith(5, {
            since: 40,
            limit: 100,
            fromMe: false,
            chatJid: '120363@g.us',
            includeHistory: false,
        });
    });

    test('GET /messages/:id validates id and optional chat', async () => {
        await expectValidationError(`/messages/${'X'.repeat(129)}`);
        await expectValidationError('/messages/ABC?chat=invalid');
        const get = spyOn(reader, 'getMessage').mockResolvedValue({} as never);
        spies.push(get);
        await createTestApp().request('/messages/ABC?chat=551188887777');
        expect(get).toHaveBeenCalledWith(5, 'ABC', '5511988887777@s.whatsapp.net');
    });

    test('GET /messages/:id/media serves an attachment that browsers will not render', async () => {
        await expectValidationError('/messages/ABC/media?type=xml');
        const stream = spyOn(reader, 'streamMessageMedia').mockResolvedValue({
            stream: new Response('PDF').body!,
            mimetype: 'application/pdf',
            fileName: 'nota fiscal.pdf',
        });
        spies.push(stream);
        const res = await createTestApp().request('/messages/ABC/media');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(res.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''nota%20fiscal.pdf");
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('content-security-policy')).toContain('sandbox');
        expect(await res.text()).toBe('PDF');
    });
});
