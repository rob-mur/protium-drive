import { describe, expect, test } from 'bun:test';
import { RateLimitedError, ValidationError } from '@protontech/drive-sdk';

import { Backoff } from '../drive/backoff.ts';
import { PauseRefusal } from '../drive/errors.ts';
import type { Entry } from '../drive/entry.ts';
import { DriveTree } from '../drive/tree.ts';
import { PendingTrash, TRASH_CAP_MS, TRASH_DEBOUNCE_MS } from './pending-trash.ts';

const QUIET = { debug() {}, info() {}, warn() {}, error() {} };

function entry(path: string, kind: 'file' | 'folder' = 'file'): Entry {
    return { uid: `uid-${path}`, name: path.split('/').pop()!, kind } as Entry;
}

/** Timers that fire only when the test moves time on. */
function manualClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { due: number; callback: () => unknown }>();
    return {
        setTimeout: (callback: () => unknown, ms: number) => {
            const id = nextId++;
            timers.set(id, { due: now + ms, callback });
            return id;
        },
        clearTimeout: (handle: never) => void timers.delete(handle as number),
        /** Moves time on by `ms`, firing each timer that falls due, then lets the sends end. */
        async advance(ms: number) {
            const end = now + ms;
            for (;;) {
                const due = [...timers].filter(([, t]) => t.due <= end).sort(([, a], [, b]) => a.due - b.due)[0];
                if (!due) break;
                timers.delete(due[0]);
                now = due[1].due;
                due[1].callback();
            }
            now = end;
            await new Promise((resolve) => setImmediate(resolve));
        },
    };
}

/**
 * A tree holding these paths; each `trashMany` call is one batch, and a path in `refuse` fails.
 * While `hold` is set, each batch waits for its promise before the Drive answers.
 */
function treeHolding(paths: Record<string, Entry>, refuse: string[] = []) {
    const batches: string[][] = [];
    const control: { hold?: Promise<void> } = {};
    const tree = {
        backoff: new Backoff(),
        stat: async (segments: string[]) => (segments.length === 0 ? entry('', 'folder') : paths[segments.join('/')]),
        trashable: DriveTree.prototype.trashable,
        trashMany: async (entries: Entry[]) => {
            batches.push(entries.map((e) => e.uid));
            await control.hold;
            return entries.filter((e) => refuse.includes(e.uid)).map((e) => ({ entry: e, error: new Error('refused') }));
        },
    } as unknown as DriveTree;
    return { tree, batches, control };
}

function setup(paths: Record<string, Entry>, refuse: string[] = []) {
    const clock = manualClock();
    const { tree, batches, control } = treeHolding(paths, refuse);
    const warnings: string[] = [];
    const infos: string[] = [];
    const logger = { ...QUIET, info: (line: string) => infos.push(line), warn: (line: string) => warnings.push(line) };
    const pending = new PendingTrash({ tree, logger, ...clock });
    return { clock, pending, batches, warnings, infos, tree, control };
}

const PHOTOS = {
    Photos: entry('Photos', 'folder'),
    'Photos/beach.jpg': entry('Photos/beach.jpg'),
    'Photos/hill.jpg': entry('Photos/hill.jpg'),
    'Notes/a.txt': entry('Notes/a.txt'),
};

describe('PendingTrash', () => {
    test('a deleted file is hidden at once and sent in one batch 2 s after the last delete', async () => {
        const { clock, pending, batches } = setup(PHOTOS);
        await pending.add(['Photos', 'beach.jpg']);
        expect(pending.hides(['Photos', 'beach.jpg'])).toBe(true);
        await clock.advance(TRASH_DEBOUNCE_MS - 1);
        await pending.add(['Photos', 'hill.jpg']);
        await clock.advance(TRASH_DEBOUNCE_MS - 1);
        expect(batches).toEqual([]);
        await clock.advance(1);
        expect(batches).toEqual([['uid-Photos/beach.jpg', 'uid-Photos/hill.jpg']]);
        expect(pending.hides(['Photos', 'beach.jpg'])).toBe(false);
    });

    test('deletes that keep coming are sent 30 s after the first', async () => {
        const many: Record<string, Entry> = {};
        for (let i = 0; i < 40; i++) many[`Many/${i}`] = entry(`Many/${i}`);
        const { clock, pending, batches } = setup(many);
        await pending.add(['Many', '0']);
        // A delete each second keeps the debounce from firing.
        for (let i = 1; i < 30; i++) {
            await clock.advance(1_000);
            await pending.add(['Many', String(i)]);
        }
        expect(batches).toEqual([]);
        await clock.advance(TRASH_CAP_MS - 29_000);
        expect(batches).toEqual([Array.from({ length: 30 }, (_, i) => `uid-Many/${i}`)]);
    });

    test('a folder delete takes in its pending children, and the batch trashes the folder alone', async () => {
        const { clock, pending, batches } = setup(PHOTOS);
        await pending.add(['Photos', 'beach.jpg']);
        await pending.add(['Photos', 'hill.jpg']);
        await pending.add(['Photos']);
        expect(pending.hides(['Photos', 'beach.jpg'])).toBe(true);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(batches).toEqual([['uid-Photos']]);
    });

    test('a delete of a path inside a pending folder is not found, and the batch still trashes the folder alone', async () => {
        const { clock, pending, batches } = setup(PHOTOS);
        await pending.add(['Photos']);
        await expect(pending.add(['Photos', 'beach.jpg'])).rejects.toMatchObject({ status: 404 });
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(batches).toEqual([['uid-Photos']]);
    });

    test('sendTouching sends the pending trash of that path before the write goes on', async () => {
        const { pending, batches } = setup(PHOTOS);
        await pending.add(['Photos', 'beach.jpg']);
        await pending.add(['Notes', 'a.txt']);
        await pending.sendTouching(['Photos', 'beach.jpg']);
        expect(batches).toEqual([['uid-Photos/beach.jpg']]);
        expect(pending.hides(['Notes', 'a.txt'])).toBe(true);
    });

    test('a write to the parent folder of a pending file sends it first', async () => {
        const { pending, batches } = setup(PHOTOS);
        await pending.add(['Photos', 'beach.jpg']);
        await pending.sendTouching(['Photos']);
        expect(batches).toEqual([['uid-Photos/beach.jpg']]);
    });

    test('send at shutdown sends everything pending, and no timer sends it again', async () => {
        const { clock, pending, batches } = setup(PHOTOS);
        await pending.add(['Photos', 'beach.jpg']);
        await pending.add(['Notes', 'a.txt']);
        await pending.send();
        expect(batches).toEqual([['uid-Photos/beach.jpg', 'uid-Notes/a.txt']]);
        await clock.advance(TRASH_CAP_MS);
        expect(batches).toHaveLength(1);
    });

    test('a failed batch logs one warning that names the files, and shows them again', async () => {
        const { clock, pending, warnings } = setup(PHOTOS, ['uid-Photos/beach.jpg', 'uid-Photos/hill.jpg']);
        await pending.add(['Photos', 'beach.jpg']);
        await pending.add(['Photos', 'hill.jpg']);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('/Photos/beach.jpg');
        expect(warnings[0]).toContain('/Photos/hill.jpg');
        expect(warnings[0]).toContain('refused');
        expect(pending.hides(['Photos', 'beach.jpg'])).toBe(false);
        expect(pending.hides(['Photos', 'hill.jpg'])).toBe(false);
    });

    /** The one warning when the Drive refuses beach.jpg and hill.jpg, in one batch, with these errors. */
    async function warningFor(beach: Error, hill: Error) {
        const { clock, pending, warnings, infos, tree } = setup(PHOTOS);
        const errors: Record<string, Error> = { 'uid-Photos/beach.jpg': beach, 'uid-Photos/hill.jpg': hill };
        tree.trashMany = async (entries: Entry[]) => entries.map((entry) => ({ entry, error: errors[entry.uid]! }));
        await pending.add(['Photos', 'beach.jpg']);
        await pending.add(['Photos', 'hill.jpg']);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(warnings).toHaveLength(1);
        expect(infos).toEqual([]);
        return warnings[0]!;
    }

    test('the warning gives Proton\'s code for each refused entry that has one', async () => {
        const warning = await warningFor(new ValidationError('Too many children in trash', 200300), new ValidationError('Trash is busy', 2501));
        expect(warning).toContain('code 200300: Too many children in trash');
        expect(warning).toContain('code 2501: Trash is busy');
    });

    test('a refusal Proton sends with no code gives its message and no code text', async () => {
        const warning = await warningFor(new ValidationError('Trash is busy'), new ValidationError('Trash is busy'));
        expect(warning).toContain('Trash is busy');
        expect(warning).not.toContain('code');
        expect(warning).not.toContain('undefined');
    });

    test('entries refused with the same code show that code once', async () => {
        const warning = await warningFor(new ValidationError('Too many children in trash', 200300), new ValidationError('Too many children in trash', 200300));
        expect(warning.split('code 200300')).toHaveLength(2);
    });

    test('a batch the rate-limit pause refuses logs no second rate-limit warning, and still says the files show again', async () => {
        const { clock, pending, warnings, infos, tree } = setup(PHOTOS);
        tree.trashMany = async (entries: Entry[]) => entries.map((entry) => ({ entry, error: new PauseRefusal(30) }));
        await pending.add(['Photos', 'beach.jpg']);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(warnings).toEqual([]);
        expect(infos).toHaveLength(1);
        expect(infos[0]).toContain('/Photos/beach.jpg');
        expect(infos[0]).toContain('show again');
        expect(infos[0]).not.toContain('rate limit:');
    });

    test('in a batch refused partly by the pause, the entries refused for another reason still warn', async () => {
        const { clock, pending, warnings, infos, tree } = setup(PHOTOS);
        const errors: Record<string, Error> = { 'uid-Photos/beach.jpg': new PauseRefusal(30), 'uid-Photos/hill.jpg': new ValidationError('Trash is busy', 2501) };
        tree.trashMany = async (entries: Entry[]) => entries.map((entry) => ({ entry, error: errors[entry.uid]! }));
        await pending.add(['Photos', 'beach.jpg']);
        await pending.add(['Photos', 'hill.jpg']);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('/Photos/hill.jpg');
        expect(warnings[0]).toContain('code 2501: Trash is busy');
        expect(warnings[0]).not.toContain('beach.jpg');
        expect(warnings[0]).not.toContain('rate limit');
        expect(infos).toHaveLength(1);
        expect(infos[0]).toContain('/Photos/beach.jpg');
    });

    test('a delete during a Proton cool-down is refused with the 503, and nothing waits', async () => {
        const { clock, pending, batches, tree } = setup(PHOTOS);
        tree.backoff.note(new RateLimitedError('slow down'));
        await expect(pending.add(['Photos', 'beach.jpg'])).rejects.toMatchObject({ status: 503, retryAfterSeconds: 30 });
        expect(pending.hides(['Photos', 'beach.jpg'])).toBe(false);
        await clock.advance(TRASH_CAP_MS);
        expect(batches).toEqual([]);
    });

    test('a folder delete leaves a pending sibling whose name starts the same', async () => {
        const { clock, pending, batches } = setup({ Docs: entry('Docs', 'folder'), 'Docs2/x.txt': entry('Docs2/x.txt') });
        await pending.add(['Docs2', 'x.txt']);
        await pending.add(['Docs']);
        expect(pending.hides(['Docs2', 'x.txt'])).toBe(true);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(batches).toEqual([['uid-Docs2/x.txt', 'uid-Docs']]);
    });

    test('a write inside a pending folder sends the folder first', async () => {
        const { pending, batches } = setup(PHOTOS);
        await pending.add(['Photos']);
        await pending.sendTouching(['Photos', 'in.txt']);
        expect(batches).toEqual([['uid-Photos']]);
    });

    test('a send that empties the pending trash leaves no timer to split the next rm -r', async () => {
        const { clock, pending, batches } = setup(PHOTOS);
        await pending.add(['Photos', 'beach.jpg']);
        await clock.advance(1_000);
        await pending.add(['Photos', 'hill.jpg']);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(batches).toEqual([['uid-Photos/beach.jpg', 'uid-Photos/hill.jpg']]);
        // The first cap would have fallen due at 30 s; the next delete must wait for its own debounce.
        await clock.advance(TRASH_CAP_MS - 1_000 - TRASH_DEBOUNCE_MS - 1_000);
        await pending.add(['Notes', 'a.txt']);
        await clock.advance(TRASH_DEBOUNCE_MS - 1);
        expect(batches).toHaveLength(1);
        await clock.advance(1);
        expect(batches).toEqual([['uid-Photos/beach.jpg', 'uid-Photos/hill.jpg'], ['uid-Notes/a.txt']]);
    });

    test('a batch in flight stays hidden, and a write to its path waits until the Drive answers', async () => {
        const { clock, pending, batches, control } = setup(PHOTOS);
        let answer!: () => void;
        control.hold = new Promise((resolve) => (answer = resolve));
        await pending.add(['Photos', 'beach.jpg']);
        await clock.advance(TRASH_DEBOUNCE_MS);
        expect(batches).toEqual([['uid-Photos/beach.jpg']]);
        expect(pending.hides(['Photos', 'beach.jpg'])).toBe(true);

        let written = false;
        const write = pending.sendTouching(['Photos', 'beach.jpg']).then(() => (written = true));
        await new Promise((resolve) => setImmediate(resolve));
        expect(written).toBe(false);

        answer();
        await write;
        expect(pending.hides(['Photos', 'beach.jpg'])).toBe(false);
    });
});
