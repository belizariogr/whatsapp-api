import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import JWT from 'jsonwebtoken';
import { env } from '../../../src/config/env.ts';
import {
    announceConversationChange, EVENTS_PATH, EVENTS_PROTOCOL, eventsWebSocket, upgradeEvents, type EventsSocketData,
} from '../../../src/modules/realtime.ts';

const sign = (claims: object, options: JWT.SignOptions = {}) => JWT.sign(claims, env.jwtSecretKey, options);
let server: Server<EventsSocketData>;

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch: (request, current) => {
            const answer = upgradeEvents(request, current);
            return answer === null ? new Response('app') : answer;
        },
        websocket: eventsWebSocket,
    });
});
afterAll(() => server.stop(true));

async function connect(protocols: string[]) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}${EVENTS_PATH}`, protocols);
    const received: string[] = [];
    const closed = Promise.withResolvers<number>();
    socket.addEventListener('message', ({ data }) => received.push(String(data)));
    socket.addEventListener('close', ({ code }) => closed.resolve(code));
    const opened = await new Promise<boolean>((resolve) => {
        socket.addEventListener('open', () => resolve(true));
        socket.addEventListener('error', () => resolve(false));
        socket.addEventListener('close', () => resolve(false));
    });
    return { socket, received, opened, closed: closed.promise };
}

describe('modules/realtime', () => {
    test('only the tenant of the token is told, without any content; a burst becomes two notices', async () => {
        const mine = await connect([EVENTS_PROTOCOL, sign({ id: 7 })]);
        const other = await connect([EVENTS_PROTOCOL, sign({ id: 8 })]);
        expect([mine.opened, other.opened, mine.socket.protocol]).toEqual([true, true, EVENTS_PROTOCOL]);
        for (let i = 0; i < 5; i++) announceConversationChange(7);
        await Bun.sleep(100);
        expect(mine.received).toEqual(['{"type":"conversations_changed"}']);
        await Bun.sleep(1100);
        expect(mine.received).toHaveLength(2);
        expect(other.received).toHaveLength(0);
        mine.socket.close();
        other.socket.close();
    });

    test('refuses a missing or invalid token and closes when the token expires', async () => {
        expect((await connect([EVENTS_PROTOCOL])).opened).toBe(false);
        expect((await connect([EVENTS_PROTOCOL, `${sign({ id: 7 })}x`])).opened).toBe(false);
        expect((await fetch(`http://127.0.0.1:${server.port}${EVENTS_PATH}`)).status).toBe(401);
        expect(await (await fetch(`http://127.0.0.1:${server.port}/status`)).text()).toBe('app');
        const short = await connect([EVENTS_PROTOCOL, sign({ id: 7 }, { expiresIn: 1 })]);
        expect(short.opened).toBe(true);
        expect(await short.closed).toBe(1008);
    });
});
