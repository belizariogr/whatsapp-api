import { describe, expect, test } from 'bun:test';
import { runExclusive, runInTenantQueue, TaskDroppedError } from '../../../src/modules/tenant-queue.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('modules/tenant-queue', () => {
    test('runs one task at a time per tenant, in order, with results and errors', async () => {
        const order: string[] = [];
        let active = 0;
        let maxActive = 0;
        const task = (name: string) => async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await sleep(5);
            order.push(name);
            active--;
            return name;
        };
        const results = await Promise.all([
            runInTenantQueue(1, task('a')),
            runInTenantQueue(1, task('b')),
            runInTenantQueue(1, async () => {
                throw new Error('boom');
            }).catch((error: Error) => error.message),
            runInTenantQueue(1, task('c')),
        ]);
        expect(results).toEqual(['a', 'b', 'boom', 'c']);
        expect(order).toEqual(['a', 'b', 'c']);
        expect(maxActive).toBe(1);
    });

    test('live tasks run before queued history chunks', async () => {
        const order: string[] = [];
        const done = [
            runInTenantQueue(2, async () => {
                await sleep(5);
                order.push('h1');
            }, 'history'),
            runInTenantQueue(2, async () => {
                order.push('h2');
            }, 'history'),
        ];
        await sleep(1); // h1 is running
        done.push(runInTenantQueue(2, async () => {
            order.push('live');
        }));
        await Promise.all(done);
        expect(order).toEqual(['h1', 'live', 'h2']);
    });

    test('tenants do not wait for each other', async () => {
        const order: string[] = [];
        const slow = runInTenantQueue(3, async () => {
            await sleep(20);
            order.push('tenant3');
        });
        await runInTenantQueue(4, async () => {
            order.push('tenant4');
        });
        await slow;
        expect(order).toEqual(['tenant4', 'tenant3']);
    });

    test('runExclusive drops pending history and runs after queued live tasks', async () => {
        const order: string[] = [];
        const running = runInTenantQueue(5, async () => {
            await sleep(5);
            order.push('live1');
        });
        const history = runInTenantQueue(5, async () => {
            order.push('history');
        }, 'history');
        const queuedLive = runInTenantQueue(5, async () => {
            order.push('live2');
        });
        const wipe = runExclusive(5, async () => {
            order.push('wipe');
        });
        await expect(history).rejects.toBeInstanceOf(TaskDroppedError);
        await Promise.all([running, queuedLive, wipe]);
        expect(order).toEqual(['live1', 'live2', 'wipe']);
    });
});
