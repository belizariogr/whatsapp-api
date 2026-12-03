import '../utils/libsignal-logs.ts';
import makeWASocket, {
    Browsers,
    DisconnectReason,
    fetchLatestWaWebVersion,
    isJidStatusBroadcast,
    type UserFacingSocketConfig,
    type WASocket,
    type WAMessage,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import { parseReceivedMessage } from '../utils/message-content.ts';
import { toAccountId } from '../utils/phone.ts';
import { useDatabaseAuthState, hasAuthenticatedCreds } from './auth-state.ts';
import {
    updateSessionState,
    clearSessionAuth,
    saveReceivedMessage,
    getSession,
} from './session-repository.ts';
import type { ConnectionInfo, LoginStatus, SocketConnectionStatus } from './types.ts';
import { resolveLoginStatus } from './login-status.ts';
import { clearTenantStore, registerMessageSync } from './message-sync.ts';
import { SessionGuard } from './session-guard.ts';
import { historySyncTracker } from './history-sync.ts';
import {
    TenantAlreadyLoggedInError,
    WhatsAppNotConnectedError,
    WhatsAppNotLoggedInError,
    WhatsAppQrPendingError,
} from './types.ts';

interface TenantConnection {
    socket: WASocket | null;
    loginStatus: LoginStatus;
    connectionStatus: SocketConnectionStatus;
    qrCode: string | null;
    phoneNumber: string | null;
    connecting: boolean;
    reconnectTimer: ReturnType<typeof setTimeout> | null;
    /** Consecutive automatic reconnects without reaching "connected" (backoff). */
    reconnectAttempts: number;
    /** Closed with 440: another client uses these credentials; passive reads do not reconnect. */
    replacedElsewhere: boolean;
    /** A 515 restart is scheduled (the restart itself opens the next socket). */
    restartPending: boolean;
}

/** External collaborators of the manager (replaced by fakes in unit tests). */
export interface ConnectionDeps {
    createSocket: (config: UserFacingSocketConfig) => WASocket;
    fetchVersion: () => Promise<{ version: [number, number, number] }>;
    loadAuthState: typeof useDatabaseAuthState;
    updateSessionState: typeof updateSessionState;
    clearSessionAuth: typeof clearSessionAuth;
    getSession: typeof getSession;
    saveReceivedMessage: typeof saveReceivedMessage;
    clearTenantStore: typeof clearTenantStore;
    registerMessageSync: typeof registerMessageSync;
    historySync: Pick<typeof historySyncTracker, 'start' | 'getInfo' | 'idleInfo' | 'reset'>;
}

const defaultDeps: ConnectionDeps = {
    createSocket: (config) => makeWASocket(config),
    // Asks WhatsApp itself: the revision in Baileys' repository may lag and be refused (405).
    fetchVersion: fetchLatestWaWebVersion,
    loadAuthState: useDatabaseAuthState,
    updateSessionState,
    clearSessionAuth,
    getSession,
    saveReceivedMessage,
    clearTenantStore,
    registerMessageSync,
    historySync: historySyncTracker,
};

const CONNECT_READY_TIMEOUT_MS = 60_000;
const RECONNECT_DELAY_MS = 3_000;
const RECONNECT_MAX_DELAY_MS = 5 * 60_000;
const CLEANUP_RETRY_MS = 5_000;
const CLEANUP_RETRY_MAX_MS = 5 * 60_000;
/** Fallback se o Baileys não sinalizar fim da sincronização (histórico grande). */
const SYNC_COMPLETE_FALLBACK_MS = 120_000;
const MESSAGE_CONNECT_TIMEOUT_MS = SYNC_COMPLETE_FALLBACK_MS + CONNECT_READY_TIMEOUT_MS;

/** Suprime logs verbosos do Baileys (pino info) no console da API. */
const baileysLogger = {
    level: 'silent',
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => baileysLogger,
};

export class WhatsAppConnectionManager {
    private connections = new Map<number, TenantConnection>();
    private connectPromises = new Map<number, Promise<ConnectionInfo>>();
    /**
     * Sockets closed on purpose (replaced, disconnected, logged out). Their events — including
     * the close they emit later — are ignored. Tracked per socket so the state never leaks into
     * the tenant's next socket.
     */
    private retiredSockets = new WeakSet<WASocket>();
    /** Ends the connection attempt that owns a socket (rejects its pending readiness). */
    private attemptCancellers = new WeakMap<WASocket, () => void>();
    private readonly deps: ConnectionDeps;

    constructor(deps: Partial<ConnectionDeps> = {}) {
        this.deps = { ...defaultDeps, ...deps };
    }

    /** Detaches the tenant's socket and closes it; its late events are ignored. */
    private retireSocket(conn: TenantConnection): WASocket | null {
        const socket = conn.socket;
        conn.socket = null;
        if (socket) {
            this.retiredSockets.add(socket);
            this.attemptCancellers.get(socket)?.();
        }
        return socket;
    }

    private endSocket(conn: TenantConnection): void {
        this.retireSocket(conn)?.end(undefined);
    }

    private getOrCreate(tenantId: number): TenantConnection {
        let conn = this.connections.get(tenantId);
        if (!conn) {
            conn = {
                socket: null,
                loginStatus: 'logged_out',
                connectionStatus: 'disconnected',
                qrCode: null,
                phoneNumber: null,
                connecting: false,
                reconnectTimer: null,
                reconnectAttempts: 0,
                replacedElsewhere: false,
                restartPending: false,
            };
            this.connections.set(tenantId, conn);
        }
        return conn;
    }

    private async persistSession(
        tenantId: number,
        conn: TenantConnection,
        extras?: {
            phone_number?: string | null;
            qr_code?: string | null;
            connected?: boolean;
        },
    ): Promise<void> {
        await this.deps.updateSessionState(tenantId, {
            status: conn.loginStatus,
            phone_number: extras?.phone_number,
            qr_code: extras?.qr_code,
            last_connected_at: extras?.connected ? new Date() : undefined,
        });
    }

    private async invalidateSession(tenantId: number, conn: TenantConnection): Promise<void> {
        this.markCleanupPending(tenantId);
        this.clearReconnectTimer(conn);
        this.endSocket(conn);
        conn.loginStatus = 'logged_out';
        conn.connectionStatus = 'disconnected';
        conn.qrCode = null;
        conn.phoneNumber = null;
        conn.connecting = false;
        // the next pairing starts with a fresh retry state
        conn.reconnectAttempts = 0;
        conn.replacedElsewhere = false;
        // runs inside Baileys event handlers: never throw — keep retrying in the background
        await this.cleanupInBackground(tenantId);
    }

    /**
     * Tenant cleanups (credentials + message store) that have not completed yet. The entry is
     * created BEFORE the first attempt, so a login always waits for (or retries) it.
     */
    private cleanups = new Map<
        number,
        { attempt: number; running: Promise<void> | null; timer: ReturnType<typeof setTimeout> | null }
    >();

    /** Stored data first: if the process stops halfway, no old conversation survives a re-pair. */
    private async runCleanup(tenantId: number): Promise<void> {
        await this.deps.clearTenantStore(tenantId);
        await this.deps.clearSessionAuth(tenantId);
    }

    /** One cleanup attempt shared by every caller; on failure the next retry is scheduled. */
    private attemptCleanup(tenantId: number): Promise<void> {
        let state = this.cleanups.get(tenantId);
        if (!state) {
            state = { attempt: 0, running: null, timer: null };
            this.cleanups.set(tenantId, state);
        }
        if (state.running) return state.running;
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        const current = state;
        current.running = this.runCleanup(tenantId)
            .then(() => {
                this.cleanups.delete(tenantId);
            })
            .catch((error) => {
                console.error(
                    `[connection] tenant ${tenantId} cleanup failed (attempt ${current.attempt + 1}):`,
                    error,
                );
                const delay = Math.min(CLEANUP_RETRY_MS * 2 ** current.attempt, CLEANUP_RETRY_MAX_MS);
                current.attempt++;
                current.timer = setTimeout(() => {
                    void this.attemptCleanup(tenantId).catch(() => undefined);
                }, delay);
                current.timer.unref?.();
                throw error;
            })
            .finally(() => {
                current.running = null;
            });
        return current.running;
    }

    /** Connection attempts started before a logout / invalidation must never complete. */
    private readonly guard = new SessionGuard();

    private markCleanupPending(tenantId: number): void {
        this.guard.revoke(tenantId);
        // an attempt still loading credentials fails on its own; nobody may join it any more
        this.connectPromises.delete(tenantId);
        if (!this.cleanups.has(tenantId)) {
            this.cleanups.set(tenantId, { attempt: 0, running: null, timer: null });
        }
    }

    /** Never throws: failures are retried with backoff until the cleanup succeeds. */
    private async cleanupInBackground(tenantId: number): Promise<void> {
        await this.attemptCleanup(tenantId).catch(() => undefined);
    }

    /** A new pairing must never see the previous account's data: finish a pending cleanup first. */
    private async ensureCleanedUp(tenantId: number): Promise<void> {
        if (!this.cleanups.has(tenantId)) return;
        await this.attemptCleanup(tenantId); // throws if it still fails (retries stay scheduled)
    }

    private async resetFailedQrLogin(tenantId: number, conn: TenantConnection): Promise<void> {
        await this.invalidateSession(tenantId, conn);
    }

    private isFailedQrLogin(status: LoginStatus, connectionStatus: SocketConnectionStatus): boolean {
        return status === 'qr_pending' && connectionStatus === 'disconnected';
    }

    private isInvalidSessionDisconnect(statusCode: number | undefined): boolean {
        if (statusCode === undefined) return false;
        return (
            // 500 (badSession) is NOT here: Baileys also uses it for generic socket/stream errors,
            // and invalidating wipes the stored messages — a really bad session ends in 401 later
            statusCode === DisconnectReason.loggedOut ||
            statusCode === DisconnectReason.forbidden
        );
    }

    async connect(tenantId: number, options?: { force?: boolean }): Promise<ConnectionInfo> {
        // logout / cleanup in progress: never reopen a session that is being removed
        if (this.cleanups.has(tenantId)) throw new WhatsAppNotLoggedInError();
        const conn = this.getOrCreate(tenantId);

        if (
            !options?.force &&
            conn.socket &&
            (conn.connectionStatus === 'connected' || conn.connectionStatus === 'connecting')
        ) {
            return this.getConnectionInfo(tenantId);
        }

        if (
            options?.force &&
            conn.socket &&
            conn.connectionStatus !== 'connected'
        ) {
            // the attempt that owned the socket is cancelled: start a new one below
            this.endSocket(conn);
            this.connectPromises.delete(tenantId);
            conn.connectionStatus = 'disconnected';
        }

        const inFlight = this.connectPromises.get(tenantId);
        if (inFlight) {
            return inFlight;
        }

        const promise = this.startConnect(tenantId);
        this.connectPromises.set(tenantId, promise);

        try {
            return await promise;
        } finally {
            if (this.connectPromises.get(tenantId) === promise) this.connectPromises.delete(tenantId);
        }
    }

    async login(tenantId: number): Promise<{ qrCode: string }> {
        // a pending cleanup is still removing the previous session: finish it first
        await this.ensureCleanedUp(tenantId);
        const { state } = await this.deps.loadAuthState(tenantId);
        if (hasAuthenticatedCreds(state.creds)) {
            throw new TenantAlreadyLoggedInError();
        }

        await this.connect(tenantId);
        const qrCode = this.getOrCreate(tenantId).qrCode;
        if (!qrCode) {
            throw new Error('Failed to generate WhatsApp QR code');
        }

        return { qrCode };
    }

    private clearReconnectTimer(conn: TenantConnection): void {
        if (conn.reconnectTimer) {
            clearTimeout(conn.reconnectTimer);
            conn.reconnectTimer = null;
        }
    }

    private scheduleReconnect(tenantId: number, conn: TenantConnection): void {
        this.clearReconnectTimer(conn);
        // backoff while WhatsApp stays unreachable; reset once the tenant is connected again
        const delay = Math.min(RECONNECT_DELAY_MS * 2 ** conn.reconnectAttempts, RECONNECT_MAX_DELAY_MS);
        conn.reconnectAttempts++;
        conn.reconnectTimer = setTimeout(() => {
            conn.reconnectTimer = null;
            this.connect(tenantId).catch(() => undefined);
        }, delay);
    }

    private async startConnect(tenantId: number): Promise<ConnectionInfo> {
        const conn = this.getOrCreate(tenantId);
        const generation = this.guard.current(tenantId);
        const assertCurrent = () => {
            if (!this.guard.isCurrent(tenantId, generation)) throw new WhatsAppNotLoggedInError();
        };
        let attemptSocket: WASocket | null = null;
        /** Logged out, invalidated or replaced: the attempt no longer owns the tenant's state. */
        const superseded = () =>
            !this.guard.isCurrent(tenantId, generation) ||
            (attemptSocket !== null && this.retiredSockets.has(attemptSocket));

        conn.connecting = true;
        this.clearReconnectTimer(conn);
        // the previous socket (and its attempt) is retired before anything is awaited
        this.endSocket(conn);
        conn.connectionStatus = 'connecting';

        try {
            // inside the try: a failing write still clears `connecting` (finally)
            await this.persistSession(tenantId, conn);

            const { state, saveCreds } = await this.deps.loadAuthState(tenantId);
            const wasRegistered = hasAuthenticatedCreds(state.creds);
            const { version } = await this.deps.fetchVersion();
            // logged out while loading: never open a socket with the old credentials
            assertCurrent();

            let resolveReady: ((info: ConnectionInfo) => void) | null = null;
            let rejectReady: ((error: Error) => void) | null = null;
            let readyResolved = false;

            let syncCompleteTimer: ReturnType<typeof setTimeout> | null = null;

            const clearSyncTimer = () => {
                if (!syncCompleteTimer) return;
                clearTimeout(syncCompleteTimer);
                syncCompleteTimer = null;
            };

            /** Events of a socket that was replaced, or belongs to a removed session, are ignored. */
            const isActive = () =>
                this.guard.isCurrent(tenantId, generation) &&
                !this.retiredSockets.has(socket) &&
                conn.socket === socket; // a socket that closed by itself no longer owns the tenant

            const markConnected = async () => {
                if (!isActive() || conn.connectionStatus === 'connected') return;
                clearSyncTimer();
                conn.loginStatus = 'logged_in';
                conn.connectionStatus = 'connected';
                conn.reconnectAttempts = 0;
                conn.replacedElsewhere = false;
                conn.qrCode = null;
                const userJid = socket.user?.id ?? null;
                conn.phoneNumber = userJid ? userJid.split(':')[0] ?? userJid : null;
                await this.persistSession(tenantId, conn, {
                    phone_number: conn.phoneNumber,
                    qr_code: null,
                    connected: true,
                });
            };

            const markReady = async () => {
                if (readyResolved) return;
                readyResolved = true;
                clearTimeout(timeout);
                resolveReady?.(await this.getConnectionInfo(tenantId));
            };

            const readyPromise = new Promise<ConnectionInfo>((resolve, reject) => {
                resolveReady = resolve;
                rejectReady = reject;
            });

            const timeout = setTimeout(() => {
                if (readyResolved) return;
                readyResolved = true;
                rejectReady?.(
                    new Error('Timeout waiting for QR code or WhatsApp connection'),
                );
            }, CONNECT_READY_TIMEOUT_MS);

            const socket = this.deps.createSocket({
                version,
                auth: state,
                logger: baileysLogger,
                // Desktop identity: WhatsApp only sends the FULL history to desktop clients.
                // Not macOS: the server closes its Desktop identity with 428 before the QR
                // (WhiskeySockets/Baileys#2880).
                browser: Browsers.windows('Desktop'),
                printQRInTerminal: false,
                generateHighQualityLinkPreview: true,
                // Request the full message history at pairing time and keep every chunk
                // (Baileys skips FULL history chunks by default).
                syncFullHistory: true,
                shouldSyncHistoryMessage: () => true,
                markOnlineOnConnect: false,
            });

            conn.socket = socket;
            attemptSocket = socket;
            // retired before it was ready (logout, invalidation, replacement): fail fast
            this.attemptCancellers.set(socket, () => {
                clearSyncTimer();
                if (readyResolved) return;
                readyResolved = true;
                clearTimeout(timeout);
                rejectReady?.(
                    this.guard.isCurrent(tenantId, generation)
                        ? new WhatsAppNotConnectedError('Connection attempt was replaced')
                        : new WhatsAppNotLoggedInError(),
                );
            });
            // a logged-out session's late events never reach the store (the wipe runs meanwhile)
            this.deps.registerMessageSync(tenantId, socket, () => this.guard.isCurrent(tenantId, generation));
            conn.connectionStatus = 'connecting';
            conn.qrCode = null;

            socket.ev.on('creds.update', async (update) => {
                if (!this.guard.isCurrent(tenantId, generation)) {
                    socket.end(undefined); // stale socket of a removed session: never persist its creds
                    return;
                }
                if (this.retiredSockets.has(socket)) return;
                await saveCreds();
                if (
                    conn.connectionStatus === 'connecting' &&
                    typeof update.accountSyncCounter === 'number' &&
                    update.accountSyncCounter > 0
                ) {
                    await markConnected();
                }
            });

            socket.ev.on('connection.update', async (update) => {
                const { connection, lastDisconnect, qr, isNewLogin } = update;
                if (!isActive()) {
                    if (connection === 'close') clearSyncTimer();
                    return;
                }

                if (isNewLogin) {
                    conn.loginStatus = 'logged_in';
                    conn.connectionStatus = 'connecting';
                    conn.qrCode = null;
                    await this.persistSession(tenantId, conn, { qr_code: null });
                    // Fresh pairing: the phone will now send the message history.
                    const account = toAccountId(state.creds.me?.id ?? socket.user?.id);
                    await this.deps.historySync.start(tenantId, account).catch((error) => {
                        console.error(`[history-sync] tenant ${tenantId} start failed:`, error);
                    });
                }

                if (connection === 'connecting') {
                    conn.connectionStatus = 'connecting';
                    await this.persistSession(tenantId, conn);
                }

                if (qr) {
                    if (wasRegistered) {
                        clearSyncTimer();
                        await this.invalidateSession(tenantId, conn);
                        await markReady();
                        return;
                    }

                    conn.qrCode = qr;
                    conn.loginStatus = 'qr_pending';
                    conn.connectionStatus = 'connecting';
                    await this.persistSession(tenantId, conn, { qr_code: qr });
                    await markReady();
                }

                if (connection === 'open') {
                    conn.qrCode = null;
                    const userJid = socket.user?.id ?? null;
                    conn.phoneNumber = userJid ? userJid.split(':')[0] ?? userJid : null;

                    if ((state.creds.accountSyncCounter || 0) > 0) {
                        await markConnected();
                    } else {
                        conn.loginStatus = 'logged_in';
                        conn.connectionStatus = 'connecting';
                        await this.persistSession(tenantId, conn, {
                            phone_number: conn.phoneNumber,
                            qr_code: null,
                        });
                        clearSyncTimer();
                        // the socket may have closed while the session was being saved
                        if (isActive()) {
                            syncCompleteTimer = setTimeout(() => {
                                void markConnected();
                            }, SYNC_COMPLETE_FALLBACK_MS);
                        }
                    }

                    await markReady();
                }

                if (connection === 'close') {
                    const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
                    const invalidSession = this.isInvalidSessionDisconnect(statusCode);
                    const restartRequired = statusCode === DisconnectReason.restartRequired;
                    const qrLogin = conn.loginStatus === 'qr_pending' || conn.qrCode !== null;

                    clearSyncTimer(); // the fallback belongs to this socket only
                    conn.socket = null;
                    conn.connecting = false;

                    if (invalidSession) {
                        await this.invalidateSession(tenantId, conn);
                    } else if (restartRequired) {
                        conn.connectionStatus = 'connecting';
                        conn.qrCode = null;
                        // the restart must start a NEW attempt, not join this one (still resolving);
                        // this socket is active, so any pending entry is its own attempt
                        this.connectPromises.delete(tenantId);
                        conn.restartPending = true; // passive reads leave the restart to this
                        setImmediate(() => {
                            conn.restartPending = false;
                            this.connect(tenantId).catch(() => undefined);
                        });
                        await this.persistSession(tenantId, conn, { qr_code: null });
                    } else if (qrLogin) {
                        // QR expired or the pairing failed: the login starts over
                        await this.resetFailedQrLogin(tenantId, conn);
                    } else {
                        // transient close (also while the initial sync is still running): a linked
                        // session reconnects; credentials saved by a pairing in this attempt count
                        const registered = wasRegistered || hasAuthenticatedCreds(state.creds);
                        conn.loginStatus = registered ? 'logged_in' : 'logged_out';
                        conn.connectionStatus = 'disconnected';
                        conn.qrCode = null;

                        // decided BEFORE any await: a read polling meanwhile must already see the
                        // takeover flag / the scheduled retry (and not reconnect on its own)
                        // 440: another client took over these credentials — do not fight it
                        if (statusCode === DisconnectReason.connectionReplaced) {
                            // only an explicit action (send, mark read, status check) reconnects
                            conn.replacedElsewhere = true;
                        } else if (registered) {
                            // the retry must start a NEW attempt, never join this one
                            this.connectPromises.delete(tenantId);
                            this.scheduleReconnect(tenantId, conn);
                        }
                        await this.persistSession(tenantId, conn, { qr_code: null });
                    }

                    if (!readyResolved) {
                        await markReady();
                    }
                }
            });

            socket.ev.on('messaging-history.status', async ({ status }) => {
                // markConnected ignores sockets that are no longer active
                if (status === 'complete' || status === 'paused') {
                    await markConnected();
                }
            });

            socket.ev.on('messages.upsert', async ({ messages, type }) => {
                if (type !== 'notify' || !isActive()) return;
                for (const msg of messages) {
                    await this.handleIncomingMessage(tenantId, msg);
                }
            });

            return await readyPromise;
        } catch (error) {
            // whoever retired the attempt (logout, a newer attempt) owns the state now
            if (superseded()) throw error;
            conn.connecting = false;
            conn.connectionStatus = 'disconnected';
            if (conn.loginStatus === 'qr_pending') {
                await this.resetFailedQrLogin(tenantId, conn);
            } else {
                const { state } = await this.deps.loadAuthState(tenantId);
                if (!hasAuthenticatedCreds(state.creds)) {
                    conn.loginStatus = 'logged_out';                    
                }
                await this.persistSession(tenantId, conn);
            }
            throw error;
        } finally {
            if (!superseded()) conn.connecting = false;
        }
    }

    async disconnect(tenantId: number): Promise<ConnectionInfo> {
        const conn = this.getOrCreate(tenantId);

        this.clearReconnectTimer(conn);
        this.endSocket(conn);

        conn.connectionStatus = 'disconnected';
        conn.qrCode = null;
        conn.phoneNumber = null;
        conn.connecting = false;

        await this.persistSession(tenantId, conn, { qr_code: null });
        return this.getConnectionInfo(tenantId);
    }

    async logout(tenantId: number): Promise<ConnectionInfo> {
        const conn = this.getOrCreate(tenantId);
        // from now on no request may reconnect this tenant, and attempts in flight are void
        this.markCleanupPending(tenantId);

        this.clearReconnectTimer(conn);

        const socket = this.retireSocket(conn);
        if (socket) {
            try {
                await socket.logout();
            } catch (error) {
                // e.g. the websocket was still opening: close it locally, the cleanup still runs
                console.error(`[connection] tenant ${tenantId} remote logout failed:`, error);
                socket.end(undefined);
            }
        }

        // explicit logout: a failure is reported to the caller (and keeps retrying meanwhile)
        await this.attemptCleanup(tenantId);
        conn.loginStatus = 'logged_out';
        conn.connectionStatus = 'disconnected';
        conn.connecting = false; // a superseded attempt leaves the flag to its successor
        conn.reconnectAttempts = 0;
        conn.replacedElsewhere = false;
        conn.qrCode = null;
        conn.phoneNumber = null;

        return this.getConnectionInfo(tenantId);
    }

    /**
     * Passive reconnect, for reads that only want new messages to keep flowing (e.g. after a
     * server restart). It never bypasses a scheduled backoff retry, an attempt in progress or a
     * session taken over by another client (440) — polling must not become the retry loop.
     */
    reconnectInBackground(tenantId: number): void {
        if (this.cleanups.has(tenantId)) return;
        const conn = this.getOrCreate(tenantId);
        if (
            conn.socket ||
            conn.connecting ||
            conn.reconnectTimer ||
            conn.replacedElsewhere ||
            conn.restartPending ||
            this.connectPromises.has(tenantId)
        ) {
            return;
        }
        void this.connect(tenantId).catch(() => undefined);
    }

    /** The tenant's socket when it is connected (never connects). */
    getConnectedSocket(tenantId: number): WASocket | null {
        const conn = this.connections.get(tenantId);
        return conn?.socket && conn.connectionStatus === 'connected' ? conn.socket : null;
    }

    getSocket(tenantId: number): WASocket | null {
        return this.getOrCreate(tenantId).socket;
    }

    async ensureConnected(tenantId: number): Promise<WASocket> {
        if (this.cleanups.has(tenantId)) throw new WhatsAppNotLoggedInError();
        const conn = this.getOrCreate(tenantId);

        if (conn.socket && conn.connectionStatus === 'connected') {
            return conn.socket;
        }

        const info = await this.getConnectionInfo(tenantId);
        if (info.status === 'logged_out') {
            throw new WhatsAppNotLoggedInError();
        }
        if (info.status === 'qr_pending' && info.connectionStatus === 'connecting') {
            throw new WhatsAppQrPendingError();
        }

        if (!conn.socket || conn.connectionStatus === 'disconnected') {
            const result = await this.connect(tenantId, { force: true });
            if (result.status === 'logged_out') {
                throw new WhatsAppNotLoggedInError();
            }
        }

        return this.waitForConnectedSocket(tenantId);
    }

    private waitForConnectedSocket(
        tenantId: number,
        timeoutMs = MESSAGE_CONNECT_TIMEOUT_MS,
    ): Promise<WASocket> {
        return new Promise((resolve, reject) => {
            const deadline = Date.now() + timeoutMs;

            const poll = () => {
                const conn = this.getOrCreate(tenantId);

                if (conn.socket && conn.connectionStatus === 'connected') {
                    resolve(conn.socket);
                    return;
                }

                if (conn.loginStatus === 'qr_pending' && conn.connectionStatus === 'connecting') {
                    reject(new WhatsAppQrPendingError());
                    return;
                }

                if (conn.loginStatus === 'logged_out') {
                    reject(new WhatsAppNotLoggedInError());
                    return;
                }

                if (Date.now() >= deadline) {
                    reject(new WhatsAppNotConnectedError('Timeout waiting for WhatsApp connection'));
                    return;
                }

                setTimeout(poll, 500);
            };

            poll();
        });
    }

    private isConnectionInProgress(tenantId: number, conn: TenantConnection): boolean {
        return (
            conn.connectionStatus === 'connecting' ||
            conn.connecting ||
            this.connectPromises.has(tenantId) ||
            conn.reconnectTimer !== null
        );
    }

    private resolveConnectionStatus(
        tenantId: number,
        conn: TenantConnection,
    ): SocketConnectionStatus {
        if (conn.socket && conn.connectionStatus === 'connected') {
            return 'connected';
        }

        if (this.isConnectionInProgress(tenantId, conn)) {
            return 'connecting';
        }

        return 'disconnected';
    }

    private isActiveQrLogin(conn: TenantConnection, tenantId: number): boolean {
        return (
            conn.loginStatus === 'qr_pending' &&
            (conn.connectionStatus === 'connecting' || this.isConnectionInProgress(tenantId, conn))
        );
    }

    private async syncStaleSessionRecord(
        tenantId: number,
        conn: TenantConnection,
        dbSession: Awaited<ReturnType<typeof getSession>>,
        hasCreds: boolean,
    ): Promise<void> {
        if (hasCreds || !dbSession) return;

        if (this.isActiveQrLogin(conn, tenantId)) return;

        if (dbSession.status === 'logged_out') return;

        conn.loginStatus = 'logged_out';
        conn.phoneNumber = null;
        await this.deps.updateSessionState(tenantId, {
            status: 'logged_out',
            phone_number: null,
            qr_code: null,
        });
    }

    async verifyConnectionStatus(tenantId: number): Promise<ConnectionInfo> {
        const conn = this.getOrCreate(tenantId);

        if (conn.socket && conn.connectionStatus === 'connected') {
            return this.getConnectionInfo(tenantId);
        }

        const dbSession = await this.deps.getSession(tenantId);
        const { state } = await this.deps.loadAuthState(tenantId);
        const hasCreds = hasAuthenticatedCreds(state.creds);

        const dbSaysLoggedIn =
            dbSession?.status === 'logged_in' || dbSession?.status === 'qr_pending';

        if (!hasCreds) {
            if (dbSaysLoggedIn) {
                await this.invalidateSession(tenantId, conn);
            }
            return this.getConnectionInfo(tenantId);
        }

        try {
            return await this.connect(tenantId, { force: true });
        } catch {
            const { state: latestState } = await this.deps.loadAuthState(tenantId);
            if (!hasAuthenticatedCreds(latestState.creds)) {
                await this.invalidateSession(tenantId, conn);
            }
            return this.getConnectionInfo(tenantId);
        }
    }

    async getConnectionInfo(tenantId: number): Promise<ConnectionInfo> {
        const conn = this.getOrCreate(tenantId);
        const dbSession = await this.deps.getSession(tenantId);

        const { state } = await this.deps.loadAuthState(tenantId);
        const hasCreds = hasAuthenticatedCreds(state.creds);

        await this.syncStaleSessionRecord(tenantId, conn, dbSession, hasCreds);

        const phoneNumber = conn.phoneNumber ?? dbSession?.phone_number ?? null;
        const connectionStatus = this.resolveConnectionStatus(tenantId, conn);
        const activeQrLogin = this.isActiveQrLogin(conn, tenantId);
        const status = resolveLoginStatus(hasCreds, activeQrLogin);

        let resolvedPhoneNumber = phoneNumber;
        if (this.isFailedQrLogin(status, connectionStatus)) {
            await this.resetFailedQrLogin(tenantId, conn);
            resolvedPhoneNumber = null;
            return {
                status: 'logged_out',
                connectionStatus: 'disconnected',
                phoneNumber: null,
                lastConnectedAt: null,
                historySync: this.deps.historySync.idleInfo(),
            };
        }

        return {
            status,
            connectionStatus: this.resolveConnectionStatus(tenantId, conn),
            phoneNumber: status === 'logged_in' ? resolvedPhoneNumber : null,
            lastConnectedAt: dbSession?.last_connected_at
                ? new Date(dbSession.last_connected_at).toISOString()
                : null,
            historySync:
                status === 'logged_in'
                    ? await this.deps.historySync
                          .getInfo(tenantId, toAccountId(resolvedPhoneNumber))
                          .catch((error) => {
                              console.error(`[history-sync] tenant ${tenantId} read failed:`, error);
                              return this.deps.historySync.idleInfo();
                          })
                    : this.deps.historySync.idleInfo(),
        };
    }

    private async handleIncomingMessage(tenantId: number, msg: WAMessage): Promise<void> {
        if (msg.key.fromMe) return;

        const remoteJid = msg.key.remoteJid;
        const messageId = msg.key.id;
        if (!remoteJid || !messageId) return;
        // contacts' status updates (stories) are not received messages
        if (isJidStatusBroadcast(remoteJid)) return;

        const parsed = parseReceivedMessage(msg);
        if (!parsed) return;

        await this.deps.saveReceivedMessage(
            tenantId,
            remoteJid,
            messageId,
            parsed.messageType,
            parsed.content,
        );
    }

    /** Expõe conexões ativas — útil para testes */
    hasActiveConnection(tenantId: number): boolean {
        const conn = this.connections.get(tenantId);
        return !!conn?.socket && conn.connectionStatus === 'connected';
    }

    async removeTenant(tenantId: number): Promise<void> {
        // attempts in flight (e.g. still fetching the version) must never open a socket for a
        // removed tenant, and its late events never reach the store
        this.guard.revoke(tenantId);
        this.connectPromises.delete(tenantId);
        // chunks in flight never report back now: drop the tenant's sync progress and timers
        await this.deps.historySync.reset(tenantId).catch((error) => {
            console.error(`[history-sync] tenant ${tenantId} reset failed:`, error);
        });
        const conn = this.connections.get(tenantId);
        if (!conn) return;

        this.clearReconnectTimer(conn);

        const socket = this.retireSocket(conn);
        if (socket) {
            try {
                await socket.logout();
            } catch {
                socket.end(undefined);
            }
        }

        this.connections.delete(tenantId);
        this.connectPromises.delete(tenantId);
    }
}

export const whatsappManager = new WhatsAppConnectionManager();
