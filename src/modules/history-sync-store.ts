import { getDb } from '../db/client.ts';
import type { HistorySyncStatus } from './types.ts';

/** Persistence of the history sync progress (Bun.SQL / MariaDB), one row per tenant. */

export interface HistorySyncRecord {
    account: string | null;
    status: HistorySyncStatus;
    progress: number | null;
    startedAt: number;
    lastActivityAt: number;
    completedAt: number | null;
    /** Chunks that could not be stored even after retries (the history may be incomplete). */
    failedChunks: number;
}

type Row = Record<string, unknown>;

function toNullableNumber(value: unknown): number | null {
    return value === null || value === undefined ? null : Number(value);
}

export async function getHistorySync(tenantId: number): Promise<HistorySyncRecord | null> {
    const db = getDb();
    const rows: Row[] = await db`
        SELECT account, status, progress, started_at, last_activity_at, completed_at, failed_chunks
        FROM whatsapp_history_sync
        WHERE tenant_id = ${tenantId}
    `;
    const row = rows[0];
    if (!row) return null;
    return {
        account: row.account === null || row.account === undefined ? null : String(row.account),
        status: String(row.status) as HistorySyncStatus,
        progress: toNullableNumber(row.progress),
        startedAt: Number(row.started_at),
        lastActivityAt: Number(row.last_activity_at),
        completedAt: toNullableNumber(row.completed_at),
        failedChunks: Number(row.failed_chunks ?? 0),
    };
}

/** Starts a fresh sync for a new pairing. */
export async function startHistorySync(
    tenantId: number,
    account: string | null,
    now: number,
): Promise<void> {
    const db = getDb();
    await db`
        INSERT INTO whatsapp_history_sync
            (tenant_id, account, status, progress, started_at, last_activity_at, completed_at)
        VALUES (${tenantId}, ${account}, 'syncing', NULL, ${now}, ${now}, NULL)
        ON DUPLICATE KEY UPDATE
            account = ${account}, status = 'syncing', progress = NULL,
            started_at = ${now}, last_activity_at = ${now}, completed_at = NULL, failed_chunks = 0
    `;
}

/** Marks activity (chunk received/stored); reopens a sync closed too early, keeping its data. */
export async function touchHistorySync(
    tenantId: number,
    progress: number | null,
    now: number,
): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_history_sync
        SET status = 'syncing',
            completed_at = NULL,
            progress = COALESCE(${progress}, progress),
            last_activity_at = ${now}
        WHERE tenant_id = ${tenantId}
    `;
}

/** A chunk could not be stored: the sync is reported as possibly incomplete. */
export async function addFailedHistoryChunk(tenantId: number): Promise<void> {
    const db = getDb();
    await db`UPDATE whatsapp_history_sync SET failed_chunks = failed_chunks + 1 WHERE tenant_id = ${tenantId}`;
}

export async function completeHistorySync(tenantId: number, now: number): Promise<void> {
    const db = getDb();
    await db`
        UPDATE whatsapp_history_sync
        SET status = 'completed', completed_at = ${now}
        WHERE tenant_id = ${tenantId} AND status = 'syncing'
    `;
}

export async function deleteHistorySync(tenantId: number): Promise<void> {
    const db = getDb();
    await db`DELETE FROM whatsapp_history_sync WHERE tenant_id = ${tenantId}`;
}
