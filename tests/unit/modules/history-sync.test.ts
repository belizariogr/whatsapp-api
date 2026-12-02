import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as store from '../../../src/modules/history-sync-store.ts';
import type { HistorySyncRecord } from '../../../src/modules/history-sync-store.ts';
import * as messageStore from '../../../src/modules/message-store.ts';
import { HistorySyncTracker } from '../../../src/modules/history-sync.ts';

const FULL = 2;
const RECENT = 3;
const PUSH_NAME = 4;
const ON_DEMAND = 6;
const T0 = 1_700_000_000_000;
const ACCOUNT = '5511900000000';

/** In-memory replacement of the stores, driven through spies. */
function fakeStores() {
    const rows = new Map<number, HistorySyncRecord>();
    const spies = [
        spyOn(store, 'getHistorySync').mockImplementation(async (tenantId) => {
            const row = rows.get(tenantId);
            return row ? { ...row } : null;
        }),
        spyOn(store, 'startHistorySync').mockImplementation(async (tenantId, account, now) => {
            rows.set(tenantId, {
                account,
                status: 'syncing',
                progress: null,
                startedAt: now,
                lastActivityAt: now,
                completedAt: null,
                failedChunks: 0,
            });
        }),
        spyOn(store, 'addFailedHistoryChunk').mockImplementation(async (tenantId) => {
            const row = rows.get(tenantId);
            if (row) row.failedChunks++;
        }),
        spyOn(store, 'touchHistorySync').mockImplementation(async (tenantId, progress, now) => {
            const row = rows.get(tenantId);
            if (!row) return;
            row.status = 'syncing';
            row.completedAt = null;
            row.progress = progress ?? row.progress;
            row.lastActivityAt = now;
        }),
        spyOn(store, 'completeHistorySync').mockImplementation(async (tenantId, now) => {
            const row = rows.get(tenantId);
            if (!row || row.status !== 'syncing') return;
            row.status = 'completed';
            row.completedAt = now;
        }),
        spyOn(store, 'deleteHistorySync').mockImplementation(async (tenantId) => {
            rows.delete(tenantId);
        }),
        spyOn(messageStore, 'countStored').mockResolvedValue({ chats: 3, contacts: 5, messages: 42 }),
    ];
    return { rows, restore: () => spies.forEach((s) => s.mockRestore()) };
}

const chunk = (syncType: number, progress: number | null) => ({ syncType, progress });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let current: ReturnType<typeof fakeStores> | null = null;

describe('modules/history-sync', () => {
    afterEach(() => {
        current?.restore();
        current = null;
    });

    test('no row, no account or another account means idle', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker();
        expect((await tracker.getInfo(1, ACCOUNT)).status).toBe('idle');
        await tracker.start(1, ACCOUNT);
        expect((await tracker.getInfo(1, null)).status).toBe('idle');
        expect((await tracker.getInfo(1, '5511911112222')).status).toBe('idle');
        await tracker.reset(1);
    });

    test('syncing state reports FULL progress and stored totals', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ nowMs: () => T0 });
        await tracker.start(1, ACCOUNT);
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 20));
        await tracker.chunkStored(1, chunk(FULL, 20));
        tracker.chunkQueued(1, ACCOUNT, chunk(RECENT, 90));
        await tracker.chunkStored(1, chunk(RECENT, 90)); // RECENT progress is not reported
        expect(await tracker.getInfo(1, ACCOUNT)).toEqual({
            status: 'syncing',
            progress: 20,
            chats: 3,
            contacts: 5,
            messages: 42,
            startedAt: new Date(T0).toISOString(),
            completedAt: null,
            failedChunks: 0,
        });
        // a chunk that could not be stored is reported (the history may be incomplete)
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 30));
        await tracker.chunkStored(1, chunk(FULL, 30), true);
        expect((await tracker.getInfo(1, ACCOUNT)).failedChunks).toBe(1);
        await tracker.reset(1);
    });

    test('completes shortly after FULL reports 100%', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ idleTimeoutMs: 60_000, settleMs: 20 });
        await tracker.start(1, ACCOUNT);
        await tracker.chunkStored(1, chunk(FULL, 100));
        expect((await tracker.getInfo(1, ACCOUNT)).status).toBe('syncing');
        await sleep(40);
        const info = await tracker.getInfo(1, ACCOUNT);
        expect(info.status).toBe('completed');
        expect(info.progress).toBe(100);
        expect(info.completedAt).not.toBeNull();
    });

    test('RECENT at 100% does not end the sync early', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ idleTimeoutMs: 60_000, settleMs: 10 });
        await tracker.start(1, ACCOUNT);
        await tracker.chunkStored(1, chunk(RECENT, 100));
        await sleep(30);
        expect((await tracker.getInfo(1, ACCOUNT)).status).toBe('syncing');
        await tracker.reset(1);
    });

    test('a chunk after completion reopens the sync without resetting it', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ nowMs: () => T0, idleTimeoutMs: 60_000 });
        await tracker.start(1, ACCOUNT);
        await tracker.complete(1);
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 50));
        await sleep(5);
        const row = current.rows.get(1)!;
        expect(row.status).toBe('syncing');
        expect(row.startedAt).toBe(T0 / 1000);
        await tracker.reset(1);
    });

    test('a queued or slow chunk keeps the sync open until it is stored', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ idleTimeoutMs: 20, settleMs: 5 });
        await tracker.start(1, ACCOUNT);
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 100)); // waiting in the write queue
        await sleep(60); // longer than the idle timeout
        expect((await tracker.getInfo(1, ACCOUNT)).status).toBe('syncing');
        await tracker.chunkStored(1, chunk(FULL, 100));
        await sleep(20);
        expect((await tracker.getInfo(1, ACCOUNT)).status).toBe('completed');
    });

    test('a 100% FULL chunk does not settle while another chunk is still queued', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ idleTimeoutMs: 40, settleMs: 5 });
        await tracker.start(1, ACCOUNT);
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 100));
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 100));
        await tracker.chunkStored(1, chunk(FULL, 100));
        await sleep(20);
        expect((await tracker.getInfo(1, ACCOUNT)).status).toBe('syncing');
        await tracker.chunkStored(1, chunk(FULL, 100));
        await sleep(20);
        expect((await tracker.getInfo(1, ACCOUNT)).status).toBe('completed');
    });

    test('stale "syncing" left by a restarted process is closed on read', async () => {
        current = fakeStores();
        let now = T0;
        const writer = new HistorySyncTracker({ nowMs: () => now, idleTimeoutMs: 60_000 });
        await writer.start(1, ACCOUNT);
        const reader = new HistorySyncTracker({ nowMs: () => now, idleTimeoutMs: 60_000 });
        expect((await reader.getInfo(1, ACCOUNT)).status).toBe('syncing');
        now += 61_000;
        expect((await reader.getInfo(1, ACCOUNT)).status).toBe('completed');
        await writer.reset(1);
    });

    test('on-demand and follow-up chunks never open a sync for a new account', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ idleTimeoutMs: 60_000 });
        expect(tracker.chunkQueued(1, ACCOUNT, chunk(ON_DEMAND, 50))).toBe(false);
        expect(tracker.chunkQueued(1, ACCOUNT, chunk(PUSH_NAME, null))).toBe(true);
        await sleep(5);
        expect(current.rows.has(1)).toBe(false);
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 10));
        await sleep(5);
        expect(current.rows.get(1)?.account).toBe(ACCOUNT);
        await tracker.reset(1);
    });

    test('a failing completion write is logged, never an unhandled rejection', async () => {
        current = fakeStores();
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        const completeSpy = spyOn(store, 'completeHistorySync').mockRejectedValue(new Error('db down'));
        const tracker = new HistorySyncTracker({ idleTimeoutMs: 10, settleMs: 5 });
        await tracker.start(1, ACCOUNT);
        await sleep(30);
        expect(errorSpy).toHaveBeenCalled();
        completeSpy.mockRestore();
        errorSpy.mockRestore();
    });

    test('reset cancels the pending timer and deletes the row', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ idleTimeoutMs: 10 });
        await tracker.start(1, ACCOUNT);
        await tracker.reset(1);
        await sleep(20);
        expect(current.rows.has(1)).toBe(false);
    });

    test('status totals are cached for a few seconds (no COUNT on every poll)', async () => {
        current = fakeStores();
        const counts = messageStore.countStored as unknown as { mock: { calls: unknown[] } };
        let now = T0;
        const tracker = new HistorySyncTracker({ nowMs: () => now, idleTimeoutMs: 600_000 });
        await tracker.start(1, ACCOUNT);
        const callsBefore = counts.mock.calls.length;
        await tracker.getInfo(1, ACCOUNT);
        await tracker.getInfo(1, ACCOUNT);
        expect(counts.mock.calls.length - callsBefore).toBe(1);
        now += 6_000;
        await tracker.getInfo(1, ACCOUNT);
        expect(counts.mock.calls.length - callsBefore).toBe(2);
        await tracker.reset(1);
    });

    test('a completed sync shows "syncing" while a newly received chunk is pending', async () => {
        current = fakeStores();
        const tracker = new HistorySyncTracker({ nowMs: () => T0, idleTimeoutMs: 600_000 });
        await tracker.start(1, ACCOUNT);
        await tracker.complete(1);
        current.rows.get(1)!.status = 'completed';
        tracker.chunkQueued(1, ACCOUNT, chunk(FULL, 10)); // DB reopen not yet written
        const info = await tracker.getInfo(1, ACCOUNT);
        expect(info.status).toBe('syncing');
        expect(info.completedAt).toBeNull();
        await tracker.reset(1);
    });
});
