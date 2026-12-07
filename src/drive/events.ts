import { DriveEventType, type DriveEvent } from '@protontech/drive-sdk';

import type { Logger } from '../../vendor/proton-drive-sdk-account';

import { DriveError } from './errors';
import type { DriveSdk } from './sdk';
import type { DriveTree } from './tree';

/** How long the watcher waits before it retries a start that failed. */
export const START_RETRY_MS = 60_000;

export type EventWatcherOptions = {
    /** Why Proton calls cannot work now, or `undefined`; a poll without a session reads no events. */
    authProblem: () => string | undefined;
    /** The timer the retry uses; the fake drive's clock under `--fake-drive`. */
    setTimeout?: (callback: () => unknown, ms: number) => unknown;
    clearTimeout?: (handle: never) => void;
};

/**
 * Keeps the tree's cached listings true by reading Drive events, never by walking the folders.
 *
 * It registers the served volume's event scope with the SDK's event scheduler, which calls back
 * on its own timer. Each call reads only the events since the last one: a node event drops the
 * node's own listing, its parent's, and any other listing that holds it (a move names only the
 * new parent); a tree refresh or removal, and the first poll's
 * fast-forward, drop them all. A file this serve uploaded is the exception: the poll fetches
 * it once, and while it stays in the folder it went into, the listing takes it in place, so
 * the serve's own upload does not make the folder list again. Over listings a previous serve saved, the first call reads from
 * the event they were saved at instead, so it drops only what changed since. A poll during a
 * rate-limit pause, or without a session, reads nothing. A start that fails (Proton down, no
 * session yet) is retried every 60 s.
 */
export class EventWatcher {
    private eventId?: string;
    private stopped = false;
    private retry?: unknown;
    private scheduler?: { removeScope(scopeId: string): void };
    private scopeId?: string;

    constructor(
        private readonly sdk: DriveSdk,
        private readonly tree: DriveTree,
        private readonly logger: Logger,
        private readonly options: EventWatcherOptions,
    ) {}

    /** The last Drive event read, which the tree's listings are true up to; `undefined` before the first read. */
    get lastEventId(): string | undefined {
        return this.eventId;
    }

    /** Registers the scope with the scheduler; on failure, schedules its own retry instead of throwing. */
    async start(): Promise<void> {
        if (this.stopped) {
            return;
        }
        try {
            const root = await this.tree.root();
            this.eventId ??= this.tree.restoredEventId;
            const scheduler = await this.sdk.getEventScheduler((scopeId) => this.poll(scopeId));
            scheduler.addScope(root.treeEventScopeId);
            this.scheduler = scheduler;
            this.scopeId = root.treeEventScopeId;
        } catch (error: unknown) {
            this.logger.warn(`Cannot watch Drive events, retrying in ${START_RETRY_MS / 1000}s: ${describe(error)}`);
            const setTimer = this.options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
            this.retry = setTimer(() => this.start(), START_RETRY_MS);
        }
    }

    stop(): void {
        this.stopped = true;
        if (this.retry !== undefined) {
            (this.options.clearTimeout ?? clearTimeout)(this.retry as never);
        }
        if (this.scopeId !== undefined) {
            this.scheduler?.removeScope(this.scopeId);
        }
    }

    private async poll(_scopeId: string): Promise<void> {
        if (this.options.authProblem() !== undefined) {
            return;
        }
        try {
            this.tree.backoff.check();
        } catch (error: unknown) {
            if (error instanceof DriveError) {
                return;
            }
            throw error;
        }
        try {
            await this.tree.backoff.run(async () => {
                const events: DriveEvent[] = [];
                for await (const event of this.sdk.iterateEvents(_scopeId, this.eventId)) {
                    events.push(event);
                }
                // A failed fetch throws before any event applies, so the next poll reads them all again.
                const kept = await this.tree.refreshUploads(events.flatMap((event) => ('nodeUid' in event ? [event.nodeUid] : [])));
                for (const event of events) {
                    this.apply(event, kept);
                    this.eventId = event.eventId;
                }
            });
        } catch (error: unknown) {
            this.logger.warn(`Cannot read Drive events: ${describe(error)}`);
        }
    }

    private apply(event: DriveEvent, kept: Set<string>): void {
        switch (event.type) {
            case DriveEventType.NodeCreated:
            case DriveEventType.NodeUpdated:
            case DriveEventType.NodeDeleted:
                if (kept.has(event.nodeUid)) {
                    return;
                }
                this.tree.dropListings([event.nodeUid, event.parentNodeUid]);
                this.tree.dropListingsHolding(event.nodeUid);
                return;
            case DriveEventType.TreeRefresh:
            case DriveEventType.TreeRemove:
            case DriveEventType.FastForward:
                this.tree.clear();
                return;
            default:
                return;
        }
    }
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
