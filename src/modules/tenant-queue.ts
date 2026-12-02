/**
 * Per-tenant write scheduler: runs one task at a time per tenant, in two lanes.
 *
 * - `live`: realtime events and interactive operations (mark-read) — always run first;
 * - `history`: history-sync chunks — run only when no live task is waiting, so a long initial
 *   sync never delays new messages or API calls.
 *
 * Tasks inside a lane keep their order. History and live writes are order-independent by design
 * (history only inserts, never lowers state). `runExclusive` (logout wipe) drops the pending
 * history tasks of the tenant and runs after the live tasks already queued.
 */

export type QueueLane = 'live' | 'history';

interface QueuedTask {
    run: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
}

/** Rejection used for history tasks dropped by an exclusive task. */
export class TaskDroppedError extends Error {
    constructor() {
        super('Task dropped: the tenant store was cleared');
        this.name = 'TaskDroppedError';
    }
}

class TenantLanes {
    readonly live: QueuedTask[] = [];
    readonly history: QueuedTask[] = [];
    running = false;
}

const tenants = new Map<number, TenantLanes>();

function lanesOf(tenantId: number): TenantLanes {
    let lanes = tenants.get(tenantId);
    if (!lanes) {
        lanes = new TenantLanes();
        tenants.set(tenantId, lanes);
    }
    return lanes;
}

async function pump(tenantId: number, lanes: TenantLanes): Promise<void> {
    if (lanes.running) return;
    lanes.running = true;
    try {
        for (;;) {
            const task = lanes.live.shift() ?? lanes.history.shift();
            if (!task) break;
            try {
                task.resolve(await task.run());
            } catch (error) {
                task.reject(error);
            }
        }
    } finally {
        lanes.running = false;
        if (lanes.live.length === 0 && lanes.history.length === 0) tenants.delete(tenantId);
    }
}

/** Queues `task` for the tenant; resolves/rejects with the task's own result. */
export function runInTenantQueue<T>(
    tenantId: number,
    task: () => Promise<T>,
    lane: QueueLane = 'live',
): Promise<T> {
    const lanes = lanesOf(tenantId);
    return new Promise<T>((resolve, reject) => {
        lanes[lane].push({ run: task, resolve: resolve as (value: unknown) => void, reject });
        void pump(tenantId, lanes);
    });
}

/**
 * Drops the tenant's pending history tasks (their promises reject with TaskDroppedError) and
 * runs `task` after the live tasks already queued.
 */
export function runExclusive<T>(tenantId: number, task: () => Promise<T>): Promise<T> {
    const lanes = lanesOf(tenantId);
    for (const dropped of lanes.history.splice(0)) dropped.reject(new TaskDroppedError());
    return runInTenantQueue(tenantId, task, 'live');
}
