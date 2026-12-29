import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rm as rmAsync } from 'node:fs/promises';

import { afterEach, describe, expect, test } from 'bun:test';

import { authLogin } from './auth/login.ts';
import { LISTING_CACHE_FILE_NAME, ListingCacheFile, type ListingSnapshot } from './drive/listing-cache.ts';
import { LISTING_SAVE_INTERVAL_MS } from './drive/listing-saver.ts';
import { createLogger } from './logger.ts';
import { saveListings, serveCommand, NOT_SIGNED_IN, LOOPBACK_WARNING, NEEDS_LOGIN, REFUSED_SESSION } from './serve.ts';
import { SessionFileStore } from './session/store.ts';
import type { Clock } from '../fake-drive/clock.ts';
import { CONTROL_LINE, startReceiveArm } from '../fake-drive/receive-arm.ts';

const DIRS: string[] = [];
const QUIET = createLogger('error');

/**
 * The budget for a test that signs in against the fake drive and serves. The
 * sign-in alone has taken over 5 s, bun's default, on a loaded CI runner (#287).
 */
const SIGN_IN_TIMEOUT_MS = 60_000;

function scratch(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pdm-serve-${label}-XXXXXX`));
    DIRS.push(dir);
    return dir;
}

afterEach(async () => {
    while (DIRS.length) {
        const dir = DIRS.pop()!;
        await rmAsync(dir, { recursive: true, force: true }).catch(() => {});
    }
});

/** Signs in against the fake drive, as the user approves the sign-in in a browser. Returns the control channel. */
async function signIn(stateDir: string, driveDir: string): Promise<URL> {
    let controlUrl: URL | undefined;
    let signedIn!: Promise<void>;
    const urlSeen = new Promise<void>((resolve) => {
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
        }).then((code) => {
            expect(code).toBe(0);
        });
    });
    await urlSeen;
    await fetch(new URL('account/approve', controlUrl!), { method: 'POST' });
    // The sign-in holds the state lock until it has saved the session.
    await signedIn;
    return controlUrl!;
}

/**
 * Writes nodes into the Drive before any sign-in: the login's Receive arm stops
 * with the login, so the control channel is only good for seeding up front.
 */
async function seedDrive(driveDir: string, nodes: { path: string; type: 'folder' | 'file'; contentBase64?: string }[]): Promise<void> {
    const arm = await startReceiveArm(driveDir);
    try {
        for (const node of nodes) {
            const response = await fetch(new URL('add', arm.controlUrl), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(node),
            });
            expect(response.status).toBe(200);
        }
    } finally {
        await arm.stop();
    }
}

describe('serveCommand', () => {
    test('the needs-login status is 3', () => {
        expect(NEEDS_LOGIN).toBe(3);
    });

    test('refuses to start without a session, naming auth login, and exits with the needs-login status', async () => {
        const stateDir = scratch('empty');
        const driveDir = scratch('drive');
        const errors: string[] = [];
        const logger = { ...QUIET, error: (line: string) => errors.push(line) };

        const code = await serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir });

        expect(code).toBe(NEEDS_LOGIN);
        expect(errors).toEqual([NOT_SIGNED_IN]);
    });

    test('refuses to start on a session Proton refused, saying so, and exits with the needs-login status', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await signIn(stateDir, driveDir);
        const store = new SessionFileStore(stateDir);
        const stored = (await store.load())!;
        await store.save({ ...stored, refreshRejectedAt: '2026-11-11T10:00:00.000Z' });
        const errors: string[] = [];
        const logger = { ...QUIET, error: (line: string) => errors.push(line) };

        const code = await serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir });

        expect(code).toBe(NEEDS_LOGIN);
        expect(errors).toEqual([REFUSED_SESSION('2026-11-11T10:00:00.000Z')]);
    }, SIGN_IN_TIMEOUT_MS);

    test('serves an empty Drive: the root listing is empty', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const lines: string[] = [];
        const logger = { ...QUIET, info: (line: string) => lines.push(line) };
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        const servingLine = await waitFor(lines, 'Serving Proton Drive');
        const url = servingLine!.match(/https?:\/\/\S+/)![0];

        const propfind = await fetch(url, { method: 'PROPFIND', headers: { Depth: '1' } });
        const body = await propfind.text();
        abort.abort();
        expect(await serving).toBe(0);

        expect(propfind.status).toBe(207);
        expect(body).toContain('<D:multistatus');
        // The root is there; it has no children to list.
        expect(body).toContain('resourcetype><D:collection');
        expect(body.split('<D:response>').length - 1).toBe(1);
    }, SIGN_IN_TIMEOUT_MS);

    test('logs one line per request to stderr, level via PDM_LOG_LEVEL', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        const servingLine = await waitFor(infos, 'Serving Proton Drive');
        await fetch(servingLine!.match(/https?:\/\/\S+/)![0], { method: 'OPTIONS' });
        await fetch(`${servingLine!.match(/https?:\/\/\S+/)![0]}nope`, { method: 'PROPFIND', headers: { Depth: '0' } });
        abort.abort();
        await serving;

        const requestLines = infos.filter((line) => line.includes('->'));
        expect(requestLines.some((line) => line.startsWith('OPTIONS / -> 200'))).toBeTrue();
        expect(requestLines.some((line) => line.startsWith('PROPFIND /nope -> 404'))).toBeTrue();
    }, SIGN_IN_TIMEOUT_MS);

    test('warns when the host is not loopback: the traffic is not encrypted', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const warns: string[] = [];
        const logger = { ...QUIET, warn: (line: string) => warns.push(line) };
        const serving = serveCommand({ stateDir, host: '0.0.0.0', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal, credential: 'a-credential' });
        await waitFor(warns, 'unencrypted');
        abort.abort();
        expect(await serving).toBe(0);
        expect(warns).toContain(LOOPBACK_WARNING('0.0.0.0'));
    }, SIGN_IN_TIMEOUT_MS);

    test('never warns for the loopback hosts', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const warns: string[] = [];
        const infos: string[] = [];
        const logger = { ...QUIET, warn: (line: string) => warns.push(line), info: (line: string) => infos.push(line) };
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        await waitFor(infos, 'Serving Proton Drive');
        abort.abort();
        expect(await serving).toBe(0);
        expect(warns).toEqual([]);
    }, SIGN_IN_TIMEOUT_MS);

    test('PUT writes a new file with one revision, its media type, and its size declared first', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos', type: 'folder' }]);
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        const url = (await waitFor(infos, 'Serving Proton Drive'))!.match(/https?:\/\/\S+/)![0];

        const put = await fetch(new URL('Photos/beach.jpg', url), {
            method: 'PUT',
            headers: { 'Content-Length': '12', 'Content-Type': 'image/jpeg' },
            body: 'sand and sea',
        });
        abort.abort();
        await serving;

        expect(put.status).toBe(201);
        const beach = driveNode(driveDir, 'beach.jpg');
        expect(beach.revisions).toHaveLength(1);
        expect(beach.revisions[0].mediaType).toBe('image/jpeg');
        expect(beach.revisions[0].declaredSize).toBe(12);
        const content = readFileSync(join(driveDir, 'blobs', beach.revisions[0].blob));
        expect(content.toString()).toBe('sand and sea');
    }, SIGN_IN_TIMEOUT_MS);

    test('PUT over an existing file adds a revision and keeps the old content', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand and sea') }]);
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        const url = (await waitFor(infos, 'Serving Proton Drive'))!.match(/https?:\/\/\S+/)![0];

        const put = await fetch(new URL('Photos/beach.jpg', url), {
            method: 'PUT',
            headers: { 'Content-Length': '12' },
            body: 'sand and snow',
        });
        abort.abort();
        await serving;

        expect(put.status).toBe(204);
        const beach = driveNode(driveDir, 'beach.jpg');
        expect(beach.revisions).toHaveLength(2);
        const old = readFileSync(join(driveDir, 'blobs', beach.revisions[0].blob));
        expect(old.toString()).toBe('sand and sea');
        const now = readFileSync(join(driveDir, 'blobs', beach.revisions[1].blob));
        expect(now.toString()).toBe('sand and snow');
    }, SIGN_IN_TIMEOUT_MS);

    test('a write tells the Drive its size before it sends the bytes', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos', type: 'folder' }]);
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        const url = (await waitFor(infos, 'Serving Proton Drive'))!.match(/https?:\/\/\S+/)![0];

        await fetch(new URL('Photos/beach.jpg', url), {
            method: 'PUT',
            headers: { 'Content-Length': '12' },
            body: 'sand and sea',
        });
        abort.abort();
        await serving;

        const beach = driveNode(driveDir, 'beach.jpg');
        expect(beach.revisions[0].declaredSize).toBe(12);
    }, SIGN_IN_TIMEOUT_MS);

    test('--root serves one folder of My files as the root', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [
            { path: '/Photos/immich', type: 'folder' },
            { path: '/Documents', type: 'folder' },
            { path: '/Photos/immich/beach.jpg', type: 'file', contentBase64: btoa('sand and sea') },
        ]);
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const serving = serveCommand({
            stateDir,
            host: '127.0.0.1',
            port: 0,
            logger,
            fakeDriveDir: driveDir,
            root: 'Photos/immich',
            signal: abort.signal,
        });
        const servingLine = (await waitFor(infos, 'Serving Proton Drive'))!;
        expect(servingLine).toContain('folder /Photos/immich');
        const url = servingLine.match(/https?:\/\/\S+/)![0];

        const propfind = await fetch(url, { method: 'PROPFIND', headers: { Depth: '1' } });
        const body = await propfind.text();
        const beach = await fetch(new URL('beach.jpg', url), { method: 'GET' });
        abort.abort();
        expect(await serving).toBe(0);

        expect(propfind.status).toBe(207);
        // The listing shows only the served folder's child, not the rest of My files.
        expect(body).toContain('beach.jpg');
        expect(body).not.toContain('Documents');
        expect(beach.status).toBe(200);
        expect(await beach.text()).toBe('sand and sea');
    }, SIGN_IN_TIMEOUT_MS);

    test('--root on a folder that does not exist fails the first request naming it', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand and sea') }]);
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const serving = serveCommand({
            stateDir,
            host: '127.0.0.1',
            port: 0,
            logger,
            fakeDriveDir: driveDir,
            root: 'Photos/immich',
            signal: abort.signal,
        });
        const url = (await waitFor(infos, 'Serving Proton Drive'))!.match(/https?:\/\/\S+/)![0];

        const propfind = await fetch(url, { method: 'PROPFIND', headers: { Depth: '1' } });
        abort.abort();
        expect(await serving).toBe(0);

        expect(propfind.status).toBe(500);
        expect(await propfind.text()).toContain('Root folder /Photos/immich does not exist in My files');
    }, SIGN_IN_TIMEOUT_MS);

    test('a second serve on one state directory is refused, naming the first pid', async () => {        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const first = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        await waitFor(infos, 'Serving Proton Drive');

        let secondError: unknown;
        try {
            await serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger: QUIET, fakeDriveDir: scratch('other') });
        } catch (error: unknown) {
            secondError = error;
        }
        abort.abort();
        expect(await first).toBe(0);
        expect(String(secondError)).toContain(`pid ${process.pid}`);
        expect(String(secondError)).toContain(stateDir);
    }, SIGN_IN_TIMEOUT_MS);

    test('a refused refresh answers that request 401, then stops the serve with the needs-login status', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand and sea') }]);
        await signIn(stateDir, driveDir);
        const infos: string[] = [];
        const errors: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line), error: (line: string) => errors.push(line) };
        const controlSeen = captureControlUrl();
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir });
        const url = (await waitFor(infos, 'Serving Proton Drive'))!.match(/https?:\/\/\S+/)![0];
        const control = await controlSeen;

        // A healthy listing of the root first, so the serve really had a working session.
        // (Listing /Photos only afterwards: the SDK's in-memory cache would answer a repeat
        // listing with no Drive call at all, and the point here is the Drive call.)
        const healthy = await fetch(url, { method: 'PROPFIND', headers: { Depth: '0' } });
        expect(healthy.status).toBe(207);

        // Proton refuses the next refresh, and the access token expires, as the scenario does.
        await fetch(new URL('account/refuse-next-refresh', control), { method: 'POST' });
        await fetch(new URL('account/expire', control), { method: 'POST' });

        const first = await fetch(new URL('Photos', url), { method: 'PROPFIND', headers: { Depth: '1' } });
        const firstBody = await first.text();

        // The serve stops on its own: no abort.
        expect(await serving).toBe(NEEDS_LOGIN);
        expect(errors.filter((line) => line.includes('Proton refused the stored session'))).toHaveLength(1);
        expect(first.status).toBe(401);
        expect(firstBody).toContain('Proton refused the stored session');
        // The listener is gone with the serve.
        expect(await fetch(url).then(() => 'answered', () => 'refused')).toBe('refused');
        // The account saw exactly one refresh, and it was the refused one.
        const account = JSON.parse(readFileSync(join(driveDir, 'account.json'), 'utf8')) as { refreshes: { used: string; outcome: string }[] };
        expect(account.refreshes).toEqual([{ used: 'refresh-1', outcome: 'refused' }]);
        // The session file keeps the refused session, marked.
        expect(readFileSync(join(stateDir, 'session.json'), 'utf8')).toContain('refreshRejectedAt');
        // The serve still stopped in order, so it saved its listings and the event they are true up to.
        expect((await new ListingCacheFile(stateDir).read())?.rootUid).toBeString();
    }, SIGN_IN_TIMEOUT_MS);

    test("under --fake-drive, gives onListening the fake drive's clock, the one the control channel moves", async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const controlSeen = captureControlUrl();
        let listening!: (clock: Clock | undefined) => void;
        const listened = new Promise<Clock | undefined>((resolve) => (listening = resolve));
        const serving = serveCommand({
            stateDir,
            host: '127.0.0.1',
            port: 0,
            logger: QUIET,
            fakeDriveDir: driveDir,
            signal: abort.signal,
            onListening: (_url, clock) => listening(clock),
        });
        const clock = await listened;
        const control = await controlSeen;

        expect(clock).toBeDefined();
        const before = clock!.now();
        await fetch(new URL('clock/advance', control), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seconds: 60 }),
        });
        abort.abort();
        expect(await serving).toBe(0);
        expect(clock!.now() - before).toBe(60_000);
    }, SIGN_IN_TIMEOUT_MS);

    test('a failed overwrite refuses the DELETE for 60 s on the Drive clock, then frees it', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand and sea') }]);
        await signIn(stateDir, driveDir);
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line) };
        const controlSeen = captureControlUrl();
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        const url = (await waitFor(infos, 'Serving Proton Drive'))!.match(/https?:\/\/\S+/)![0];
        const control = await controlSeen;

        // The Drive fails the next upload of the file part-way, as a scenario does.
        await fetch(new URL('faults', control), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'upload-part-way', operation: 'getFileRevisionUploader', path: 'Photos/beach.jpg' }),
        });
        const failed = await fetch(new URL('Photos/beach.jpg', url), {
            method: 'PUT',
            headers: { 'Content-Length': '13' },
            body: 'sand and snow',
        });
        expect(failed.ok).toBe(false);

        const refused = await fetch(new URL('Photos/beach.jpg', url), { method: 'DELETE' });
        expect(refused.status).toBe(423);
        const kept = await fetch(new URL('Photos/beach.jpg', url), { method: 'GET' });
        expect(await kept.text()).toBe('sand and sea');

        await fetch(new URL('clock/advance', control), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seconds: 61 }),
        });
        const freed = await fetch(new URL('Photos/beach.jpg', url), { method: 'DELETE' });
        expect(freed.status).toBe(204);
        // The serve stops inside the 2 s the delete waits, and sends it to the Drive as it stops.
        abort.abort();
        expect(await serving).toBe(0);

        expect(driveNode(driveDir, 'beach.jpg').trashed).toBeDefined();
    }, SIGN_IN_TIMEOUT_MS);
});

describe('serveCommand listing cache', () => {
    /** Serves until `use` is done with the URL, then stops the serve as SIGTERM would. */
    async function serveOnce(stateDir: string, driveDir: string, use: (url: string) => Promise<void>, warns: string[] = []): Promise<void> {
        const abort = new AbortController();
        const infos: string[] = [];
        const logger = { ...QUIET, info: (line: string) => infos.push(line), warn: (line: string) => warns.push(line) };
        const serving = serveCommand({ stateDir, host: '127.0.0.1', port: 0, logger, fakeDriveDir: driveDir, signal: abort.signal });
        const url = (await waitFor(infos, 'Serving Proton Drive'))!.match(/https?:\/\/\S+/)![0];
        try {
            await use(url);
        } finally {
            abort.abort();
            expect(await serving).toBe(0);
        }
    }

    async function names(url: string, path: string): Promise<string[]> {
        const response = await fetch(new URL(path, url), { method: 'PROPFIND', headers: { Depth: '1' } });
        expect(response.status).toBe(207);
        return [...(await response.text()).matchAll(/<D:displayname>([^<]*)</g)].map((match) => match[1]!).sort();
    }

    test('a serve that stops saves the listings it loaded to listing-cache.json, mode 0600', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand') }]);
        await signIn(stateDir, driveDir);
        await serveOnce(stateDir, driveDir, async (url) => {
            await names(url, 'Photos/');
        });

        const file = join(stateDir, LISTING_CACHE_FILE_NAME);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        const saved = await new ListingCacheFile(stateDir).read();
        const listed = [...saved!.listings.values()].flat().map((entry) => entry.name).sort();
        expect(listed).toEqual(['Photos', 'beach.jpg']);
    }, SIGN_IN_TIMEOUT_MS);

    test('a running serve saves the listings it loaded within one save interval, before any stop', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand') }]);
        await signIn(stateDir, driveDir);
        const controlSeen = captureControlUrl();
        let savedWhileRunning: ListingSnapshot | undefined;
        await serveOnce(stateDir, driveDir, async (url) => {
            const control = await controlSeen;
            await names(url, 'Photos/');
            expect(existsSync(join(stateDir, LISTING_CACHE_FILE_NAME))).toBe(false);
            await fetch(new URL('clock/advance', control), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seconds: LISTING_SAVE_INTERVAL_MS / 1000 }),
            });
            savedWhileRunning = await new ListingCacheFile(stateDir).read();
        });

        const listed = [...savedWhileRunning!.listings.values()].flat().map((entry) => entry.name).sort();
        expect(listed).toEqual(['Photos', 'beach.jpg']);
    }, SIGN_IN_TIMEOUT_MS);

    test('a serve that cannot save the listings warns and still exits 0', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand') }]);
        await signIn(stateDir, driveDir);
        const warns: string[] = [];
        await serveOnce(
            stateDir,
            driveDir,
            async (url) => {
                await names(url, 'Photos/');
                // A directory in the file's place makes the final rename fail.
                mkdirSync(join(stateDir, LISTING_CACHE_FILE_NAME));
            },
            warns,
        );

        expect(warns.some((line) => line.startsWith('Could not save the listings'))).toBe(true);
    }, SIGN_IN_TIMEOUT_MS);

    test('with no event read yet, nothing is saved; once one is read, the listings are saved with it', async () => {
        const stateDir = scratch('state');
        const cacheFile = new ListingCacheFile(stateDir);
        const tree = { snapshot: () => ({ rootUid: 'root', eventScopeId: 'volume-1', listings: new Map([['root', []]]) }) };
        await saveListings(cacheFile, tree as never, { lastEventId: undefined } as never, QUIET);
        expect(existsSync(join(stateDir, LISTING_CACHE_FILE_NAME))).toBe(false);
        await saveListings(cacheFile, tree as never, { lastEventId: 'event-3' } as never, QUIET);
        expect((await cacheFile.read())?.lastEventId).toBe('event-3');
    });

    test('each save logs the folders, the bytes and the milliseconds it took', async () => {
        const stateDir = scratch('state');
        const cacheFile = new ListingCacheFile(stateDir);
        const tree = { snapshot: () => ({ rootUid: 'root', eventScopeId: 'volume-1', listings: new Map([['root', []], ['photos', []]]) }) };
        const infos: string[] = [];
        await saveListings(cacheFile, tree as never, { lastEventId: 'event-3' } as never, { ...QUIET, info: (line: string) => infos.push(line) });
        const size = statSync(join(stateDir, LISTING_CACHE_FILE_NAME)).size;
        expect(infos).toEqual([expect.stringMatching(new RegExp(`^Saved the listings of 2 folders to ${cacheFile.filePath}: ${size} bytes in \\d+ ms$`))]);
    });

    test('a restarted serve shows what changed in the Drive while it was down', async () => {
        const stateDir = scratch('state');
        const driveDir = scratch('drive');
        await seedDrive(driveDir, [{ path: '/Photos/beach.jpg', type: 'file', contentBase64: btoa('sand') }]);
        await signIn(stateDir, driveDir);
        await serveOnce(stateDir, driveDir, async (url) => {
            expect(await names(url, 'Photos/')).toContain('beach.jpg');
        });
        await seedDrive(driveDir, [{ path: '/Photos/sun.jpg', type: 'file', contentBase64: btoa('sun') }]);

        await serveOnce(stateDir, driveDir, async (url) => {
            expect(await names(url, 'Photos/')).toEqual(['Photos', 'beach.jpg', 'sun.jpg']);
        });
    }, SIGN_IN_TIMEOUT_MS);
});

/**
 * Captures the fake-drive control channel's URL line from stderr: the serve's
 * Receive arm prints it straight to the process stderr, which the tests do not
 * otherwise see.
 */
function captureControlUrl(): Promise<URL> {
    return new Promise((resolve) => {
        const original = process.stderr.write.bind(process.stderr);
        let captured = '';
        process.stderr.write = ((chunk: Uint8Array | string, ...rest: unknown[]) => {
            captured += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            const match = CONTROL_LINE.exec(captured);
            if (match) {
                process.stderr.write = original;
                resolve(new URL(match[1]!));
            }
            return true;
        }) as typeof process.stderr.write;
    });
}

/** The node named `name` in the fake drive's persisted state, for looking at it from the outside. */
function driveNode(driveDir: string, name: string): { trashed?: string; revisions: { blob: string; declaredSize: number | null; mediaType: string }[] } {
    const state = JSON.parse(readFileSync(join(driveDir, 'drive.json'), 'utf8')) as {
        nodes: Record<string, { name: string; trashed?: string; revisions: { blob: string; declaredSize: number | null; mediaType: string }[] }>;
    };
    const found = Object.values(state.nodes).find((node) => node.name === name);
    expect(found).toBeDefined();
    return found!;
}

async function waitFor(lines: string[], part: string): Promise<string | undefined> {
    for (let i = 0; i < 500; i++) {
        const line = lines.find((l) => l.includes(part));
        if (line !== undefined) {
            return line;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return undefined;
}
