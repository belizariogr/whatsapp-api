import { describe, expect, test } from 'bun:test';
import {
    decodeMessageCursor,
    encodeMessageCursor,
    parseLimit,
    parseNonNegativeInt,
} from '../../../src/utils/pagination.ts';
import { nowUnix, sanitizeUnix, sanitizeUnixMs, unixToIso } from '../../../src/utils/dates.ts';
import { clampLength, escapeLikePattern, parseBooleanQueryParam } from '../../../src/utils/strings.ts';

describe('utils/pagination', () => {
    test('parseLimit uses fallback, caps at max and rejects invalid', () => {
        expect(parseLimit(undefined, 50, 200)).toBe(50);
        expect(parseLimit('10', 50, 200)).toBe(10);
        expect(parseLimit('999', 50, 200)).toBe(200);
        expect(parseLimit('0', 50, 200)).toBeNull();
        expect(parseLimit('abc', 50, 200)).toBeNull();
        expect(parseLimit('1.5', 50, 200)).toBeNull();
    });

    test('parseNonNegativeInt', () => {
        expect(parseNonNegativeInt(undefined)).toBeUndefined();
        expect(parseNonNegativeInt('0')).toBe(0);
        expect(parseNonNegativeInt('42')).toBe(42);
        expect(parseNonNegativeInt('-1')).toBeNull();
        expect(parseNonNegativeInt('99999999999999999999')).toBeNull();
        expect(parseLimit('1e30', 50, 200)).toBeNull();
    });

    test('message cursor round-trip', () => {
        const encoded = encodeMessageCursor({ timestamp: 1700000000, id: 15 });
        expect(encoded).toBe('1700000000_15');
        expect(decodeMessageCursor(encoded)).toEqual({ timestamp: 1700000000, id: 15 });
        expect(decodeMessageCursor(undefined)).toBeUndefined();
        expect(decodeMessageCursor('garbage')).toBeNull();
        expect(decodeMessageCursor(`${'9'.repeat(310)}_1`)).toBeNull();
    });
});

describe('utils/dates', () => {
    test('unixToIso', () => {
        expect(unixToIso(1700000000)).toBe('2023-11-14T22:13:20.000Z');
        expect(unixToIso(null)).toBeNull();
        expect(unixToIso(0)).toBeNull();
        expect(unixToIso(9e15)).toBeNull(); // outside the JS date range: never throws
    });

    test('sanitizeUnix falls back to now for missing, negative or far-future values', () => {
        const now = nowUnix();
        expect(sanitizeUnix(1_700_000_000)).toBe(1_700_000_000);
        expect(sanitizeUnix(null)).toBeGreaterThanOrEqual(now);
        expect(sanitizeUnix(-5)).toBeGreaterThanOrEqual(now);
        expect(sanitizeUnix(9e15)).toBeLessThan(now + 10);
        expect(sanitizeUnixMs(1_700_000_000_123)).toBe(1_700_000_000_123);
        expect(sanitizeUnixMs(9e18)).toBeLessThan(Date.now() + 10_000);
        expect(sanitizeUnixMs(undefined)).toBeGreaterThan(0);
    });

    test('nowUnix is in seconds', () => {
        expect(Math.abs(nowUnix() - Date.now() / 1000)).toBeLessThan(2);
    });
});

describe('utils/strings parseBooleanQueryParam', () => {
    test('parses true/false and flags invalid', () => {
        expect(parseBooleanQueryParam(undefined)).toBeUndefined();
        expect(parseBooleanQueryParam('true')).toBe(true);
        expect(parseBooleanQueryParam('1')).toBe(true);
        expect(parseBooleanQueryParam('FALSE')).toBe(false);
        expect(parseBooleanQueryParam('0')).toBe(false);
        expect(parseBooleanQueryParam('maybe')).toBeNull();
    });
});

describe('utils/strings escapeLikePattern / clampLength', () => {
    test('escapes LIKE wildcards and the escape char', () => {
        expect(escapeLikePattern('50%_off!')).toBe('50!%!_off!!');
    });

    test('clamps by code point without splitting emoji', () => {
        expect(clampLength(null, 3)).toBeNull();
        expect(clampLength('abc', 5)).toBe('abc');
        expect(clampLength('😀😀😀', 2)).toBe('😀😀');
    });
});
