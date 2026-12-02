import { describe, expect, test } from 'bun:test';
import { SessionGuard } from '../../../src/modules/session-guard.ts';

describe('modules/session-guard', () => {
    test('a revoke invalidates attempts started before it, per tenant', () => {
        const guard = new SessionGuard();
        const attempt = guard.current(1);
        const otherTenant = guard.current(2);
        expect(guard.isCurrent(1, attempt)).toBe(true);
        guard.revoke(1);
        expect(guard.isCurrent(1, attempt)).toBe(false);
        expect(guard.isCurrent(2, otherTenant)).toBe(true);
        const next = guard.current(1);
        expect(guard.isCurrent(1, next)).toBe(true);
    });
});
