import type { Logger } from '../vendor/proton-drive-sdk-account';

import type { Clock } from '../fake-drive/clock.ts';

import { AccountSpace } from './drive/account-space';
import { EventWatcher } from './drive/events';
import { Backoff } from './drive/backoff';
import { ListingCacheFile } from './drive/listing-cache';
import { ListingSaver } from './drive/listing-saver';
import { DriveTree } from './drive/tree';
import { acquireStateLock } from './session/lock';
import type { FileCredentials } from './session/credentials';
import { connect } from './proton/connect';
import { guardAccess } from './webdav/access';
import { createWebDavHandler } from './webdav/handler';
import { FailedPutGuard, FAILED_PUT_GUARD_MS } from './webdav/guard';
import { parsePath } from './webdav/paths';
import { PendingTrash } from './webdav/pending-trash';
import { startServer, type RunningServer } from './webdav/server';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 7395;

/** The exit status of a serve that needs `auth login` first: a user service stops on it instead of restarting. */
export const NEEDS_LOGIN = 3;

export const NOT_SIGNED_IN = 'Not signed in to Proton. Run "protium-drive auth login" first.';
export const REFUSED_SESSION = (rejectedAt: string) =>
    `Proton refused the stored session at ${rejectedAt}. Run "protium-drive auth login" again.`;
export const LOOPBACK_WARNING = (host: string) =>
    `Listening on ${host}: the credential and your files cross the network unencrypted. Prefer 127.0.0.1.`;
export const NO_CREDENTIAL_OFF_LOOPBACK = (host: string) =>
    `--no-credential is for a serve on loopback only: on ${host}, anyone who can reach the port would get full access to your Drive. Drop --no-credential or listen on 127.0.0.1.\n`;
export const CREDENTIAL_NOTICE = (path: string) => `A client must send the credential in ${path} as "Authorization: Bearer CREDENTIAL".`;

export type ServeOptions = {
    stateDir: string;
    host: string;
    port: number;
    logger: Logger;
    /** The fake drive's directory (`--fake-drive`): the Drive then comes from the Receive arm. */
    fakeDriveDir?: string;
    /** A folder of My files to serve as the root (`--root`), for example `Photos/immich`. */
    root?: string;
    /** Resolves when the serve should stop; SIGINT and SIGTERM resolve it. */
    signal?: AbortSignal;
    /**
     * A secret every request must carry as `Authorization: Bearer`. The mount sets a fresh one
     * each run and hands it to rclone; a standalone serve takes it from `--credential-file` or the
     * file it makes in the state folder. Unset (`--no-credential`), only the Host check guards the
     * port, so the caller must keep `host` on loopback.
     */
    credential?: string;
    /** The file a standalone serve read `credential` from, named in a log line for the user. */
    credentialFile?: string;
    /**
     * Called once the server listens, with the URL it answers on, and the fake drive's clock
     * under `--fake-drive` (undefined on the real clock).
     */
    onListening?: (url: URL, clock?: Clock) => void;
};

/**
 * Serves Proton Drive over WebDAV until the signal comes. It takes the state
 * lock, loads the session and refuses to start without one. Every request must name
 * loopback or the listen address in its Host header (so a web page cannot reach it by
 * DNS rebinding), and must carry `credential` when one is set.
 *
 * Without a usable session it exits with NEEDS_LOGIN, at the start or when Proton refuses
 * the session while it runs. Then the request that met the refusal still gets its 401.
 */
export async function serveCommand(options: ServeOptions): Promise<number> {
    const { stateDir, host, port, logger, signal } = options;
    const release = await acquireStateLock(stateDir);
    try {
        const connection = await connect({ stateDir, logger, fakeDriveDir: options.fakeDriveDir });
        try {
            await connection.auth.loadSession();
            const problem = authProblem(connection.credentials);
            if (problem) {
                logger.error(problem);
                return NEEDS_LOGIN;
            }
            const refused = new Promise<'refused'>((resolve) =>
                connection.credentials.on('sessionInfoChanged', () => {
                    if (authProblem(connection.credentials)) resolve('refused');
                }),
            );
            if (!isLoopback(host)) {
                logger.warn(LOOPBACK_WARNING(host));
            }
            const sdk = await connection.createDriveClient();
            const cacheFile = new ListingCacheFile(stateDir);
            const tree = new DriveTree(sdk, logger, new Backoff(connection.clock?.now.bind(connection.clock)), {
                rootPath: options.root ? parsePath(options.root) : undefined,
                restore: await cacheFile.read(),
                setTimeout: connection.clock?.setTimeout.bind(connection.clock),
                clearTimeout: connection.clock?.clearTimeout.bind(connection.clock),
            });
            const space = new AccountSpace({
                userRecord: connection.userRecord,
                backoff: tree.backoff,
                logger,
                now: connection.clock?.now.bind(connection.clock),
            });
            // Real timers, even under --fake-drive: the fake clock stands still unless a scenario
            // moves it, and a delete must reach the Drive without that.
            const pendingTrash = new PendingTrash({ tree, logger });
            const server = startServer({
                host,
                port,
                handler: guardAccess(
                    createWebDavHandler({
                        tree,
                        logger,
                        authProblem: () => authProblem(connection.credentials),
                        guard: new FailedPutGuard(FAILED_PUT_GUARD_MS, connection.clock?.now.bind(connection.clock)),
                        pendingTrash,
                        space,
                    }),
                    { host, credential: options.credential, logger },
                ),
            });
            const watcher = new EventWatcher(sdk, tree, logger, {
                authProblem: () => authProblem(connection.credentials),
                setTimeout: connection.clock?.setTimeout.bind(connection.clock),
                clearTimeout: connection.clock?.clearTimeout.bind(connection.clock),
            });
            await watcher.start();
            const saver = new ListingSaver({
                state: () => (tree.snapshot() && watcher.lastEventId !== undefined ? `${tree.listingsLoaded}:${watcher.lastEventId}` : undefined),
                save: () => writeListings(cacheFile, tree, watcher, logger),
                onError: (error) => logger.warn(couldNotSave(cacheFile, error)),
                setTimeout: connection.clock?.setTimeout.bind(connection.clock),
                clearTimeout: connection.clock?.clearTimeout.bind(connection.clock),
            });
            saver.start();
            if (options.credentialFile) {
                logger.info(CREDENTIAL_NOTICE(options.credentialFile));
            }
            logger.info(`Serving Proton Drive ${options.root ? `folder /${options.root}` : 'My files'} at ${server.url.href}`);
            options.onListening?.(server.url, connection.clock);
            const ended = await Promise.race([waitUntil(signal).then(() => 'signal' as const), refused]);
            if (ended === 'refused') {
                logger.error(authProblem(connection.credentials)!);
            }
            logger.info('Stopping');
            watcher.stop();
            await saver.stop();
            // On a refusal, let the request that met it finish with its 401.
            await stop(server, ended === 'refused');
            // The deletes the clients were answered for reach the Drive before the serve exits.
            await pendingTrash.send();
            await saveListings(cacheFile, tree, watcher, logger);
            return ended === 'refused' ? NEEDS_LOGIN : 0;
        } finally {
            await connection.stop();
        }
    } finally {
        await release();
    }
}

/**
 * Saves the loaded listings with the last event they are true up to, so the
 * next start replays the events since then instead of listing again. With no
 * event read yet there is nothing to replay from, and nothing is saved.
 */
export async function saveListings(cacheFile: ListingCacheFile, tree: DriveTree, watcher: EventWatcher, logger: Logger): Promise<void> {
    try {
        await writeListings(cacheFile, tree, watcher, logger);
    } catch (error) {
        logger.warn(couldNotSave(cacheFile, error));
    }
}

/** As `saveListings`, but throws when the file cannot be written. Logs each save's size and duration. */
async function writeListings(cacheFile: ListingCacheFile, tree: DriveTree, watcher: EventWatcher, logger: Logger): Promise<void> {
    const start = performance.now();
    const snapshot = tree.snapshot();
    const lastEventId = watcher.lastEventId;
    if (!snapshot || lastEventId === undefined) {
        return;
    }
    const bytes = await cacheFile.write({ ...snapshot, lastEventId });
    const ms = Math.round(performance.now() - start);
    logger.info(`Saved the listings of ${snapshot.listings.size} folders to ${cacheFile.filePath}: ${bytes} bytes in ${ms} ms`);
}

function couldNotSave(cacheFile: ListingCacheFile, error: unknown): string {
    return `Could not save the listings to ${cacheFile.filePath}: ${error instanceof Error ? error.message : String(error)}`;
}

/** Closes the listener even when stopping is interrupted, so the port frees. */
async function stop(server: RunningServer, graceful: boolean): Promise<void> {
    try {
        await server.stop(graceful);
    } catch {
        // The listener is gone either way; the exit code stays 0.
    }
}

function waitUntil(signal?: AbortSignal): Promise<void> {
    if (signal) {
        if (signal.aborted) {
            return Promise.resolve();
        }
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    }
    return new Promise((resolve) => {
        process.once('SIGINT', () => resolve());
        process.once('SIGTERM', () => resolve());
    });
}

export function isLoopback(host: string): boolean {
    return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

/**
 * Why Proton calls cannot work right now, or `undefined` when they can. Checked
 * before each request against the live credentials, so a session Proton refuses
 * mid-run starts answering 401 without another Drive call.
 */
export function authProblem(credentials: FileCredentials): string | undefined {
    if (credentials.isLoggedIn()) {
        return undefined;
    }
    if (credentials.rejectedAt) {
        return REFUSED_SESSION(credentials.rejectedAt);
    }
    return NOT_SIGNED_IN;
}
