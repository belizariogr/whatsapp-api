/** Cursor pointing at a message position: (timestamp, row id) for stable ordering. */
export interface MessageCursor {
    timestamp: number;
    id: number;
}

export function parseLimit(value: string | undefined, fallback: number, max: number): number | null {
    if (value === undefined || value.trim() === '') return fallback;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
    return Math.min(parsed, max);
}

export function parseNonNegativeInt(value: string | undefined): number | null | undefined {
    if (value === undefined || value.trim() === '') return undefined;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
    return parsed;
}

export function encodeMessageCursor(cursor: MessageCursor): string {
    return `${cursor.timestamp}_${cursor.id}`;
}

/** Decodes `timestamp_id`. Returns undefined when absent and null when malformed. */
export function decodeMessageCursor(value: string | undefined): MessageCursor | null | undefined {
    if (value === undefined || value.trim() === '') return undefined;
    const match = /^(\d{1,15})_(\d{1,15})$/.exec(value.trim());
    if (!match) return null;
    return { timestamp: Number(match[1]), id: Number(match[2]) };
}
