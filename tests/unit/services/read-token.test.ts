import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import JWT from 'jsonwebtoken';
import { env } from '../../../src/config/env.ts';
import {
    READ_TOKEN_AUDIENCE,
    readTokenAllows,
    readTokenKey,
    verifyReadToken,
} from '../../../src/core/services/read-token.ts';
import { authMiddleware } from '../../../src/middleware/auth.ts';
import { requireServiceKey } from '../../../src/middleware/service-key.ts';
import * as reader from '../../../src/modules/message-reader.ts';
import messagesReadRoute from '../../../src/routes/messages-read.route.ts';

const KEY = 'service-secret';
const CHAT = '5511988887777@s.whatsapp.net';

function sign(claims: object = {}, options: JWT.SignOptions = { expiresIn: '10m' }, key = readTokenKey(KEY)) {
    return JWT.sign({ aud: READ_TOKEN_AUDIENCE, id: 7, chat: '5511988887777', ...claims }, key, options);
}

const mutableEnv = env as { serviceApiKey: string };
const originalKey = env.serviceApiKey;
const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
    mutableEnv.serviceApiKey = originalKey;
    while (spies.length) spies.pop()!.mockRestore();
});

describe('services/read-token', () => {
    test('accepts only a token signed with the derived key, for one chat, with a short life', () => {
        expect(verifyReadToken(sign(), KEY)).toEqual({ tenantId: 7, chatJid: CHAT });
        expect(verifyReadToken(sign({ chat: '551188887777' }), KEY)?.chatJid).toBe(CHAT);
        expect(verifyReadToken(sign(), '')).toBeNull();
        expect(verifyReadToken(sign(), 'other')).toBeNull();
        expect(verifyReadToken(sign({}, { expiresIn: '10m' }, env.jwtSecretKey), KEY)).toBeNull();
        expect(verifyReadToken(sign({}, { expiresIn: '10m' }, KEY), KEY)).toBeNull();
        expect(verifyReadToken(sign({ aud: 'other' }), KEY)).toBeNull();
        expect(verifyReadToken(sign({ chat: 'abc' }), KEY)).toBeNull();
        expect(verifyReadToken(sign({ id: 0 }), KEY)).toBeNull();
        expect(verifyReadToken(sign({}, {}), KEY)).toBeNull();
        expect(verifyReadToken(sign({}, { expiresIn: -1 }), KEY)).toBeNull();
        const twoHoursAgo = Math.floor(Date.now() / 1000) - 7200;
        expect(verifyReadToken(sign({ iat: twoHoursAgo }, { expiresIn: '1d' }), KEY)).toBeNull();
    });

    test('allows only GET of its conversation', () => {
        const token = { tenantId: 7, chatJid: CHAT };
        expect(readTokenAllows(token, 'GET', '/chats/5511988887777/messages')).toBe(true);
        expect(readTokenAllows(token, 'GET', `/chats/${encodeURIComponent(CHAT)}/messages`)).toBe(true);
        expect(readTokenAllows(token, 'GET', '/messages/ABC')).toBe(true);
        expect(readTokenAllows(token, 'GET', '/messages/ABC/media', '5511988887777')).toBe(true);
        for (const path of [
            '/chats', '/chats/changes', '/chats/5511977776666/messages', '/chats/%E0%A4%A/messages',
            '/messages', '/messages/last-received', '/status', '/logout',
        ]) {
            expect(readTokenAllows(token, 'GET', path)).toBe(false);
        }
        expect(readTokenAllows(token, 'GET', '/messages/ABC', '5511977776666')).toBe(false);
        expect(readTokenAllows(token, 'POST', '/chats/5511988887777/read')).toBe(false);
        expect(readTokenAllows(token, 'POST', '/messages/text')).toBe(false);
    });

    test('goes through without the service key and always reads its own chat', async () => {
        mutableEnv.serviceApiKey = KEY;
        const getMessage = spyOn(reader, 'getMessage').mockResolvedValue({} as never);
        spies.push(getMessage);
        const app = new Hono();
        app.use('*', authMiddleware);
        app.use('*', requireServiceKey(KEY));
        app.route('/', messagesReadRoute as never);
        const headers = { Authorization: `Bearer ${sign()}` };

        expect((await app.request('/messages/ABC', { headers })).status).toBe(200);
        expect(getMessage).toHaveBeenCalledWith(7, 'ABC', CHAT);
        expect((await app.request('/messages/ABC?chat=5511977776666', { headers })).status).toBe(403);
        expect((await app.request('/messages', { headers })).status).toBe(403);
        expect((await app.request('/messages/text', { method: 'POST', headers })).status).toBe(403);
        expect(getMessage).toHaveBeenCalledTimes(1);
    });
});
