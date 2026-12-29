import {
    initAuthCreds,
    BufferJSON,
    proto,
    type AuthenticationCreds,
    type SignalDataTypeMap,
} from '@whiskeysockets/baileys';
import { getDb } from '../db/client.ts';

export function hasAuthenticatedCreds(creds: AuthenticationCreds): boolean {
    return Boolean(creds.me?.id || creds.registered);
}

const LIST_IDS_PAGE_SIZE = 500;

function fixKeyName(name: string): string {
    return name.replace(/\//g, '__').replace(/:/g, '-');
}

export async function useDatabaseAuthState(tenantId: number) {
    const db = getDb();

    const readCreds = async (): Promise<AuthenticationCreds> => {
        const rows = await db`
            SELECT creds FROM whatsapp_auth_creds WHERE tenant_id = ${tenantId}
        `;
        if (rows.length === 0) return initAuthCreds();
        const raw = rows[0]!.creds;
        const json = typeof raw === 'string' ? raw : JSON.stringify(raw);
        return JSON.parse(json, BufferJSON.reviver) as AuthenticationCreds;
    };

    const writeCreds = async (creds: AuthenticationCreds): Promise<void> => {
        const serialized = JSON.stringify(creds, BufferJSON.replacer);
        await db`
            INSERT INTO whatsapp_auth_creds (tenant_id, creds)
            VALUES (${tenantId}, ${serialized})
            ON DUPLICATE KEY UPDATE creds = VALUES(creds), updated_at = CURRENT_TIMESTAMP
        `;
    };

    const readKey = async (category: string, id: string) => {
        // As text: the driver may already decode a JSON column, and decoding a stored string twice
        // turned the phone/LID of `lid-mapping` into a number, which breaks Baileys.
        const rows = await db`
            SELECT CAST(value AS CHAR) AS value FROM whatsapp_auth_keys
            WHERE tenant_id = ${tenantId} AND category = ${category} AND key_id = ${fixKeyName(id)}
        `;
        if (rows.length === 0) return null;
        const raw = rows[0]!.value;
        if (raw === null) return null;
        const json = typeof raw === 'string' ? raw : JSON.stringify(raw);
        let value = JSON.parse(json, BufferJSON.reviver);
        if (category === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        return value;
    };

    const writeKey = async (category: string, id: string, value: unknown) => {
        const keyId = fixKeyName(id);
        if (value) {
            const serialized = JSON.stringify(value, BufferJSON.replacer);
            await db`
                INSERT INTO whatsapp_auth_keys (tenant_id, category, key_id, value)
                VALUES (${tenantId}, ${category}, ${keyId}, ${serialized})
                ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = CURRENT_TIMESTAMP
            `;
        } else {
            await db`
                DELETE FROM whatsapp_auth_keys
                WHERE tenant_id = ${tenantId} AND category = ${category} AND key_id = ${keyId}
            `;
        }
    };

    /**
     * Ids stored under a key type, paged by row id. Baileys uses it to remove the
     * `message-secret` records of deleted/cleared chats. Ids are returned as stored:
     * exact for ids without `/` or `:` (message secrets, sessions); for the others the
     * stored form still addresses the same row through `get`/`set`.
     */
    async function* listKeyIds(category: string): AsyncGenerator<string> {
        let lastId = 0;
        while (true) {
            const rows: { id: number | bigint | string; key_id: string }[] = await db`
                SELECT id, key_id FROM whatsapp_auth_keys
                WHERE tenant_id = ${tenantId} AND category = ${category} AND id > ${lastId}
                ORDER BY id
                LIMIT ${LIST_IDS_PAGE_SIZE}
            `;
            for (const row of rows) yield row.key_id;
            if (rows.length < LIST_IDS_PAGE_SIZE) return;
            lastId = Number(rows[rows.length - 1]!.id);
        }
    }

    const creds = await readCreds();

    return {
        state: {
            creds,
            keys: {
                get: async <T extends keyof SignalDataTypeMap>(
                    type: T,
                    ids: string[],
                ): Promise<{ [id: string]: SignalDataTypeMap[T] }> => {
                    const data: { [id: string]: SignalDataTypeMap[T] } = {};
                    await Promise.all(
                        ids.map(async (id) => {
                            const value = await readKey(type as string, id);
                            if (value !== undefined) {
                                data[id] = value as SignalDataTypeMap[T];
                            }
                        }),
                    );
                    return data;
                },
                set: async (data: Record<string, Record<string, unknown>>) => {
                    const tasks: Promise<void>[] = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            tasks.push(writeKey(category, id, data[category]![id]));
                        }
                    }
                    await Promise.all(tasks);
                },
                listIds: <T extends keyof SignalDataTypeMap>(type: T) => listKeyIds(type as string),
            },
        },
        saveCreds: async () => writeCreds(creds),
    };
}
