import { ValidationError } from '@protontech/drive-sdk';

import type { Logger } from '../../vendor/proton-drive-sdk-account';

import { PauseRefusal } from '../drive/errors';
import type { Entry } from '../drive/entry';
import type { DriveTree } from '../drive/tree';

/** The pending trash goes to the Drive this long after the last delete added to it. */
export const TRASH_DEBOUNCE_MS = 2_000;

/** While deletes keep coming, the pending trash goes to the Drive at the latest this long after the first. */
export const TRASH_CAP_MS = 30_000;

export type PendingTrashOptions = {
    tree: DriveTree;
    logger: Logger;
    setTimeout?: (callback: () => unknown, ms: number) => unknown;
    clearTimeout?: (handle: never) => void;
};

/**
 * The deletes the serve has answered but not yet sent to the Drive (#267).
 *
 * `rm -r` on a FUSE mount unlinks each file, then removes the empty folder, and rclone sends each
 * as its own DELETE. To put the folder alone in the Drive's trash, a delete waits here: from then
 * on its path is hidden, and the pending trash goes to the Drive in one `trashNodes` call once the
 * deletes stop. A folder delete takes the place of the pending deletes inside it.
 */
export class PendingTrash {
    /** The deletes not yet sent, by path. */
    private readonly waiting = new Map<string, Entry>();
    /** The deletes in a batch the Drive has not answered yet, by path. */
    private readonly sending = new Map<string, Entry>();
    private readonly batches = new Set<Promise<void>>();
    private debounce: unknown;
    private cap: unknown;
    private readonly setTimer: (callback: () => unknown, ms: number) => unknown;
    private readonly clearTimer: (handle: never) => void;

    constructor(private readonly options: PendingTrashOptions) {
        this.setTimer = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
        this.clearTimer = options.clearTimeout ?? clearTimeout;
    }

    /**
     * Adds the entry at `segments` to the pending trash, and hides it from then on. A path that is
     * already hidden is not found, as for a read. During a Proton cool-down the delete is refused
     * with the 503 of the cool-down, as the batch could not go, and the client tries it again.
     */
    async add(segments: string[]): Promise<void> {
        const { tree } = this.options;
        const entry = await tree.trashable(segments, async (at) => (this.hides(at) ? undefined : tree.stat(at)));
        tree.backoff.check();
        const path = segments.join('/');
        for (const held of this.waiting.keys()) {
            if (held.startsWith(`${path}/`)) this.waiting.delete(held);
        }
        this.waiting.set(path, entry);
        if (this.debounce !== undefined) this.clearTimer(this.debounce as never);
        this.debounce = this.setTimer(() => void this.sendWhere(() => true), TRASH_DEBOUNCE_MS);
        this.cap ??= this.setTimer(() => void this.sendWhere(() => true), TRASH_CAP_MS);
    }

    /** True when the path, or a folder above it, waits in the pending trash or is being sent. */
    hides(segments: string[]): boolean {
        for (let i = 1; i <= segments.length; i++) {
            const path = segments.slice(0, i).join('/');
            if (this.waiting.has(path) || this.sending.has(path)) return true;
        }
        return false;
    }

    /**
     * Sends the pending trash of the paths a write to `segments` touches (the path itself, a path
     * inside it, or a folder above it), and waits for the batches in flight. The write then goes
     * to a Drive that no longer has the old node there.
     */
    async sendTouching(segments: string[]): Promise<void> {
        const path = segments.join('/');
        await this.sendWhere((held) => held === path || held.startsWith(`${path}/`) || path.startsWith(`${held}/`));
    }

    /** Sends all the pending trash now, and waits for every batch; the serve calls it as it stops. */
    async send(): Promise<void> {
        await this.sendWhere(() => true);
    }

    private async sendWhere(touches: (path: string) => boolean): Promise<void> {
        const batch = new Map<string, Entry>();
        for (const [path, entry] of this.waiting) {
            if (touches(path)) {
                batch.set(path, entry);
                this.waiting.delete(path);
            }
        }
        if (this.waiting.size === 0) this.stopTimers();
        if (batch.size > 0) {
            const sent = this.trash(batch);
            this.batches.add(sent);
            void sent.then(() => this.batches.delete(sent));
        }
        await Promise.all(this.batches);
    }

    private async trash(batch: Map<string, Entry>): Promise<void> {
        for (const [path, entry] of batch) this.sending.set(path, entry);
        let failed: { path: string; error: unknown }[];
        try {
            const refused = await this.options.tree.trashMany([...batch.values()]);
            failed = refused.map(({ entry, error }) => ({ path: [...batch].find(([, held]) => held === entry)![0], error }));
        } finally {
            for (const path of batch.keys()) this.sending.delete(path);
        }
        // The rate limit that started a pause has its own warning, so a batch the pause refuses is not
        // a second one; the files still show again, which the user is told at info (#313).
        const paused = failed.filter(({ error }) => error instanceof PauseRefusal);
        const refused = failed.filter(({ error }) => !(error instanceof PauseRefusal));
        if (paused.length > 0) {
            this.options.logger.info(
                `Did not move ${paths(paused)} to the Drive's trash while the serve waits out the earlier rate limit; they show again`,
            );
        }
        if (refused.length > 0) {
            const reasons = [...new Set(refused.map(({ error }) => reason(error)))];
            this.options.logger.warn(`Could not move ${paths(refused)} to the Drive's trash (${reasons.join('; ')}); they show again`);
        }
    }

    private stopTimers(): void {
        if (this.debounce !== undefined) this.clearTimer(this.debounce as never);
        if (this.cap !== undefined) this.clearTimer(this.cap as never);
        this.debounce = undefined;
        this.cap = undefined;
    }
}

function paths(failed: { path: string }[]): string {
    return failed.map(({ path }) => `/${path}`).join(', ');
}

/** Why the Drive refused an entry: Proton's message, after Proton's code when the error has one (#276). */
function reason(error: unknown): string {
    if (error instanceof ValidationError && error.code !== undefined) return `code ${error.code}: ${error.message}`;
    return error instanceof Error ? error.message : String(error);
}
