import { afterEach, describe, expect, test } from 'bun:test';
import { optionalEnv } from '../../../src/config/env.ts';

const KEY = 'WHATSAPP_API_TEST_OPTIONAL_ENV';

describe('config/env optionalEnv', () => {
    afterEach(() => {
        delete process.env[KEY];
    });

    test('returns fallback when unset', () => {
        expect(optionalEnv(KEY, 'fallback')).toBe('fallback');
    });

    test('returns fallback when empty', () => {
        process.env[KEY] = '';
        expect(optionalEnv(KEY, 'fallback')).toBe('fallback');
    });

    test('returns the value when set', () => {
        process.env[KEY] = 'value';
        expect(optionalEnv(KEY, 'fallback')).toBe('value');
    });
});
