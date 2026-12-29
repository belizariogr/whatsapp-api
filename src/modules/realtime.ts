import type { Server, ServerWebSocket } from 'bun';
import Token from '../core/services/token.ts';

/**
 * `GET /events` (WebSocket): tells the browsers of a tenant that some individual conversation
 * changed. The notice carries no phone, name or text, so the tenant JWT is enough; the content is
 * still read through the backend, which checks the user's permission.
 */
export const EVENTS_PATH = '/events';
/** Browsers cannot set headers on a WebSocket: they send `[EVENTS_PROTOCOL, <jwt>]` as subprotocols. */
export const EVENTS_PROTOCOL = 'whatsapp-events';

/** Bursts (receipts, several messages) become one notice per window; the first one goes at once. */
const WINDOW_MS = 1000;
/** Pings go out before the 100 s idle limit of the proxy in front of this API. */
const IDLE_TIMEOUT_S = 60;
const MAX_TIMER_MS = 2 ** 31 - 1;
const NOTICE = JSON.stringify({ type: 'conversations_changed' });

export interface EventsSocketData {
    tenantId: number;
    /** JWT expiration in ms: the socket does not outlive the token. */
    expiresAt: number | null;
    timer?: ReturnType<typeof setTimeout>;
}

const sockets = new Map<number, Set<ServerWebSocket<EventsSocketData>>>();
const windows = new Map<number, { pending: boolean }>();

function deliver(tenantId: number): void {
    for (const socket of sockets.get(tenantId) ?? []) socket.send(NOTICE);
}

export function announceConversationChange(tenantId: number): void {
    if (!sockets.has(tenantId)) return;
    const open = windows.get(tenantId);
    if (open) {
        open.pending = true;
        return;
    }
    const current = { pending: false };
    windows.set(tenantId, current);
    deliver(tenantId);
    setTimeout(() => {
        windows.delete(tenantId);
        if (current.pending) announceConversationChange(tenantId);
    }, WINDOW_MS);
}

/** Answers the upgrade of `/events`; `null` for every other request. */
export function upgradeEvents(request: Request, server: Server<EventsSocketData>): Response | undefined | null {
    if (new URL(request.url).pathname !== EVENTS_PATH) return null;
    const [protocol, token = ''] = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map((item) => item.trim());
    const payload = protocol === EVENTS_PROTOCOL && Token.verify(token);
    if (!payload || !payload.id) return new Response('Unauthorized', { status: 401 });
    const data: EventsSocketData = { tenantId: payload.id, expiresAt: payload.exp ? payload.exp * 1000 : null };
    return server.upgrade(request, { data, headers: { 'Sec-WebSocket-Protocol': EVENTS_PROTOCOL } })
        ? undefined
        : new Response('WebSocket upgrade required', { status: 426 });
}

export const eventsWebSocket = {
    data: {} as EventsSocketData,
    idleTimeout: IDLE_TIMEOUT_S,
    maxPayloadLength: 1024,
    open(socket: ServerWebSocket<EventsSocketData>) {
        const { tenantId, expiresAt } = socket.data;
        const group = sockets.get(tenantId) ?? new Set();
        sockets.set(tenantId, group.add(socket));
        if (expiresAt) {
            socket.data.timer = setTimeout(() => socket.close(1008, 'Token expired'), Math.min(expiresAt - Date.now(), MAX_TIMER_MS));
        }
    },
    message() {
        // server → browser only
    },
    close(socket: ServerWebSocket<EventsSocketData>) {
        const { tenantId, timer } = socket.data;
        clearTimeout(timer);
        const group = sockets.get(tenantId);
        group?.delete(socket);
        if (!group?.size) sockets.delete(tenantId);
    },
};
