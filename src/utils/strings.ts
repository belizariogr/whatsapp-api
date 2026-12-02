export function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function isTruthyQueryParam(value: string | undefined): boolean {
    if (!value) return false;
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'true';
}

/** Parses `true/false/1/0`. Returns undefined when absent and null when invalid. */
export function parseBooleanQueryParam(value: string | undefined): boolean | null | undefined {
    if (value === undefined || value.trim() === '') return undefined;
    const normalized = value.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
    return null;
}

/** Escapes `!`, `%` and `_` for a SQL `LIKE ... ESCAPE '!'` pattern. */
export function escapeLikePattern(value: string): string {
    return value.replace(/[!%_]/g, (char) => `!${char}`);
}

/** Cuts a string to at most `maxLength` characters (no ellipsis); null stays null. */
export function clampLength(value: string | null, maxLength: number): string | null {
    if (value === null || value.length <= maxLength) return value;
    // slice by code point so surrogate pairs (emoji) are never split
    return Array.from(value).slice(0, maxLength).join('');
}

export function normalizeWhitespace(value: string): string {
    return value.trim().replace(/\s+/g, ' ');
}

export function truncate(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value;
    return `${value.slice(0, maxLength - 3)}...`;
}

export function extractUrls(text: string): string[] {
    const urlRegex = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;
    return text.match(urlRegex) ?? [];
}
