import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { authLogin } from '../auth/login.ts';
import { createLogger } from '../logger.ts';
import { CONTROL_LINE, startReceiveArm } from '../../fake-drive/receive-arm.ts';
import { LISTING_SAVE_INTERVAL_MS } from './listing-saver.ts';

/** Files in the loaded listings the save writes. In v1.2.3 a save of this many blocked every request for about 0.5 s (#218). */
const FILES = 200_000;
/** The longest a listing save may hold up a PROPFIND that arrives while it runs (#236). */
const BUDGET_MS = 100;

const QUIET = createLogger('error');
const DIRS: string[] = [];
let serve: Bun.Subprocess<'ignore', 'ignore', 'pipe'> | undefined;
let base = '';
let control: URL;
const serveLog: string[] = [];

function scratch(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pdm-listing-save-${label}-`));
    DIRS.push(dir);
    return dir;
}

/** Signs in against the fake drive, as the user approves the sign-in in a browser. */
async function signIn(stateDir: string, driveDir: string): Promise<void> {
    let controlUrl: URL | undefined;
    let signedIn!: Promise<number>;
    await new Promise<void>((resolve) => {
        signedIn = authLogin({
            stateDir,
            logger: QUIET,
            fakeDriveDir: driveDir,
            print: (line) => {
                if (/^https:\/\/\S+$/.test(line.trim())) resolve();
            },
            onControlUrl: (url) => {
                controlUrl = url;
            },
        });
    });
    await fetch(new URL('account/approve', controlUrl!), { method: 'POST' });
    expect(await signedIn).toBe(0);
}

/**
 * Puts FILES files into `big/` and one into `small/`. Two go in through the control channel; the
 * rest are copies written straight into `drive.json`, as an add per file would rewrite the file each time.
 */
async function seedDrive(driveDir: string): Promise<void> {
    const arm = await startReceiveArm(driveDir, { print: () => {} });
    try {
        for (const path of ['big/IMG_000000.jpg', 'small/note.txt']) {
            const response = await fetch(new URL('add', arm.controlUrl), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path, type: 'file', content: 'x' }),
            });
            expect(response.status).toBe(200);
        }
    } finally {
        await arm.stop();
    }
    const path = join(driveDir, 'drive.json');
    type Node = { uid: string; name: string; revisions: { uid: string }[] };
    const state = JSON.parse(readFileSync(path, 'utf8')) as { nodes: Record<string, Node> };
    const seed = Object.values(state.nodes).find((node) => node.name === 'IMG_000000.jpg')!;
    for (let i = 1; i < FILES; i++) {
        const uid = `bulk-${i}`;
        state.nodes[uid] = {
            ...structuredClone(seed),
            uid,
            name: `IMG_${String(i).padStart(6, '0')}.jpg`,
            revisions: seed.revisions.map((revision) => ({ ...revision, uid: `${uid}-rev` })),
        };
    }
    writeFileSync(path, JSON.stringify(state));
}

/** Resolves with the first match of `pattern` in the serve's stderr so far or to come. */
async function fromLog(pattern: RegExp): Promise<RegExpMatchArray> {
    for (let attempt = 0; attempt < 1200; attempt++) {
        const match = serveLog.join('').match(pattern);
        if (match) return match;
        await Bun.sleep(50);
    }
    throw new Error(`the serve never logged ${pattern}:\n${serveLog.join('')}`);
}

/** The 20 MB floor of A6: a smaller file saves too fast for requests to meet the save (#236). */
const MIN_SAVE_BYTES = 20_000_000;

/** Sends one PROPFIND of `small/` and gives how long the answer took and when it ended, in ms. */
async function probe(): Promise<{ took: number; end: number }> {
    const start = performance.now();
    const response = await fetch(`${base}/small/`, { method: 'PROPFIND', headers: { Depth: '1' } });
    expect(response.status).toBe(207);
    await response.text();
    const end = performance.now();
    return { took: end - start, end };
}

beforeAll(async () => {
    const stateDir = scratch('state');
    const driveDir = scratch('drive');
    await signIn(stateDir, driveDir);
    await seedDrive(driveDir);
    // Its own process, as the service runs, so that only the serve's own work can hold up its answers.
    serve = Bun.spawn(
        [process.execPath, join(import.meta.dir, '../main.ts'), 'serve', '--state-dir', stateDir, '--fake-drive', driveDir, '--port', '0', '--log-level', 'info', '--no-credential'],
        { stdout: 'ignore', stderr: 'pipe' },
    );
    void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of serve.stderr) serveLog.push(decoder.decode(chunk));
    })();
    control = new URL((await fromLog(CONTROL_LINE))[1]!);
    base = (await fromLog(/Serving Proton Drive My files at (http:\/\/\S+?)\/?\s/))[1]!;
    // Loads both listings into the tree, so the next save writes all FILES entries.
    const listed = await fetch(`${base}/big/`, { method: 'PROPFIND', headers: { Depth: '1' } });
    expect(listed.status).toBe(207);
    await listed.text();
    await probe();
}, 120_000);

afterAll(async () => {
    // SIGKILL, not SIGTERM: on SIGTERM the serve saves its listings of FILES entries before it exits,
    // which on a busy runner outlasts the 5 s hook timeout (#286). The test checks only the save the
    // clock tick starts, so the save on exit is not needed.
    serve?.kill('SIGKILL');
    await serve?.exited;
    while (DIRS.length) await rm(DIRS.pop()!, { recursive: true, force: true });
});

describe('a listing save on the fake drive', () => {
    test(`a save of ${FILES} entries holds up no PROPFIND for ${BUDGET_MS} ms or more`, async () => {
        // Moving the clock to the save tick can return before the save ends (any new timer ends the wait),
        // so the probes go on until the serve logs the save too.
        let saving = true;
        const saved = fetch(new URL('clock/advance', control), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seconds: LISTING_SAVE_INTERVAL_MS / 1000 }),
        }).finally(() => {
            saving = false;
        });
        const probes: { took: number; end: number }[] = [];
        while (saving || !/Saved the listings/.test(serveLog.join(''))) probes.push(await probe());
        expect((await saved).status).toBe(200);
        const savedAt = performance.now();

        const [, bytes, ms] = await fromLog(/Saved the listings of \d+ folders to \S+: (\d+) bytes in (\d+) ms/);
        // A probe met the save if it ended after the save started.
        const during = probes.filter((p) => p.end > savedAt - Number(ms));
        const slowest = Math.max(...probes.map((p) => p.took));
        // The save covered the whole tree and lasted long enough for requests to meet it.
        expect(Number(bytes)).toBeGreaterThan(MIN_SAVE_BYTES);
        expect(during.length).toBeGreaterThanOrEqual(3);
        expect(slowest).toBeLessThan(BUDGET_MS);
    }, 120_000);
});
