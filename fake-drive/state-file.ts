import { existsSync, linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';

/** How much of the file a save builds before it hands the event loop back. */
const SLICE_CHARS = 2 ** 20;

/** How long a change waits for another process to save its changes and let go of the file. */
const LOCK_WAIT_MS = 30_000;

/** The StateFile in this process that holds the lock on each path. */
const holders = new Map<string, StateFile<{ format: number }>>();

/**
 * One JSON file of Receive arm state in `DIR`, shared by every process on that `DIR`. Each change
 * rewrites it atomically, and each read reloads it when another process changed it.
 *
 * `change` saves before it returns. `changeLater` changes the state at once and saves soon after,
 * a slice at a time, so a large file does not hold the event loop; `saved` waits for that save.
 * While a change waits for its save, reads use the state in memory, which is ahead of the file.
 *
 * A change holds `${path}.lock` until the file holds it, so no other change starts from a file
 * that lacks it. A change in another process waits for the lock; a change through another
 * StateFile in this process makes the holder save at once.
 */
export class StateFile<T extends { format: number }> {
    private state!: T;
    private seen?: string;
    /** How many changes the state in memory holds, and how many of them the file holds. */
    private changed = 0;
    private written = 0;
    /** Goes up when the state in memory is saved or reloaded whole, so a slower save that began before does not land. */
    private generation = 0;
    private saving = false;
    private held = false;
    private waiters: { upTo: number; resolve: () => void; reject: (error: unknown) => void }[] = [];

    /** Opens `path`, and writes `initial()` there if it holds nothing. */
    constructor(
        private readonly path: string,
        initial: () => T,
    ) {
        if (existsSync(path)) {
            this.reload();
        } else {
            this.state = initial();
            this.save();
        }
    }

    /** The latest state. Change it only through `change` or `changeLater`. */
    read(): Readonly<T> {
        if (this.written === this.changed && this.stamp() !== this.seen) this.reload();
        return this.state;
    }

    /** Runs `fn` on the latest state and saves what it changed. When `fn` or the save throws, nothing changes. */
    change<R>(fn: (state: T) => R): R {
        this.lock();
        this.read();
        try {
            // The changes that wait for a save go first, so a throw takes back only this one.
            if (this.written < this.changed) this.save();
            const result = fn(this.state);
            this.changed++;
            this.save();
            return result;
        } catch (error: unknown) {
            this.rollBack(error);
            throw error;
        } finally {
            this.unlockWhenSaved();
        }
    }

    /**
     * Runs `fn` on the latest state, and starts to save what it changed. `fn` must throw before it
     * changes anything, as other changes may wait for their save. When a save fails, the state goes
     * back to what the file holds, and `saved` rejects.
     */
    changeLater<R>(fn: (state: T) => R): R {
        this.lock();
        this.read();
        let result: R;
        try {
            result = fn(this.state);
        } catch (error: unknown) {
            this.unlockWhenSaved();
            throw error;
        }
        this.changed++;
        void this.saveSoon();
        return result;
    }

    /** Resolves once the file holds every change made so far; rejects if one of them was rolled back. */
    saved(): Promise<void> {
        if (this.written >= this.changed) return Promise.resolve();
        return new Promise((resolve, reject) => this.waiters.push({ upTo: this.changed, resolve, reject }));
    }

    private reload(): void {
        const state = JSON.parse(readFileSync(this.path, 'utf8')) as T;
        if (state.format !== 1) throw new Error(`fake-drive: ${this.path} has format ${String(state.format)}, not 1`);
        this.state = state;
        this.seen = this.stamp();
    }

    /** Takes the state the file holds, and fails each change the file does not hold yet. */
    private rollBack(error: unknown): void {
        this.generation++;
        this.reload();
        this.changed = this.written;
        const waiters = this.waiters;
        this.waiters = [];
        for (const waiter of waiters) waiter.reject(error);
    }

    /** Writes the whole state now. */
    private save(): void {
        this.generation++;
        const temporary = `${this.path}.${process.pid}.now.tmp`;
        writeFileSync(temporary, [...slices(this.state)].join(''));
        renameSync(temporary, this.path);
        this.landed(this.changed);
    }

    /** Writes the state a slice at a time, again while changes come in during a write. */
    private async saveSoon(): Promise<void> {
        if (this.saving) return;
        this.saving = true;
        try {
            while (this.written < this.changed) {
                const upTo = this.changed;
                const generation = this.generation;
                try {
                    if (await this.write(generation)) this.landed(upTo);
                } catch (error: unknown) {
                    // A save that `save` or a rollback overtook has nothing left to fail.
                    if (generation === this.generation) this.rollBack(error);
                }
            }
        } finally {
            this.saving = false;
            this.unlockWhenSaved();
        }
    }

    /** Writes the state to the file a slice at a time; false when `save` or a rollback overtook it. */
    private async write(generation: number): Promise<boolean> {
        const temporary = `${this.path}.${process.pid}.tmp`;
        const file = await open(temporary, 'w');
        let renamed = false;
        try {
            let at = 0;
            for (const slice of slices(this.state)) {
                const buffer = Buffer.from(slice);
                for (let done = 0; done < buffer.length; ) {
                    done += (await file.write(buffer, done, buffer.length - done, at + done)).bytesWritten;
                }
                at += buffer.length;
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            await file.close();
            if (generation !== this.generation) return false;
            renameSync(temporary, this.path);
            renamed = true;
            return true;
        } finally {
            if (!renamed) {
                await file.close().catch(() => {});
                await rm(temporary, { force: true }).catch(() => {});
            }
        }
    }

    /**
     * Takes `${path}.lock`. When another StateFile in this process holds it, that one saves its
     * changes at once and lets go; when another process holds it, this waits for that process.
     */
    private lock(): void {
        if (this.held) return;
        holders.get(this.path)?.saveAndUnlock();
        const lock = `${this.path}.lock`;
        const deadline = Date.now() + LOCK_WAIT_MS;
        // The lock appears with the pid already in it, so no process sees it without one.
        const mine = `${lock}.${process.pid}.tmp`;
        writeFileSync(mine, String(process.pid));
        try {
            for (;;) {
                if (taken(mine, lock)) break;
                const pid = holder(lock);
                if (pid === undefined) continue;
                if (!alive(pid)) {
                    rmSync(lock, { force: true });
                } else if (Date.now() > deadline) {
                    throw new Error(`fake-drive: process ${pid} held ${lock} for more than ${LOCK_WAIT_MS} ms`);
                } else {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
                }
            }
        } finally {
            rmSync(mine, { force: true });
        }
        this.held = true;
        holders.set(this.path, this as StateFile<{ format: number }>);
    }

    /** Lets go of the lock once the file holds every change. A save still under way was overtaken, so it does not land. */
    private unlockWhenSaved(): void {
        if (this.held && this.written >= this.changed) this.unlock();
    }

    private saveAndUnlock(): void {
        if (this.written < this.changed) this.save();
        this.unlock();
    }

    private unlock(): void {
        if (!this.held) return;
        this.held = false;
        holders.delete(this.path);
        rmSync(`${this.path}.lock`, { force: true });
    }

    /** The file now holds the first `upTo` changes. */
    private landed(upTo: number): void {
        this.written = Math.max(this.written, upTo);
        this.seen = this.stamp();
        const waiters = this.waiters;
        this.waiters = waiters.filter((waiter) => waiter.upTo > this.written);
        for (const waiter of waiters) if (waiter.upTo <= this.written) waiter.resolve();
    }

    private stamp(): string | undefined {
        const stat = statSync(this.path, { throwIfNoEntry: false });
        return stat && `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    }
}

/** Links `mine` as `lock`; false when `lock` is there already. */
function taken(mine: string, lock: string): boolean {
    try {
        linkSync(mine, lock);
        return true;
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
    }
}

/** The process that holds `lock`, or undefined when no one holds it now. */
function holder(lock: string): number | undefined {
    try {
        return Number(readFileSync(lock, 'utf8'));
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

/** Whether process `pid` still runs. */
function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: unknown) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * `JSON.stringify(state)` and a newline, in strings of about SLICE_CHARS each. Each top-level
 * array and plain object is split by its items, so a map of many nodes takes many slices.
 */
export function* slices(state: object): Generator<string> {
    let parts: string[] = [];
    let length = 0;
    const push = (part: string) => {
        parts.push(part);
        length += part.length;
    };
    const full = () => length >= SLICE_CHARS;
    const take = () => {
        const slice = parts.join('');
        parts = [];
        length = 0;
        return slice;
    };
    push('{');
    let first = true;
    for (const [key, value] of Object.entries(state)) {
        const head = `${first ? '' : ','}${JSON.stringify(key)}:`;
        if (Array.isArray(value)) {
            push(`${head}[`);
            for (let i = 0; i < value.length; i++) {
                push(`${i ? ',' : ''}${JSON.stringify(value[i]) ?? 'null'}`);
                if (full()) yield take();
            }
            push(']');
        } else if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
            push(`${head}{`);
            let firstItem = true;
            for (const item in value) {
                const json = JSON.stringify((value as Record<string, unknown>)[item]);
                if (json === undefined) continue;
                push(`${firstItem ? '' : ','}${JSON.stringify(item)}:${json}`);
                firstItem = false;
                if (full()) yield take();
            }
            push('}');
        } else {
            const json = JSON.stringify(value);
            if (json === undefined) continue;
            push(`${head}${json}`);
        }
        first = false;
        if (full()) yield take();
    }
    push('}\n');
    yield take();
}
