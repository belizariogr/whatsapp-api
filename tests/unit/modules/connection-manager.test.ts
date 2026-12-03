import { describe, expect, test } from 'bun:test';
import { Boom } from '@hapi/boom';
import { DisconnectReason, type UserFacingSocketConfig, type WASocket } from '@whiskeysockets/baileys';
import {
    WhatsAppConnectionManager,
    type ConnectionDeps,
} from '../../../src/modules/connection-manager.ts';

type Handler = (data: unknown) => unknown;

class FakeSocket {
    handlers = new Map<string, Handler[]>();
    ended = false;
    loggedOut = false;
    user: { id: string } | undefined;
    ev = {
        on: (event: string, handler: Handler) => {
            const list = this.handlers.get(event) ?? [];
            list.push(handler);
            this.handlers.set(event, list);
        },
    };

    end(): void {
        this.ended = true;
    }

    async logout(): Promise<void> {
        this.loggedOut = true;
    }

    async emit(event: string, data: unknown): Promise<void> {
        for (const handler of this.handlers.get(event) ?? []) await handler(data);
    }
}

const PHONE_JID = '5511999990000:1@s.whatsapp.net';

function setup() {
    const creds: { me?: { id: string }; registered?: boolean; accountSyncCounter?: number } = {};
    const sockets: FakeSocket[] = [];
    const socketConfigs: UserFacingSocketConfig[] = [];
    const receivedMessages: string[] = [];
    const sessionUpdates: Array<{ status?: string }> = [];
    const historyStarts: string[] = [];
    const syncGates: Array<() => boolean> = [];
    const historyResets: number[] = [];
    let versionGate: Promise<void> = Promise.resolve();
    let cleanups = 0;
    let failSessionWrites = 0;
    let sessionReadDelayMs = 0;
    let sessionWriteDelayMs = 0;

    const deps: Partial<ConnectionDeps> = {
        createSocket: (config) => {
            socketConfigs.push(config);
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket as unknown as WASocket;
        },
        fetchVersion: async () => {
            await versionGate;
            return { version: [2, 3000, 1] };
        },
        loadAuthState: (async () => ({
            state: { creds, keys: {} },
            saveCreds: async () => undefined,
        })) as unknown as ConnectionDeps['loadAuthState'],
        updateSessionState: async (_tenantId, data) => {
            if (sessionWriteDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, sessionWriteDelayMs));
            if (failSessionWrites > 0) {
                failSessionWrites--;
                throw new Error('db unavailable');
            }
            sessionUpdates.push({ status: data.status });
        },
        clearSessionAuth: async () => {
            cleanups++;
            delete creds.me;
            delete creds.registered;
            delete creds.accountSyncCounter;
        },
        getSession: async () => {
            if (sessionReadDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, sessionReadDelayMs));
            return null;
        },
        saveReceivedMessage: async (_tenantId, remoteJid) => {
            receivedMessages.push(remoteJid);
        },
        clearTenantStore: async () => undefined,
        registerMessageSync: ((_tenantId: number, _socket: unknown, isSessionCurrent: () => boolean) => {
            syncGates.push(isSessionCurrent);
        }) as unknown as ConnectionDeps['registerMessageSync'],
        historySync: {
            start: async (_tenantId: number, account: string) => {
                historyStarts.push(account);
            },
            getInfo: async () => ({ status: 'idle' }) as never,
            idleInfo: () => ({ status: 'idle' }) as never,
            reset: async (tenantId: number) => {
                historyResets.push(tenantId);
            },
        } as unknown as ConnectionDeps['historySync'],
    };

    const manager = new WhatsAppConnectionManager(deps);
    return {
        manager,
        creds,
        sockets,
        socketConfigs,
        receivedMessages,
        sessionUpdates,
        historyStarts,
        syncGates,
        historyResets,
        cleanupCount: () => cleanups,
        slowSessionWrites: (ms: number) => {
            sessionWriteDelayMs = ms;
        },
        slowSessionReads: (ms: number) => {
            sessionReadDelayMs = ms;
        },
        failNextSessionWrites: (count: number) => {
            failSessionWrites = count;
        },
        /** Holds the version fetch (the attempt stays before its socket) until the returned release. */
        holdVersion: () => {
            let release = () => undefined as void;
            versionGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            return () => {
                versionGate = Promise.resolve();
                release();
            };
        },
    };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

const closeWith = (statusCode: number) => ({
    connection: 'close',
    lastDisconnect: { error: new Boom('closed', { statusCode }), date: new Date() },
});

/** Connects a registered tenant and returns its open socket. */
async function connectRegistered(env: ReturnType<typeof setup>, tenantId: number): Promise<FakeSocket> {
    env.creds.me = { id: PHONE_JID };
    env.creds.accountSyncCounter = 1;
    const before = env.sockets.length;
    const pending = env.manager.connect(tenantId);
    await waitFor(() => env.sockets.length > before, 'new socket');
    const socket = env.sockets.at(-1)!;
    socket.user = { id: PHONE_JID };
    await socket.emit('connection.update', { connection: 'open' });
    await pending;
    expect(env.manager.hasActiveConnection(tenantId)).toBe(true);
    return socket;
}

describe('modules/connection-manager', () => {
    test('logout then a new QR pairing reconnects after Baileys asks for a restart', async () => {
        const env = setup();
        const tenantId = 1;
        const first = await connectRegistered(env, tenantId);

        await env.manager.logout(tenantId);
        expect(first.loggedOut).toBe(true);
        expect(env.cleanupCount()).toBe(1);
        expect(env.manager.getSocket(tenantId)).toBeNull();

        const login = env.manager.login(tenantId);
        await waitFor(() => env.sockets.length === 2, 'pairing socket');
        const pairing = env.sockets[1]!;
        await pairing.emit('connection.update', { qr: 'QR-1' });
        expect((await login).qrCode).toBe('QR-1');

        // the logged-out socket closes late: it must not affect the new pairing
        await first.emit('connection.update', closeWith(DisconnectReason.loggedOut));
        expect(env.manager.getSocket(tenantId)).toBe(pairing as unknown as WASocket);

        // the phone scans the QR: Baileys reports the new login, then closes with 515
        env.creds.me = { id: PHONE_JID };
        pairing.user = { id: PHONE_JID };
        await pairing.emit('connection.update', { isNewLogin: true });
        await pairing.emit('connection.update', closeWith(DisconnectReason.restartRequired));

        await waitFor(() => env.sockets.length === 3, 'restarted socket');
        expect(env.historyStarts).toEqual(['5511999990000']);
        const restarted = env.sockets[2]!;
        restarted.user = { id: PHONE_JID };
        env.creds.accountSyncCounter = 1;
        await restarted.emit('connection.update', { connection: 'open' });
        await waitFor(() => env.manager.hasActiveConnection(tenantId), 'connected');
    });

    test('a replaced socket is ignored but the new socket still handles its own restart', async () => {
        const env = setup();
        const tenantId = 2;
        const first = await connectRegistered(env, tenantId);

        await env.manager.disconnect(tenantId);
        expect(first.ended).toBe(true);

        const next = env.manager.connect(tenantId);
        await waitFor(() => env.sockets.length === 2, 'next socket');
        const current = env.sockets[1]!;

        // late events of the replaced socket change nothing
        await first.emit('connection.update', closeWith(DisconnectReason.connectionClosed));
        await first.emit('connection.update', { connection: 'open' });
        expect(env.manager.getSocket(tenantId)).toBe(current as unknown as WASocket);
        expect(env.manager.hasActiveConnection(tenantId)).toBe(false);

        // the current socket's own restart is still honoured
        await current.emit('connection.update', closeWith(DisconnectReason.restartRequired));
        await next;
        await waitFor(() => env.sockets.length === 3, 'socket after restart');
        const restarted = env.sockets[2]!;
        restarted.user = { id: PHONE_JID };
        await restarted.emit('connection.update', { connection: 'open' });
        await waitFor(() => env.manager.hasActiveConnection(tenantId), 'connected');
    });

    test('a logout during a pending login fails it at once; the next login gets a QR', async () => {
        const env = setup();
        const tenantId = 4;
        const first = env.manager.login(tenantId);
        await waitFor(() => env.sockets.length === 1, 'login socket');
        const started = Date.now();

        await env.manager.logout(tenantId);
        await expect(first).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
        expect(Date.now() - started).toBeLessThan(1000); // never the 60 s readiness timeout

        const second = env.manager.login(tenantId);
        await waitFor(() => env.sockets.length === 2, 'second login socket');
        await env.sockets[1]!.emit('connection.update', { qr: 'QR-2' });
        expect((await second).qrCode).toBe('QR-2');
    });

    test('a forced reconnect replaces a pending attempt instead of waiting for it', async () => {
        const env = setup();
        const tenantId = 5;
        env.creds.me = { id: PHONE_JID };
        const pending = env.manager.connect(tenantId);
        await waitFor(() => env.sockets.length === 1, 'first socket');

        const forced = env.manager.connect(tenantId, { force: true });
        await expect(pending).rejects.toBeInstanceOf(Error);
        await waitFor(() => env.sockets.length === 2, 'replacement socket');
        const replacement = env.sockets[1]!;
        replacement.user = { id: PHONE_JID };
        env.creds.accountSyncCounter = 1;
        await replacement.emit('connection.update', { connection: 'open' });
        await forced;
        expect(env.manager.hasActiveConnection(tenantId)).toBe(true);
    });

    test('connects as Windows Desktop asking for the full history', async () => {
        const env = setup();
        await connectRegistered(env, 30);
        const config = env.socketConfigs[0]!;
        // macOS Desktop is closed with 428 before the QR; other identities get no FULL history
        expect(config.browser?.slice(0, 2)).toEqual(['Windows', 'Desktop']);
        expect(config.syncFullHistory).toBe(true);
    });

    test("contacts' status updates are not saved as received messages", async () => {
        const env = setup();
        const socket = await connectRegistered(env, 31);
        const contact = '5511888880000@s.whatsapp.net';
        await socket.emit('messages.upsert', {
            type: 'notify',
            messages: [
                {
                    key: { remoteJid: 'status@broadcast', id: 'S1', participant: contact },
                    message: { conversation: 'story' },
                },
                { key: { remoteJid: contact, id: 'M1' }, message: { conversation: 'oi' } },
            ],
        });
        expect(env.receivedMessages).toEqual([contact]);
    });

    test('a logged-out session stops feeding the message store', async () => {
        const env = setup();
        const tenantId = 6;
        await connectRegistered(env, tenantId);
        expect(env.syncGates[0]!()).toBe(true);
        await env.manager.logout(tenantId);
        expect(env.syncGates[0]!()).toBe(false);
    });

    test('a drop during the initial sync schedules a reconnect and disarms the fallback', async () => {
        const env = setup();
        const tenantId = 7;
        env.creds.me = { id: PHONE_JID };
        env.creds.accountSyncCounter = 0; // history still syncing: the socket stays "connecting"
        const pending = env.manager.connect(tenantId);
        await waitFor(() => env.sockets.length === 1, 'socket');
        const socket = env.sockets[0]!;
        socket.user = { id: PHONE_JID };
        await socket.emit('connection.update', { connection: 'open' });
        await pending;

        await socket.emit('connection.update', closeWith(DisconnectReason.connectionLost));
        const conn = (env.manager as unknown as { connections: Map<number, { reconnectTimer: unknown; connectionStatus: string }> })
            .connections.get(tenantId)!;
        expect(conn.connectionStatus).toBe('disconnected');
        expect(conn.reconnectTimer).not.toBeNull();
        // the closed socket's late completion signal changes nothing
        await socket.emit('messaging-history.status', { status: 'complete' });
        expect(env.manager.hasActiveConnection(tenantId)).toBe(false);
        await env.manager.disconnect(tenantId); // stops the reconnect timer
    });

    test('a login after a logout never joins the attempt that was still loading', async () => {
        const env = setup();
        const tenantId = 8;
        const release = env.holdVersion();
        const stale = env.manager.login(tenantId);
        await new Promise((resolve) => setTimeout(resolve, 10)); // attempt waits for the version
        await env.manager.logout(tenantId);

        const fresh = env.manager.login(tenantId);
        release();
        await expect(stale).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
        await waitFor(() => env.sockets.length === 1, 'socket of the new login');
        await env.sockets[0]!.emit('connection.update', { qr: 'QR-NEW' });
        expect((await fresh).qrCode).toBe('QR-NEW');
    });

    type ConnState = { reconnectTimer: unknown; reconnectAttempts: number; connecting: boolean; connectionStatus: string; replacedElsewhere: boolean };
    const connState = (env: ReturnType<typeof setup>, tenantId: number) =>
        (env.manager as unknown as { connections: Map<number, ConnState> }).connections.get(tenantId)!;

    test('transient drops back off; a replaced connection (440) is not fought; 500 never wipes', async () => {
        const env = setup();
        const tenantId = 9;
        const socket = await connectRegistered(env, tenantId);
        await socket.emit('connection.update', closeWith(DisconnectReason.connectionLost));
        expect(connState(env, tenantId).reconnectAttempts).toBe(1);
        expect(connState(env, tenantId).reconnectTimer).not.toBeNull();
        await env.manager.disconnect(tenantId);

        const replaced = await connectRegistered(env, tenantId);
        await replaced.emit('connection.update', closeWith(DisconnectReason.connectionReplaced));
        expect(connState(env, tenantId).reconnectTimer).toBeNull();

        const bad = await connectRegistered(env, tenantId);
        expect(connState(env, tenantId).reconnectAttempts).toBe(0); // reset once connected
        await bad.emit('connection.update', closeWith(DisconnectReason.badSession));
        expect(env.cleanupCount()).toBe(0); // stored messages and credentials kept
        expect(connState(env, tenantId).reconnectTimer).not.toBeNull();
        await env.manager.disconnect(tenantId);
    });

    test('passive reconnects respect the backoff timer and a 440 takeover', async () => {
        const env = setup();
        const tenantId = 12;
        const socket = await connectRegistered(env, tenantId);
        await socket.emit('connection.update', closeWith(DisconnectReason.connectionLost));
        const count = env.sockets.length;
        env.manager.reconnectInBackground(tenantId); // a retry is already scheduled
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(env.sockets.length).toBe(count);
        await env.manager.disconnect(tenantId);

        const taken = await connectRegistered(env, tenantId);
        await taken.emit('connection.update', closeWith(DisconnectReason.connectionReplaced));
        const afterTakeover = env.sockets.length;
        env.manager.reconnectInBackground(tenantId);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(env.sockets.length).toBe(afterTakeover); // polling never takes the session back

        // an explicit action does reconnect (and connecting clears the takeover flag)
        const explicit = env.manager.connect(tenantId, { force: true });
        await waitFor(() => env.sockets.length === afterTakeover + 1, 'explicit socket');
        const fresh = env.sockets.at(-1)!;
        fresh.user = { id: PHONE_JID };
        await fresh.emit('connection.update', { connection: 'open' });
        await explicit;
        expect(connState(env, tenantId).replacedElsewhere).toBe(false);
    });

    test('a failing session write at the start of an attempt does not leave it "connecting"', async () => {
        const env = setup();
        const tenantId = 13;
        env.creds.me = { id: PHONE_JID };
        env.failNextSessionWrites(2); // the first write and the one in the error path
        await expect(env.manager.connect(tenantId)).rejects.toThrow('db unavailable');
        expect(connState(env, tenantId).connecting).toBe(false);
    });

    test('a restart (515) before the attempt was ready starts a new attempt', async () => {
        const env = setup();
        const tenantId = 14;
        env.creds.me = { id: PHONE_JID };
        const first = env.manager.connect(tenantId);
        await waitFor(() => env.sockets.length === 1, 'socket');
        env.slowSessionReads(30); // readiness is still resolving when the restart is scheduled
        await env.sockets[0]!.emit('connection.update', closeWith(DisconnectReason.restartRequired));
        await first;
        env.slowSessionReads(0);
        await waitFor(() => env.sockets.length === 2, 'restarted socket');
        const restarted = env.sockets[1]!;
        restarted.user = { id: PHONE_JID };
        env.creds.accountSyncCounter = 1;
        await restarted.emit('connection.update', { connection: 'open' });
        await waitFor(() => env.manager.hasActiveConnection(tenantId), 'connected');
    });

    test('an invalidated session leaves no retry state to the next pairing', async () => {
        const env = setup();
        const tenantId = 15;
        const socket = await connectRegistered(env, tenantId);
        await socket.emit('connection.update', closeWith(DisconnectReason.connectionLost));
        await env.manager.disconnect(tenantId);
        const next = await connectRegistered(env, tenantId);
        await next.emit('connection.update', closeWith(DisconnectReason.connectionReplaced));
        // before reaching "connected" again, the session is removed on the phone (401)
        const again = env.manager.connect(tenantId, { force: true });
        await waitFor(() => env.sockets.length === 3, 'third socket');
        connState(env, tenantId).reconnectAttempts = 7; // a long run of transient drops
        await env.sockets[2]!.emit('connection.update', closeWith(DisconnectReason.loggedOut));
        await again.catch(() => undefined);
        const state = connState(env, tenantId);
        expect(state.reconnectAttempts).toBe(0);
        expect(state.replacedElsewhere).toBe(false);
    });

    test('a poll while the close is being saved never takes a replaced session back', async () => {
        const env = setup();
        const tenantId = 16;
        const socket = await connectRegistered(env, tenantId);
        env.slowSessionWrites(30);
        const closing = socket.emit('connection.update', closeWith(DisconnectReason.connectionReplaced));
        await new Promise((resolve) => setTimeout(resolve, 5)); // the close handler is saving
        env.manager.reconnectInBackground(tenantId);
        await closing;
        env.slowSessionWrites(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(env.sockets).toHaveLength(1);
    });

    test('a poll right after a 515 close leaves the scheduled restart alone', async () => {
        const env = setup();
        const tenantId = 17;
        const socket = await connectRegistered(env, tenantId);
        env.slowSessionWrites(20);
        const closing = socket.emit('connection.update', closeWith(DisconnectReason.restartRequired));
        await Promise.resolve();
        env.manager.reconnectInBackground(tenantId); // before the restart callback ran
        expect(connState(env, tenantId).connecting).toBe(false);
        await closing;
        env.slowSessionWrites(0);
        await waitFor(() => env.sockets.length === 2, 'restarted socket');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(env.sockets).toHaveLength(2); // exactly one restart
    });

    test('a transient close before readiness lets the backoff retry start a new attempt', async () => {
        const env = setup();
        const tenantId = 18;
        env.creds.me = { id: PHONE_JID };
        const pending = env.manager.connect(tenantId);
        await waitFor(() => env.sockets.length === 1, 'socket');
        env.slowSessionWrites(30); // the close handler's session write is slow
        const closing = env.sockets[0]!.emit('connection.update', closeWith(DisconnectReason.connectionLost));
        await Promise.resolve();
        const promises = (env.manager as unknown as { connectPromises: Map<number, unknown> }).connectPromises;
        expect(promises.has(tenantId)).toBe(false); // a retry firing now would not join the old attempt
        expect(connState(env, tenantId).reconnectTimer).not.toBeNull();
        await closing;
        env.slowSessionWrites(0);
        await pending.catch(() => undefined);
        await env.manager.disconnect(tenantId);
    });

    test('logout during a pending attempt leaves the tenant idle', async () => {
        const env = setup();
        const tenantId = 10;
        const pending = env.manager.login(tenantId);
        await waitFor(() => env.sockets.length === 1, 'socket');
        await env.manager.logout(tenantId);
        await pending.catch(() => undefined);
        expect(connState(env, tenantId).connecting).toBe(false);
        expect((await env.manager.getConnectionInfo(tenantId)).connectionStatus).toBe('disconnected');
    });

    test('unregistering a tenant during a pending login never opens a socket', async () => {
        const env = setup();
        const tenantId = 11;
        const release = env.holdVersion();
        const pending = env.manager.login(tenantId);
        await new Promise((resolve) => setTimeout(resolve, 10)); // attempt waits for the version
        await env.manager.removeTenant(tenantId);
        release();
        await expect(pending).rejects.toMatchObject({ code: 'NOT_LOGGED_IN' });
        expect(env.sockets).toHaveLength(0);
        expect(env.historyResets).toEqual([tenantId]); // no sync progress left behind
    });

    test('a logged-out socket cannot mark the tenant connected', async () => {
        const env = setup();
        const tenantId = 3;
        const first = await connectRegistered(env, tenantId);
        await env.manager.logout(tenantId);
        const updatesBefore = env.sessionUpdates.length;

        await first.emit('messaging-history.status', { status: 'complete' });
        await first.emit('connection.update', { connection: 'open' });

        expect(env.manager.hasActiveConnection(tenantId)).toBe(false);
        expect(env.sessionUpdates.slice(updatesBefore)).toEqual([]);
    });
});
