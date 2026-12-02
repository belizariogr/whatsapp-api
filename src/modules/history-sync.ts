import { proto } from '@whiskeysockets/baileys';
import { unixToIso } from '../utils/dates.ts';
import * as store from './history-sync-store.ts';
import { countStored, type StoredTotals } from './message-store.ts';
import type { HistorySyncInfo } from './types.ts';

/**
 * Tracks the message history the phone sends after pairing, so clients can show
 * "syncing history" until it ends. WhatsApp has no explicit "done" signal for the full
 * history, so completion is inferred: a short pause after the FULL history reports 100%,
 * or a long pause with no chunks at all.
 */

const { HistorySyncType } = proto.HistorySync;

/** Sync types that belong to the post-pairing history (on-demand requests are excluded). */
const TRACKED_TYPES = new Set<number>([
    HistorySyncType.INITIAL_BOOTSTRAP,
    HistorySyncType.INITIAL_STATUS_V3,
    HistorySyncType.RECENT,
    HistorySyncType.FULL,
    HistorySyncType.PUSH_NAME,
    HistorySyncType.NON_BLOCKING_DATA,
]);

/** Only these may open a sync when none exists for the account — the others are small follow-ups. */
const STARTING_TYPES = new Set<number>([
    HistorySyncType.INITIAL_BOOTSTRAP,
    HistorySyncType.RECENT,
    HistorySyncType.FULL,
]);

export interface HistoryChunkInfo {
    syncType: number | null | undefined;
    progress: number | null | undefined;
}

export interface HistorySyncTrackerOptions {
    /** Pause without chunks after which the sync is considered finished. */
    idleTimeoutMs: number;
    /** Pause after the FULL history reports 100% before marking it finished. */
    settleMs: number;
    nowMs: () => number;
}

const DEFAULT_OPTIONS: HistorySyncTrackerOptions = {
    idleTimeoutMs: 120_000,
    settleMs: 15_000,
    nowMs: () => Date.now(),
};

const IDLE_INFO: HistorySyncInfo = {
    status: 'idle',
    progress: null,
    chats: 0,
    messages: 0,
    contacts: 0,
    startedAt: null,
    completedAt: null,
    failedChunks: 0,
};

function logError(tenantId: number, action: string, error: unknown): void {
    console.error(`[history-sync] tenant ${tenantId} ${action} failed:`, error);
}

const TOTALS_CACHE_MS = 5_000;

export class HistorySyncTracker {
    private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
    /** Chunks received but not yet stored, per tenant: the sync never completes while > 0. */
    private readonly pending = new Map<number, number>();
    /** Serializes this tracker's DB writes per tenant. */
    private readonly ops = new Map<number, Promise<void>>();
    private readonly totalsCache = new Map<string, { totals: StoredTotals; at: number }>();
    private readonly options: HistorySyncTrackerOptions;

    constructor(options: Partial<HistorySyncTrackerOptions> = {}) {
        this.options = { ...DEFAULT_OPTIONS, ...options };
    }

    private nowSeconds(): number {
        return Math.floor(this.options.nowMs() / 1000);
    }

    private serialize(tenantId: number, op: () => Promise<void>): Promise<void> {
        const next = (this.ops.get(tenantId) ?? Promise.resolve()).catch(() => undefined).then(op);
        this.ops.set(tenantId, next);
        void next
            .catch(() => undefined)
            .finally(() => {
                if (this.ops.get(tenantId) === next) this.ops.delete(tenantId);
            });
        return next;
    }

    private pendingCount(tenantId: number): number {
        return this.pending.get(tenantId) ?? 0;
    }

    private schedule(tenantId: number, delayMs: number): void {
        this.clear(tenantId);
        const timer = setTimeout(() => {
            this.timers.delete(tenantId);
            if (this.pendingCount(tenantId) > 0) {
                // chunks still queued or being written: keep waiting
                this.schedule(tenantId, this.options.idleTimeoutMs);
                return;
            }
            this.complete(tenantId).catch((error) => logError(tenantId, 'complete', error));
        }, delayMs);
        timer.unref?.();
        this.timers.set(tenantId, timer);
    }

    private clear(tenantId: number): void {
        const timer = this.timers.get(tenantId);
        if (timer) clearTimeout(timer);
        this.timers.delete(tenantId);
    }

    private isTracked(chunk: HistoryChunkInfo): chunk is HistoryChunkInfo & { syncType: number } {
        return typeof chunk.syncType === 'number' && TRACKED_TYPES.has(chunk.syncType);
    }

    /** New pairing: the phone is about to send the history. */
    async start(tenantId: number, account: string | null): Promise<void> {
        this.pending.delete(tenantId);
        this.schedule(tenantId, this.options.idleTimeoutMs);
        await this.serialize(tenantId, () => store.startHistorySync(tenantId, account, this.nowSeconds()));
    }

    /**
     * A chunk arrived — called synchronously when the event fires, BEFORE it waits in the write
     * queue. Returns true when the chunk is tracked; the caller must then call `chunkStored`
     * once it is written (or failed). Opens a sync when the pairing started before this process.
     */
    chunkQueued(tenantId: number, account: string, chunk: HistoryChunkInfo): boolean {
        if (!this.isTracked(chunk)) return false;
        const syncType = chunk.syncType;
        this.pending.set(tenantId, this.pendingCount(tenantId) + 1);
        this.schedule(tenantId, this.options.idleTimeoutMs);
        void this.serialize(tenantId, async () => {
            const current = await store.getHistorySync(tenantId);
            if (!current || (current.account !== null && current.account !== account)) {
                if (STARTING_TYPES.has(syncType)) {
                    await store.startHistorySync(tenantId, account, this.nowSeconds());
                }
                return;
            }
            await store.touchHistorySync(tenantId, null, this.nowSeconds());
        }).catch((error) => logError(tenantId, 'chunk queued', error));
        return true;
    }

    /**
     * A tracked chunk was written — or could not be (`failed`, counted so GET /status can tell the
     * history may be incomplete): records progress and arms the completion timer.
     */
    async chunkStored(tenantId: number, chunk: HistoryChunkInfo, failed = false): Promise<void> {
        if (!this.isTracked(chunk)) return;
        if (failed) {
            await this.serialize(tenantId, () => store.addFailedHistoryChunk(tenantId)).catch((error) =>
                logError(tenantId, 'failed chunk', error),
            );
        }
        this.pending.set(tenantId, Math.max(this.pendingCount(tenantId) - 1, 0));
        const isFull = chunk.syncType === HistorySyncType.FULL;
        const progress =
            isFull && typeof chunk.progress === 'number'
                ? Math.min(Math.max(Math.round(chunk.progress), 0), 100)
                : null;
        // Only the FULL history reaching 100% ends the sync early; RECENT reaching 100%
        // is usually followed by FULL chunks.
        this.schedule(tenantId, progress === 100 ? this.options.settleMs : this.options.idleTimeoutMs);
        await this.serialize(tenantId, () => store.touchHistorySync(tenantId, progress, this.nowSeconds()));
    }

    async complete(tenantId: number): Promise<void> {
        this.clear(tenantId);
        await this.serialize(tenantId, () => store.completeHistorySync(tenantId, this.nowSeconds()));
    }

    /** Logout: forget the sync of this tenant (the timer is cancelled even if the DB fails). */
    async reset(tenantId: number): Promise<void> {
        this.clear(tenantId);
        this.pending.delete(tenantId);
        for (const key of this.totalsCache.keys()) {
            if (key.startsWith(`${tenantId}:`)) this.totalsCache.delete(key);
        }
        await this.serialize(tenantId, () => store.deleteHistorySync(tenantId));
    }

    private async totals(tenantId: number, account: string): Promise<StoredTotals> {
        const key = `${tenantId}:${account}`;
        const cached = this.totalsCache.get(key);
        if (cached && this.options.nowMs() - cached.at < TOTALS_CACHE_MS) return cached.totals;
        const totals = await countStored({ tenantId, account });
        this.totalsCache.set(key, { totals, at: this.options.nowMs() });
        return totals;
    }

    /**
     * Current state for GET /status of the connected `account`. A sync left "syncing" by a
     * restarted process (timer lost) is closed here once it has been idle long enough.
     */
    async getInfo(tenantId: number, account: string | null): Promise<HistorySyncInfo> {
        const state = await this.resolveState(tenantId, account);
        if (!state || !account) return { ...IDLE_INFO };
        const { record, status, completedAt } = state;
        const totals = await this.totals(tenantId, account);
        return {
            status,
            progress: status === 'completed' ? 100 : record.progress,
            chats: totals.chats,
            messages: totals.messages,
            contacts: totals.contacts,
            startedAt: unixToIso(record.startedAt),
            completedAt: unixToIso(completedAt),
            failedChunks: record.failedChunks,
        };
    }

    /** True while the pairing history of `account` may still deliver messages. */
    async isSyncing(tenantId: number, account: string): Promise<boolean> {
        return (await this.resolveState(tenantId, account))?.status === 'syncing';
    }

    private async resolveState(tenantId: number, account: string | null) {
        const record = await store.getHistorySync(tenantId);
        if (!record || !account || (record.account !== null && record.account !== account)) {
            return null;
        }

        let { status, completedAt } = record;
        const idleMs = (this.nowSeconds() - record.lastActivityAt) * 1000;
        if (
            status === 'syncing' &&
            !this.timers.has(tenantId) &&
            this.pendingCount(tenantId) === 0 &&
            idleMs >= this.options.idleTimeoutMs
        ) {
            await this.complete(tenantId);
            status = 'completed';
            completedAt = this.nowSeconds();
        }

        // a chunk received but not yet stored means the sync is (again) in progress
        if (status === 'completed' && this.pendingCount(tenantId) > 0) {
            status = 'syncing';
            completedAt = null;
        }
        return { record, status, completedAt };
    }

    idleInfo(): HistorySyncInfo {
        return { ...IDLE_INFO };
    }
}

export const historySyncTracker = new HistorySyncTracker();
