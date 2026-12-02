/** Latest accepted timestamp skew into the future (clock differences, server time). */
const MAX_FUTURE_SKEW_SECONDS = 24 * 60 * 60;

/** Converts a unix timestamp (seconds) into an ISO-8601 string; null when absent or invalid. */
export function unixToIso(seconds: number | null | undefined): string | null {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
        return null;
    }
    const date = new Date(seconds * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function nowUnix(): number {
    return Math.floor(Date.now() / 1000);
}

/**
 * Validates a sender-provided unix timestamp (seconds). Values that are missing, not positive
 * or too far in the future fall back to now, so they never break ordering or serialization.
 */
export function sanitizeUnix(seconds: number | null | undefined): number {
    const now = nowUnix();
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
        return now;
    }
    const value = Math.floor(seconds);
    return value > now + MAX_FUTURE_SKEW_SECONDS ? now : value;
}

/** Same as `sanitizeUnix`, for unix milliseconds. */
export function sanitizeUnixMs(ms: number | null | undefined): number {
    const now = Date.now();
    if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return now;
    const value = Math.floor(ms);
    return value > now + MAX_FUTURE_SKEW_SECONDS * 1000 ? now : value;
}
