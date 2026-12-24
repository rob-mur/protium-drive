import { describe, expect, test } from 'bun:test';

import { RateLimitedError } from '@protontech/drive-sdk';

import { AccountApiError } from '../../vendor/proton-drive-sdk-account/accountApi.ts';
import { ACCOUNT_SPACE_MAX_AGE_MS, AccountSpace } from './account-space.ts';
import { Backoff } from './backoff.ts';

const QUIET = { debug() {}, info() {}, warn() {}, error() {} };

function setUp(answer: () => Promise<{ User?: { UsedSpace: number; MaxSpace: number } }>) {
    let now = 0;
    let requests = 0;
    const warnings: string[] = [];
    const backoff = new Backoff(() => now);
    const space = new AccountSpace({
        userRecord: () => {
            requests++;
            return answer();
        },
        backoff,
        logger: { ...QUIET, warn: (line: string) => warnings.push(line) },
        now: () => now,
        waitMs: 20,
    });
    return {
        space,
        backoff,
        warnings,
        requests: () => requests,
        pass: (ms: number) => {
            now += ms;
        },
    };
}

const record = (used: number, max: number) => () => Promise.resolve({ User: { UsedSpace: used, MaxSpace: max } });

describe('AccountSpace', () => {
    test('answers the used space, and the max less the used as available, never below 0', async () => {
        expect(await setUp(record(100, 500)).space.current()).toEqual({ used: 100, available: 400 });
        expect(await setUp(record(600, 500)).space.current()).toEqual({ used: 600, available: 0 });
    });

    test('reads the user record once for many asks within 10 minutes, at the same time or not, then again', async () => {
        const { space, requests, pass } = setUp(record(100, 500));
        expect(await Promise.all([space.current(), space.current(), space.current()])).toEqual([
            { used: 100, available: 400 },
            { used: 100, available: 400 },
            { used: 100, available: 400 },
        ]);
        pass(ACCOUNT_SPACE_MAX_AGE_MS - 1);
        await space.current();
        expect(requests()).toBe(1);
        pass(1);
        await space.current();
        expect(requests()).toBe(2);
    });

    test('a read after 10 minutes answers the new storage', async () => {
        let used = 100;
        const { space, pass } = setUp(() => record(used, 500)());
        expect(await space.current()).toEqual({ used: 100, available: 400 });
        used = 300;
        pass(ACCOUNT_SPACE_MAX_AGE_MS);
        expect(await space.current()).toEqual({ used: 300, available: 200 });
    });

    test('an ask that waits longer than waitMs answers the last storage, and the read goes on for the next ask', async () => {
        let answer = record(100, 500);
        const { space, pass } = setUp(() => answer());
        await space.current();
        let finish: () => void = () => {};
        answer = () => new Promise((resolve) => (finish = () => resolve({ User: { UsedSpace: 300, MaxSpace: 500 } })));
        pass(ACCOUNT_SPACE_MAX_AGE_MS);
        expect(await space.current()).toEqual({ used: 100, available: 400 });
        finish();
        expect(await space.current()).toEqual({ used: 300, available: 200 });
    });

    test('a failed read logs one warning and answers no storage, or the last storage it read', async () => {
        let fail = true;
        const { space, warnings, pass } = setUp(() => (fail ? Promise.reject(new AccountApiError('boom', { httpCode: 500 })) : record(100, 500)()));
        expect(await space.current()).toBeUndefined();
        expect(warnings).toEqual(['Could not read the Proton storage: boom']);
        fail = false;
        pass(ACCOUNT_SPACE_MAX_AGE_MS);
        await space.current();
        fail = true;
        pass(ACCOUNT_SPACE_MAX_AGE_MS);
        expect(await space.current()).toEqual({ used: 100, available: 400 });
        expect(warnings).toHaveLength(2);
    });

    test('an ask during a 429 pause of the Drive calls sends no read, warns nothing, and the first ask after it reads', async () => {
        const { space, backoff, warnings, requests, pass } = setUp(record(100, 500));
        await backoff.run(() => Promise.reject(new RateLimitedError('slow down'))).catch(() => {});
        expect(backoff.coolingDownSeconds).toBe(30);
        expect(await space.current()).toBeUndefined();
        expect(requests()).toBe(0);
        expect(warnings).toEqual([]);
        pass(backoff.coolingDownSeconds * 1000);
        expect(await space.current()).toEqual({ used: 100, available: 400 });
        expect(requests()).toBe(1);
    });
});
