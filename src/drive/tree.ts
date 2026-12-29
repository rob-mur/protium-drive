import type { NodeEntity } from '@protontech/drive-sdk';

import type { Logger } from '../../vendor/proton-drive-sdk-account';
import { withUploadRequest } from '../logger';

import { Backoff } from './backoff';
import { openDownload, TailBlocks, type ByteRange } from './download';
import { type Entry, entryOf, type HeldEntry, heldEntry, isSkipped, toEntry, uidOf } from './entry';
import { DriveError } from './errors';
import type { ListingSnapshot } from './listing-cache';
import type { DriveSdk } from './sdk';

/** One folder's children, by name, in the compact form a tree of 300k entries needs (MAC-3598). */
class Listing {
    private readonly byName = new Map<string, HeldEntry>();

    /** `nodeKeys` keeps each file's node key, which only `migrate-node-keys` reads. */
    constructor(
        readonly folderUid: string,
        private readonly nodeKeys: boolean,
    ) {}

    /** A listing of entries held already, as a saved snapshot has them. */
    static of(folderUid: string, held: HeldEntry[]): Listing {
        const listing = new Listing(folderUid, false);
        for (const entry of held) listing.byName.set(entry.name, entry);
        return listing;
    }

    get(name: string): Entry | undefined {
        const held = this.byName.get(name);
        return held && entryOf(held, this.folderUid);
    }

    entries(): Entry[] {
        return [...this.children()];
    }

    children(): Children {
        return new Children([...this.byName.values()], this.folderUid);
    }

    held(): HeldEntry[] {
        return [...this.byName.values()];
    }

    set(entry: Entry): void {
        this.byName.set(entry.name, heldEntry(entry, this.folderUid, this.nodeKeys));
    }

    holds(uid: string): boolean {
        return [...this.byName.values()].some((held) => uidOf(held) === uid);
    }

    delete(uid: string): void {
        for (const [name, held] of this.byName) {
            if (uidOf(held) === uid) this.byName.delete(name);
        }
    }
}

/**
 * A folder's children, each built into an `Entry` only when asked for, so a PROPFIND of a large
 * folder streams its body without first holding an `Entry` per child (MAC-3598).
 */
export class Children implements Iterable<Entry> {
    constructor(
        private readonly held: readonly HeldEntry[],
        private readonly folderUid: string,
    ) {}

    get length(): number {
        return this.held.length;
    }

    at(index: number): Entry | undefined {
        const held = this.held[index];
        return held && entryOf(held, this.folderUid);
    }

    /** The children whose name `hidden` does not hide. */
    without(hidden: (name: string) => boolean): Children {
        return new Children(
            this.held.filter((held) => !hidden(held.name)),
            this.folderUid,
        );
    }

    *[Symbol.iterator](): Iterator<Entry> {
        for (const held of this.held) yield entryOf(held, this.folderUid);
    }
}

/** What the client declared about the file it uploads. */
export type UploadOptions = {
    /** Clear-text size in bytes, from `Content-Length`; `undefined` when unknown. */
    size?: number;
    mediaType: string;
    /** The file's own modification time, from `X-OC-Mtime`. */
    modified?: Date;
};

export type DriveTreeOptions = {
    /**
     * The folder of My files to serve as the root (`--root`), as path
     * segments. When set, every path the tree answers is relative to it, and
     * the first ask that finds it missing fails naming it.
     */
    rootPath?: string[];
    /**
     * Listings a previous serve saved. They are installed once My files'
     * root is known, and only when the snapshot was taken of that root and
     * its event scope; otherwise they are ignored.
     */
    restore?: ListingSnapshot;
    /** Keep each file's node key in the listings, for `migrate-node-keys`. The serve leaves them out. */
    nodeKeys?: boolean;
    /** The timer that aborts a stalled upload; the fake drive's clock under `--fake-drive`. */
    setTimeout?: (callback: () => unknown, ms: number) => unknown;
    clearTimeout?: (handle: never) => void;
};

/**
 * How long an upload may move no bytes before it is aborted. The PUT then answers 504, which
 * rclone retries, instead of hanging until the client gives up. It is shorter than rclone's
 * default `--timeout` of five minutes, so pdm answers first under rclone's defaults too. The SDK
 * reports progress once per 4 MiB block, so this outlasts one block on a link of 17 KiB/s.
 */
export const UPLOAD_STALL_MS = 4 * 60 * 1000;

/**
 * Proton Drive as a tree of paths, on top of the SDK's node UIDs.
 *
 * A folder's listing loads only when a client asks for it and stays cached by
 * folder UID, so repeated stats and listings cost no Drive calls and nothing
 * walks the tree in the background. A failed listing is not cached, so the
 * next ask loads the folder again. The loaded listings can be saved with
 * `snapshot()` and handed to the next serve as `restore`.
 */
export class DriveTree {
    private rootEntry?: Promise<Entry>;
    private readonly listings = new Map<string, Promise<Listing>>();
    /** The listings that finished loading, by the promise `listings` holds for them. */
    private readonly loaded = new WeakMap<Promise<Listing>, Listing>();
    /** The files this serve uploaded, by UID, with the folder each went into. */
    private readonly uploaded = new Map<string, string>();
    private myFilesRoot?: Entry;
    private pendingRestore?: ListingSnapshot;
    private restoredFrom?: string;
    private loads = 0;
    /**
     * Restarts the stall time of each upload still waiting for its uploader. The SDK's upload
     * queue gives a waiting upload its turn only when the uploads ahead of it move, so the wait
     * is stalled only when none of them moves.
     */
    private readonly waitingForUploader = new Set<() => void>();
    /** The last block of the files read lately, so a read of a file's tail after its head waits for no fetch (#219). */
    private readonly tailBlocks = new TailBlocks();

    constructor(
        private readonly sdk: DriveSdk,
        private readonly logger: Logger,
        readonly backoff: Backoff = new Backoff(),
        private readonly options: DriveTreeOptions = {},
    ) {
        this.pendingRestore = options.restore;
    }

    /**
     * The Drive event the restored listings are true up to, once the root has
     * loaded and the snapshot applied; `undefined` when nothing was restored.
     */
    get restoredEventId(): string | undefined {
        return this.restoredFrom;
    }

    /** How many listings loaded from Drive so far; a restored one does not count. */
    get listingsLoaded(): number {
        return this.loads;
    }

    /**
     * The listings that finished loading, keyed to My files' root and its
     * event scope; `undefined` before the root has loaded.
     */
    snapshot(): Omit<ListingSnapshot, 'lastEventId'> | undefined {
        if (!this.myFilesRoot) {
            return undefined;
        }
        const listings = new Map<string, HeldEntry[]>();
        for (const [folderUid, pending] of this.listings) {
            const listing = this.loaded.get(pending);
            if (listing) {
                listings.set(folderUid, listing.held());
            }
        }
        return { rootUid: this.myFilesRoot.uid, eventScopeId: this.myFilesRoot.treeEventScopeId, listings };
    }

    /** The served root: My files, or the `--root` folder inside it. */
    root(): Promise<Entry> {
        this.rootEntry ??= this.loadRoot().catch((error: unknown) => {
            this.rootEntry = undefined;
            // The lookup may have cached listings on its way down; drop them so
            // the next ask, after e.g. the root folder appears, sees Drive anew.
            this.listings.clear();
            throw error;
        });
        return this.rootEntry;
    }

    /** Resolves path segments below the root. Returns `undefined` when a segment does not exist. */
    async stat(segments: string[]): Promise<Entry | undefined> {
        let entry = await this.root();
        for (const segment of segments) {
            if (entry.kind !== 'folder') {
                return undefined;
            }
            const child: Entry | undefined = (await this.listing(entry.uid)).get(segment);
            if (!child) {
                return undefined;
            }
            entry = child;
        }
        return entry;
    }

    async list(folder: Entry): Promise<Entry[]> {
        return (await this.listing(folder.uid)).entries();
    }

    /** As `list`, with each child built only when read. */
    async children(folder: Entry): Promise<Children> {
        return (await this.listing(folder.uid)).children();
    }

    /**
     * The entry at `segments` that a delete moves to Drive's trash, found through `stat`; the root
     * and a missing path refuse.
     */
    async trashable(segments: string[], stat = (at: string[]) => this.stat(at)): Promise<Entry> {
        if (segments.length === 0) {
            throw new DriveError(403, 'The root folder cannot be deleted');
        }
        const entry = await stat(segments);
        if (!entry) {
            throw new DriveError(404, `/${segments.join('/')} not found`);
        }
        return entry;
    }

    /**
     * Moves a file or folder to Drive's trash, so its content stays
     * recoverable in the Drive UI. The parent's cached listing is dropped at
     * once, so the next ask no longer shows the trashed name.
     */
    async trash(segments: string[]): Promise<void> {
        const entry = await this.trashable(segments);
        await this.backoff.run(async () => {
            for await (const result of this.sdk.trashNodes([entry.uid])) {
                if (!result.ok) {
                    throw result.error;
                }
            }
        });
        this.forget(entry);
    }

    /**
     * Moves these entries to Drive's trash in one `trashNodes` call, and forgets the cached views
     * of each. Returns the entries that did not go to the trash, each with its error: the ones
     * Drive refused and, when the call fails part-way, each one Drive did not answer for.
     */
    async trashMany(entries: Entry[]): Promise<{ entry: Entry; error: unknown }[]> {
        const byUid = new Map(entries.map((entry) => [entry.uid, entry]));
        const answered = new Set<string>();
        const refused: { entry: Entry; error: unknown }[] = [];
        try {
            await this.backoff.run(async () => {
                for await (const result of this.sdk.trashNodes([...byUid.keys()])) {
                    const entry = byUid.get(result.uid);
                    answered.add(result.uid);
                    if (!result.ok && entry) refused.push({ entry, error: result.error });
                }
            });
        } catch (error: unknown) {
            for (const [uid, entry] of byUid) {
                if (!answered.has(uid)) refused.push({ entry, error });
            }
        } finally {
            for (const entry of entries) this.forget(entry);
        }
        return refused;
    }

    /**
     * Moves and/or renames an entry. With `overwrite`, an existing target goes
     * to trash first. The entry keeps its UID and revisions.
     */
    async move(
        fromSegments: string[],
        toSegments: string[],
        overwrite: boolean,
    ): Promise<{ entry: Entry; created: boolean }> {
        if (fromSegments.length === 0 || toSegments.length === 0) {
            throw new DriveError(403, 'The root folder cannot be moved');
        }
        const fromEntry = await this.stat(fromSegments);
        if (!fromEntry) {
            throw new DriveError(404, `/${fromSegments.join('/')} not found`);
        }
        const toParent = toSegments.slice(0, -1);
        const newName = toSegments[toSegments.length - 1];

        if (this.isPrefix(fromSegments, toSegments)) {
            throw new DriveError(409, 'Cannot move a folder into itself');
        }
        if (this.isPrefix(toSegments, fromSegments)) {
            throw new DriveError(409, 'Cannot move an entry onto a folder that contains it');
        }

        const targetParent = await this.stat(toParent);
        if (!targetParent || targetParent.kind !== 'folder') {
            throw new DriveError(409, `/${toParent.join('/')} is not a folder`);
        }

        const targetListing = await this.listing(targetParent.uid);
        const target = targetListing.get(newName);
        if (target?.uid === fromEntry.uid) {
            return { entry: fromEntry, created: false };
        }

        if (target) {
            if (!overwrite) {
                throw new DriveError(412, `${newName} already exists`);
            }
            await this.trash(toSegments);
        }

        const fromParent = fromSegments.slice(0, -1);
        const fromParentEntry = fromSegments.length >= 1 ? await this.stat(fromParent) : undefined;
        const fromParentUid = fromParentEntry?.uid;

        try {
            if (fromParentUid !== targetParent.uid) {
                await this.backoff.run(async () => {
                    for await (const result of this.sdk.moveNodes([fromEntry.uid], targetParent.uid)) {
                        if (!result.ok) {
                            throw result.error;
                        }
                    }
                });
            }
            if (fromEntry.name !== newName) {
                await this.backoff.run(() => this.sdk.renameNode(fromEntry.uid, newName));
            }
        } finally {
            this.forget(fromEntry);
            if (fromParentUid) {
                this.listings.delete(fromParentUid);
            }
            this.listings.delete(targetParent.uid);
        }

        const node = await this.sdk.getNode(fromEntry.uid);
        const entry = toEntry(node as NodeEntity) as Entry;
        return { entry, created: !target };
    }

    /** Checks if `segments` is a proper prefix of `potentialChild`. */
    private isPrefix(segments: string[], potentialChild: string[]): boolean {
        return segments.length < potentialChild.length && segments.every((s, i) => s === potentialChild[i]);
    }

    /**
     * Creates a folder under `parentSegments`. An existing name of any kind is
     * a 405; the parent's cached listing is dropped, so the next ask shows
     * the new folder.
     */
    async createFolder(parentSegments: string[], name: string): Promise<Entry> {
        const parent = await this.stat(parentSegments);
        if (!parent || parent.kind !== 'folder') {
            throw new DriveError(409, `/${parentSegments.join('/')} is not a folder`);
        }
        const existing = (await this.listing(parent.uid)).get(name);
        if (existing) {
            throw new DriveError(405, `${name} already exists`);
        }
        const node = await this.backoff.run(() => this.sdk.createFolder(parent.uid, name));
        this.listings.delete(parent.uid);
        return toEntry(node as NodeEntity) as Entry;
    }

    /** Streams a file. `signal` is the client's request; when it aborts, the download stops. */
    async read(file: Entry, range?: ByteRange, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
        if (file.kind !== 'file') {
            throw new DriveError(405, `${file.name} is a folder`);
        }
        return this.backoff.run(() =>
            openDownload(this.sdk, file, {
                range,
                signal,
                logger: this.logger,
                tailBlocks: this.tailBlocks,
            }),
        );
    }

    /**
     * Uploads a file. A new name creates a file; an existing file gets a new
     * revision, so Proton keeps the old content in the file's history. `size`
     * drives the SDK's exact size check; pass it whenever the client declared
     * `Content-Length`.
     */
    async upload(
        parentSegments: string[],
        name: string,
        body: ReadableStream<Uint8Array>,
        options: UploadOptions,
        signal?: AbortSignal,
    ): Promise<{ entry: Entry; created: boolean }> {
        const parent = await this.stat(parentSegments);
        if (!parent || parent.kind !== 'folder') {
            throw new DriveError(409, `/${parentSegments.join('/')} is not a folder`);
        }
        const existing = (await this.listing(parent.uid)).get(name);
        if (existing?.kind === 'folder') {
            throw new DriveError(405, `${name} is a folder`);
        }
        const metadata = {
            mediaType: options.mediaType,
            expectedSize: options.size ?? null,
            ...(options.modified ? { modificationTime: options.modified } : {}),
        };
        const node = await this.backoff.run(async () => {
            const stall = this.stallWatch(`${name} moved no bytes for ${UPLOAD_STALL_MS / 1000}s, so its upload was aborted`);
            const uploadSignal = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
            // The SDK logs an upload the client dropped as an error. This signal aborts only when the
            // client aborts before a stall does, so the telemetry log can tell a client abort from a
            // stall or a real failure, even when the client goes away after the 504.
            const clientFirst = new AbortController();
            const onClientAbort = () => {
                if (!stall.signal.aborted) clientFirst.abort();
            };
            if (signal?.aborted) clientFirst.abort();
            signal?.addEventListener('abort', onClientAbort, { once: true });
            const waiting = () => stall.restart();
            let running = false;
            // An upload that holds a queue slot moves the queue when it ends, however it ends.
            const end = () => {
                if (!running) return;
                running = false;
                this.uploadMoved();
            };
            stall.onFire(end);
            return withUploadRequest(clientFirst.signal, async () => {
                try {
                    // The stall time counts the wait for an uploader too: a queue slot the SDK
                    // never frees would otherwise hold the PUT until the client gives up. Each
                    // move of the uploads ahead of it starts that time again.
                    this.waitingForUploader.add(waiting);
                    stall.restart();
                    // The race ends the PUT on a stall even if the SDK is slow to honour the abort.
                    const result = await Promise.race([
                        (async () => {
                            const uploader = existing
                                ? await this.sdk.getFileRevisionUploader(existing.uid, metadata, uploadSignal)
                                : await this.sdk.getFileUploader(parent.uid, name, metadata, uploadSignal);
                            this.waitingForUploader.delete(waiting);
                            running = true;
                            stall.restart();
                            this.uploadMoved();
                            const controller = await uploader.uploadFromStream(body, [], () => {
                                stall.restart();
                                this.uploadMoved();
                            });
                            return controller.completion();
                        })(),
                        stall.fired,
                    ]);
                    stall.stop();
                    return await this.sdk.getNode(result.nodeUid);
                } catch (error: unknown) {
                    throw stall.signal.aborted ? stall.signal.reason : error;
                } finally {
                    this.waitingForUploader.delete(waiting);
                    end();
                    stall.stop();
                    signal?.removeEventListener('abort', onClientAbort);
                }
            });
        });
        const entry = toEntry(node as NodeEntity) as Entry;
        // A loaded listing takes the new entry in place, so a run of uploads into one
        // folder does not list it again after each. A listing still loading may have
        // read the folder before the file was there; drop it so the next ask loads anew.
        const pending = this.listings.get(parent.uid);
        const listing = pending && this.loaded.get(pending);
        if (listing) {
            listing.set(entry);
        } else {
            this.listings.delete(parent.uid);
        }
        this.uploaded.set(entry.uid, parent.uid);
        return { entry, created: !existing };
    }

    /** Gives each upload that waits for its uploader the whole stall time again. */
    private uploadMoved() {
        for (const restart of this.waitingForUploader) restart();
    }

    /**
     * A timer that aborts `signal` with a 504 `DriveError` once `UPLOAD_STALL_MS` passes after the
     * last `restart()`; `fired` rejects with the same error. It does nothing until the first
     * `restart()`, and nothing after `stop()`. The `onFire` callback runs in the timer's own turn,
     * before any other timer can fire.
     */
    private stallWatch(message: string) {
        const setTimer = this.options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
        const clearTimer = this.options.clearTimeout ?? clearTimeout;
        const controller = new AbortController();
        let handle: unknown;
        let stopped = false;
        let onFired = () => {};
        let fail!: (error: DriveError) => void;
        const fired = new Promise<never>((_resolve, reject) => (fail = reject));
        fired.catch(() => {});
        const stop = () => {
            stopped = true;
            if (handle !== undefined) clearTimer(handle as never);
            handle = undefined;
        };
        return {
            signal: controller.signal,
            fired,
            stop,
            onFire: (callback: () => void) => void (onFired = callback),
            restart: () => {
                if (stopped) return;
                if (handle !== undefined) clearTimer(handle as never);
                handle = setTimer(() => {
                    handle = undefined;
                    const error = new DriveError(504, message);
                    stop();
                    onFired();
                    controller.abort(error);
                    fail(error);
                }, UPLOAD_STALL_MS);
            },
        };
    }

    /** The folder's cached listing, loading it from the SDK on the first ask. */
    private listing(folderUid: string): Promise<Listing> {
        const cached = this.listings.get(folderUid);
        if (cached) {
            return cached;
        }
        const pending = this.loadListing(folderUid);
        this.listings.set(folderUid, pending);
        pending.then(
            (listing) => {
                this.loaded.set(pending, listing);
                this.loads++;
            },
            () => {
                if (this.listings.get(folderUid) === pending) {
                    this.listings.delete(folderUid);
                }
            },
        );
        return pending;
    }

    /** Drops the cached listings of these folders, so the next ask loads them anew. */
    dropListings(folderUids: Iterable<string | undefined>): void {
        for (const uid of folderUids) {
            if (uid !== undefined) {
                this.listings.delete(uid);
            }
        }
    }

    /**
     * Drops every loaded listing that holds this node. A move's event names only the new
     * parent, so this is how the old parent's listing learns the node left.
     */
    dropListingsHolding(nodeUid: string): void {
        for (const [folderUid, pending] of this.listings) {
            const listing = this.loaded.get(pending);
            if (listing?.holds(nodeUid)) {
                this.listings.delete(folderUid);
            }
        }
    }

    /** Drops every cached listing, and forgets which files this serve uploaded. */
    clear(): void {
        this.listings.clear();
        this.uploaded.clear();
    }

    /**
     * Brings the files this serve uploaded, of these nodes, into their folders' loaded listings
     * from a fresh fetch of each, in one call. Returns the UIDs it brought in: their Drive events
     * need not drop a listing, because the listing is already true for them. A file that is now
     * trashed, gone, unservable or in another folder is forgotten and not returned, so its events
     * drop listings as any other node's do. A failed fetch throws, and changes nothing.
     */
    async refreshUploads(nodeUids: Iterable<string>): Promise<Set<string>> {
        const ours = [...new Set(nodeUids)].filter((uid) => this.uploaded.has(uid));
        // A node the Drive no longer has comes back as `{ missingUid }` and stays out of `fetched`, as gone.
        const fetched = new Map<string, Entry>();
        if (ours.length > 0) {
            for await (const node of this.sdk.iterateNodes(ours)) {
                const entry = 'missingUid' in node ? undefined : toEntry(node);
                if (entry && !isSkipped(entry)) fetched.set(entry.uid, entry);
            }
        }
        const kept = new Set<string>();
        for (const uid of ours) {
            const folderUid = this.uploaded.get(uid);
            const entry = fetched.get(uid);
            const pending = folderUid === undefined ? undefined : this.listings.get(folderUid);
            const listing = pending && this.loaded.get(pending);
            if (!entry || entry.parentUid !== folderUid || !listing) {
                this.uploaded.delete(uid);
                continue;
            }
            listing.delete(uid);
            listing.set(entry);
            kept.add(uid);
        }
        return kept;
    }

    /** Forgets the cached views a trashed entry takes part in: its own folder, and its parent's. */
    private forget(entry: Entry): void {
        if (entry.parentUid) {
            this.listings.delete(entry.parentUid);
        }
        this.listings.delete(entry.uid);
    }

    private loadListing(folderUid: string): Promise<Listing> {
        return this.backoff.run(async () => {
            const uids: string[] = [];
            for await (const uid of this.sdk.iterateFolderChildrenNodeUids(folderUid)) {
                uids.push(uid);
            }
            const listing = new Listing(folderUid, this.options.nodeKeys ?? false);
            for await (const node of this.sdk.iterateNodes(uids)) {
                if ('missingUid' in node) {
                    continue;
                }
                const entry = toEntry(node);
                if (isSkipped(entry)) {
                    if (entry.skipped !== 'trashed') {
                        this.logger.warn(`Skipping node ${node.uid}: ${entry.skipped}`);
                    }
                    continue;
                }
                listing.set(entry);
            }
            return listing;
        });
    }

    private loadRoot(): Promise<Entry> {
        return this.backoff.run(async () => {
            let entry = toEntry(await this.sdk.getMyFilesRootFolder());
            if (isSkipped(entry)) {
                throw new Error(`Cannot serve the root of My files: ${entry.skipped}`);
            }
            this.myFilesRoot = entry;
            this.applyRestore(entry);
            const rootPath = this.options.rootPath ?? [];
            for (const segment of rootPath) {
                if (entry.kind !== 'folder') {
                    throw missingRoot(rootPath);
                }
                // A restored listing may predate a rename or trash of the root folder, and the
                // event replay comes too late to undo a root resolved through it: list from Drive.
                this.listings.delete(entry.uid);
                const child: Entry | undefined = (await this.listing(entry.uid)).get(segment);
                if (!child || child.kind !== 'folder') {
                    throw missingRoot(rootPath);
                }
                entry = child;
            }
            return entry;
        });
    }

    /** Installs the saved listings, once, if they were taken of this My files root and scope. */
    private applyRestore(myFilesRoot: Entry): void {
        const saved = this.pendingRestore;
        this.pendingRestore = undefined;
        if (!saved) {
            return;
        }
        if (saved.rootUid !== myFilesRoot.uid || saved.eventScopeId !== myFilesRoot.treeEventScopeId) {
            this.logger.info('Ignoring the saved listings: they belong to another My files');
            return;
        }
        for (const [folderUid, entries] of saved.listings) {
            const listing = Listing.of(folderUid, entries);
            const pending = Promise.resolve(listing);
            this.loaded.set(pending, listing);
            this.listings.set(folderUid, pending);
        }
        this.restoredFrom = saved.lastEventId;
    }
}

/** The error for a configured root folder My files does not hold. */
function missingRoot(rootPath: string[]): DriveError {
    return new DriveError(500, `Root folder /${rootPath.join('/')} does not exist in My files`);
}

