import { getDb } from '../db/client.ts';

export interface TenantRecord {
    id: number;
    name: string | null;
}

export async function getTenant(tenantId: number): Promise<TenantRecord | null> {
    const db = getDb();
    const rows = await db`
        SELECT id, name
        FROM tenants
        WHERE id = ${tenantId}
    `;
    if (rows.length === 0) return null;
    const row = rows[0]!;
    return {
        id: Number(row.id),
        name: row.name as string | null,
    };
}

export async function deleteTenant(tenantId: number): Promise<boolean> {
    const db = getDb();
    const existing = await getTenant(tenantId);
    if (!existing) return false;
    await db`DELETE FROM tenants WHERE id = ${tenantId}`;
    return true;
}
