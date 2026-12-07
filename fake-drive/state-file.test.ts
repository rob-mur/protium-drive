import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeDrive, FakeDriveClient } from './drive.ts';
import { slices, StateFile } from './state-file.ts';

type Items = { format: 1; items: string[] };

let dir: string;
let path: string;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fake-drive-state-'));
    path = join(dir, 'items.json');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

const open = () => new StateFile<Items>(path, () => ({ format: 1, items: [] }));
const saved = () => (JSON.parse(readFileSync(path, 'utf8')) as Items).items;

describe('a state file shared by two processes', () => {
    test('a change applies to the latest state, so no change of the other process is lost', () => {
        const first = open();
        const second = open();
        first.change((state) => void state.items.push('first'));
        second.change((state) => void state.items.push('second'));
        expect(saved()).toEqual(['first', 'second']);
        expect(first.read().items).toEqual(['first', 'second']);
    });

    test('a change through a file opened on existing state keeps each edit, a read during the change included', () => {
        open().change((state) => void state.items.push('before'));
        const reopened = open();
        reopened.change((state) => {
            state.items.push('one');
            reopened.read();
            state.items.push('two');
        });
        expect(saved()).toEqual(['before', 'one', 'two']);
    });

    test('a move through a Drive reopened on the same DIR holds', async () => {
        const drive = FakeDrive.open(dir);
        drive.add('a.txt', { type: 'file', content: new TextEncoder().encode('a') });
        drive.add('Dest', { type: 'folder' });
        const reopened = FakeDrive.open(dir);
        const client = new FakeDriveClient(reopened);
        for await (const result of client.moveNodes([reopened.nodeAt('a.txt').uid], reopened.nodeAt('Dest').uid)) expect(result.ok).toBe(true);
        expect(reopened.nodeAt('Dest/a.txt').uid).toBe(drive.nodeAt('Dest/a.txt').uid);
    });
});

describe('the text a save writes', () => {
    test('is the JSON of the state and a newline, in slices of about a mebibyte, whatever the state holds', () => {
        const many = Object.fromEntries(Array.from({ length: 30_000 }, (_, i) => [`node-${i}`, { name: `name ${i}`, gone: undefined, at: [i, null] }]));
        const state = { format: 1, empty: {}, none: [], gone: undefined, list: [1, undefined, 'two', () => 0], nested: { a: { b: [1] } }, many, last: null, when: new Date(0) };
        const parts = [...slices(state)];
        expect(parts.join('')).toBe(`${JSON.stringify(state)}\n`);
        expect(parts.length).toBeGreaterThan(1);
        for (const part of parts.slice(0, -1)) expect(part.length).toBeLessThan(2 ** 20 + 1_000);
    });

    test('of a change that waits for its save is in the file once saved resolves, and a read meanwhile sees the change', async () => {
        const file = open();
        file.changeLater((state) => void state.items.push('later'));
        expect(file.read().items).toEqual(['later']);
        await file.saved();
        expect(saved()).toEqual(['later']);
    });
});

describe('a change that waits for its save', () => {
    const temporary = () => `${path}.${process.pid}.tmp`;

    /** Waits, a turn of the event loop at a time, until `ready` holds. */
    async function until(ready: () => boolean): Promise<void> {
        for (let turn = 0; !ready(); turn++) {
            if (turn > 10_000) throw new Error('the save never reached that point');
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
    }

    test('is in the file before a change through another StateFile in this process starts', async () => {
        const first = open();
        const second = open();
        first.changeLater((state) => void state.items.push('first'));
        second.change((state) => void state.items.push('second'));
        await first.saved();
        expect(saved()).toEqual(['first', 'second']);
        expect(first.read().items).toEqual(['first', 'second']);
        expect(existsSync(`${path}.lock`)).toBe(false);
    });

    test('is in the file before a change in another process starts, which waits for it', async () => {
        open();
        const child = Bun.spawn(
            [
                'bun',
                '-e',
                `const fs = require('node:fs');
                 fs.writeFileSync(${JSON.stringify(`${path}.lock`)}, String(process.pid));
                 console.log('locked');
                 await new Promise((resolve) => setTimeout(resolve, 300));
                 fs.writeFileSync(${JSON.stringify(path)}, JSON.stringify({ format: 1, items: ['other'] }));
                 fs.rmSync(${JSON.stringify(`${path}.lock`)});`,
            ],
            { stdout: 'pipe' },
        );
        const reader = child.stdout.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('locked');
        const began = performance.now();
        open().change((state) => void state.items.push('this'));
        expect(performance.now() - began).toBeGreaterThan(200);
        expect(saved()).toEqual(['other', 'this']);
        await child.exited;
    });

    test('of a process that is gone holds nothing up', () => {
        open();
        writeFileSync(`${path}.lock`, '2147483646');
        open().change((state) => void state.items.push('this'));
        expect(saved()).toEqual(['this']);
    });

    test('that a later change overtakes does not land over it', async () => {
        const file = open();
        file.change((state) => void state.items.push(...Array.from({ length: 3_000 }, (_, i) => `${i}`.padEnd(1_000, '.'))));
        file.changeLater((state) => void state.items.push('later'));
        await until(() => (statSync(temporary(), { throwIfNoEntry: false })?.size ?? 0) > 0);
        file.change((state) => void (state.items[0] = 'changed'));
        await file.saved();
        await until(() => !existsSync(temporary()));
        expect(saved()[0]).toBe('changed');
        expect(saved().at(-1)).toBe('later');
    });

    test('stays when a later change throws, and saved resolves at once with nothing to save', async () => {
        const file = open();
        const now = async () => Promise.race([file.saved().then(() => 'saved'), Bun.sleep(100).then(() => 'waiting')]);
        expect(await now()).toBe('saved');
        file.changeLater((state) => void state.items.push('later'));
        expect(() =>
            file.change(() => {
                throw new Error('no');
            }),
        ).toThrow('no');
        expect(file.read().items).toEqual(['later']);
        expect(await now()).toBe('saved');
        expect(saved()).toEqual(['later']);
        expect(() =>
            file.changeLater(() => {
                throw new Error('no');
            }),
        ).toThrow('no');
        expect(existsSync(`${path}.lock`)).toBe(false);
    });
});
