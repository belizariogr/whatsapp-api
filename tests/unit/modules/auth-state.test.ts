import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { initAuthCreds } from '@whiskeysockets/baileys';
import * as client from '../../../src/db/client.ts';
import { hasAuthenticatedCreds, useDatabaseAuthState } from '../../../src/modules/auth-state';
import { testJid } from '../../helpers/phone.ts';
import { createFakeDb } from '../../helpers/fake-db.ts';

describe('modules/whatsapp/auth-state', () => {
    test('hasAuthenticatedCreds is false for fresh creds', () => {
        expect(hasAuthenticatedCreds(initAuthCreds())).toBe(false);
    });

    test('hasAuthenticatedCreds is true when me.id exists (QR pairing)', () => {
        const creds = initAuthCreds();
        creds.me = { id: testJid, name: 'Test' };
        expect(hasAuthenticatedCreds(creds)).toBe(true);
    });

    test('hasAuthenticatedCreds is true when registered flag is set', () => {
        const creds = initAuthCreds();
        creds.registered = true;
        expect(hasAuthenticatedCreds(creds)).toBe(true);
    });

    describe('keys.listIds', () => {
        let fake: ReturnType<typeof createFakeDb>;
        let restore: () => void;

        beforeEach(() => {
            fake = createFakeDb();
            const spy = spyOn(client, 'getDb').mockReturnValue(fake.db as never);
            restore = () => spy.mockRestore();
        });

        afterEach(() => restore());

        async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
            const ids: string[] = [];
            for await (const id of iterable) ids.push(id);
            return ids;
        }

        test('lists the tenant ids of a key type, paging by row id', async () => {
            fake.queue([]); // creds
            const { state } = await useDatabaseAuthState(9);

            const firstPage = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, key_id: `s${i + 1}` }));
            fake.queue(firstPage, [{ id: 777, key_id: 'last' }]);

            const ids = await collect(state.keys.listIds!('message-secret'));

            expect(ids).toHaveLength(501);
            expect(ids[0]).toBe('s1');
            expect(ids.at(-1)).toBe('last');
            const listQueries = fake.queries.slice(1);
            expect(listQueries).toHaveLength(2);
            expect(listQueries[0]!.sql).toContain('FROM whatsapp_auth_keys');
            expect(listQueries[0]!.params).toEqual([9, 'message-secret', 0, 500]);
            expect(listQueries[1]!.params).toEqual([9, 'message-secret', 500, 500]);
        });

        test('a stored phone/LID is read back as text, straight from the column text', async () => {
            fake.queue([]); // creds
            const { state } = await useDatabaseAuthState(9);
            fake.queue([{ value: '"123456789012345"' }]);

            expect(await state.keys.get('lid-mapping', ['5511988887777'])).toEqual({ '5511988887777': '123456789012345' });
            expect(fake.queries.at(-1)!.sql).toContain('CAST(value AS CHAR)');
        });

        test('stops after a short page', async () => {
            fake.queue([]); // creds
            const { state } = await useDatabaseAuthState(3);
            fake.queue([]);

            expect(await collect(state.keys.listIds!('session'))).toEqual([]);
            expect(fake.queries).toHaveLength(2);
        });
    });
});
