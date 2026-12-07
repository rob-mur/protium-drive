import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
