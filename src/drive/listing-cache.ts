import { chmod, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import type { Entry } from './entry';

export const LISTING_CACHE_FILE_NAME = 'listing-cache.json';
const FORMAT_VERSION = 1;
/** How much of the file a write builds before it hands the event loop back. */
const SLICE_BYTES = 2 ** 20;

/** The tree's loaded listings, and the Drive event they are true up to. */
export type ListingSnapshot = {
    /** UID of My files' root folder: a snapshot of another account or volume does not apply. */
    rootUid: string;
    /** The event scope the watcher reads, which `lastEventId` belongs to. */
    eventScopeId: string;
    lastEventId: string;
    /** Each loaded folder's children, by folder UID. */
    listings: Map<string, Entry[]>;
};

/**
 * An entry as the file holds it. `parentUid` is left out when it is the folder the entry is
 * listed under, and `treeEventScopeId` when it is the snapshot's scope: those two would repeat
 * on every entry.
 */
type StoredEntry = Omit<Entry, 'modified' | 'created' | 'armoredNodeKey' | 'treeEventScopeId'> & {
    modified: string;
    created: string;
    treeEventScopeId?: string;
};

type StoredSnapshot = {
    version: typeof FORMAT_VERSION;
    savedAt: string;
    rootUid: string;
    eventScopeId: string;
    lastEventId: string;
    listings: Record<string, StoredEntry[]>;
};

/**
 * Keeps the tree's listings across restarts in one JSON file in the state dir.
 *
 * The file holds the clear-text names of the cached folders' children, so it
 * gets mode 0600 in a 0700 dir, as the session does. A file this version
 * cannot read is ignored: the serve then lists from Drive, as on a first start.
 *
 * It holds no node keys. Only `migrate-node-keys` reads them, and it lists
 * Drive itself; a file an earlier release wrote with them still loads, and
 * they are dropped. Without them the file is about a fifth of the size.
 */
export class ListingCacheFile {
    readonly filePath: string;

    constructor(readonly stateDir: string) {
        this.filePath = path.join(stateDir, LISTING_CACHE_FILE_NAME);
    }

    /** The saved snapshot, or `undefined` when there is none or it is not in this version's format. */
    async read(): Promise<ListingSnapshot | undefined> {
        let stored: Partial<StoredSnapshot>;
        try {
            stored = JSON.parse(await Bun.file(this.filePath).text()) as Partial<StoredSnapshot>;
        } catch {
            return undefined;
        }
        if (
            stored?.version !== FORMAT_VERSION ||
            typeof stored.rootUid !== 'string' ||
            typeof stored.eventScopeId !== 'string' ||
            typeof stored.lastEventId !== 'string' ||
            typeof stored.listings !== 'object' ||
            stored.listings === null
        ) {
            return undefined;
        }
        const listings = new Map<string, Entry[]>();
        for (const [folderUid, storedEntries] of Object.entries(stored.listings)) {
            if (!Array.isArray(storedEntries)) {
                return undefined;
            }
            const entries: Entry[] = [];
            for (const storedEntry of storedEntries as unknown[]) {
                const entry = toEntry(storedEntry, folderUid, stored.eventScopeId);
                if (!entry) {
                    return undefined;
                }
                entries.push(entry);
            }
            listings.set(folderUid, entries);
        }
        return { rootUid: stored.rootUid, eventScopeId: stored.eventScopeId, lastEventId: stored.lastEventId, listings };
    }

    /**
     * Replaces the file whole, so a crash mid-write leaves the old snapshot or the new one, never half.
     * Builds and writes the file a slice at a time, handing the event loop back between slices, so
     * requests go on while a large tree saves and the whole file is never in memory at once.
     * Removes the temporary files of earlier saves that died midway first.
     * Returns the bytes written.
     */
    async write(snapshot: ListingSnapshot): Promise<number> {
        await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
        await chmod(this.stateDir, 0o700);
        await this.removeLeftovers();
        const tmpPath = `${this.filePath}.${process.pid}.tmp`;
        try {
            const file = await open(tmpPath, 'w', 0o600);
            let bytes = 0;
            try {
                await chmod(tmpPath, 0o600);
                for (const slice of slices(snapshot)) {
                    let written = 0;
                    while (written < slice.length) {
                        written += (await file.write(slice, written)).bytesWritten;
                    }
                    bytes += slice.length;
                    await new Promise<void>((resolve) => setImmediate(resolve));
                }
            } finally {
                await file.close();
            }
            await rename(tmpPath, this.filePath);
            return bytes;
        } catch (error) {
            // The temporary file holds the clear-text names too; do not leave it behind.
            await rm(tmpPath, { force: true }).catch(() => {});
            throw error;
        }
    }

    /** Deletes the file, and any temporary file a save that died midway left. */
    async remove(): Promise<void> {
        await rm(this.filePath, { force: true });
        await this.removeLeftovers();
    }

    /** Deletes the temporary files of saves that died midway; each is as large as the file. */
    private async removeLeftovers(): Promise<void> {
        let names: string[];
        try {
            names = await readdir(this.stateDir);
        } catch {
            return;
        }
        const leftover = (name: string) => name.startsWith(`${LISTING_CACHE_FILE_NAME}.`) && name.endsWith('.tmp');
        for (const name of names.filter(leftover)) {
            await rm(path.join(this.stateDir, name), { force: true });
        }
    }
}

/**
 * The file's JSON, in pieces of about SLICE_BYTES each. Each piece is a view of one buffer that the
 * next piece overwrites, so write it before you take the next. Entries go straight into that buffer,
 * with no object or string made for each, so a save makes almost no garbage however large the tree.
 */
function* slices(snapshot: ListingSnapshot): Generator<Uint8Array> {
    const json = new JsonBytes();
    const header: Omit<StoredSnapshot, 'listings'> = {
        version: FORMAT_VERSION,
        savedAt: new Date().toISOString(),
        rootUid: snapshot.rootUid,
        eventScopeId: snapshot.eventScopeId,
        lastEventId: snapshot.lastEventId,
    };
    json.utf8(`${JSON.stringify(header).slice(0, -1)},"listings":{`);
    let firstFolder = true;
    for (const [folderUid, entries] of snapshot.listings) {
        if (!firstFolder) json.ascii(',');
        firstFolder = false;
        json.string(folderUid);
        json.ascii(':[');
        for (let index = 0; index < entries.length; index++) {
            if (index > 0) json.ascii(',');
            writeEntry(json, entries[index]!, folderUid, snapshot.eventScopeId);
            if (json.length >= SLICE_BYTES) {
                yield json.take();
            }
        }
        json.ascii(']');
    }
    json.ascii('}}');
    yield json.take();
}

/**
 * An entry as the file holds it: the fields of StoredEntry, with `parentUid` left out when it is
 * the folder the entry is listed under, and `treeEventScopeId` when it is the snapshot's scope.
 */
function writeEntry(json: JsonBytes, entry: Entry, folderUid: string, eventScopeId: string): void {
    json.ascii('{"uid":');
    json.string(entry.uid);
    json.ascii(',"name":');
    json.string(entry.name);
    json.ascii(entry.kind === 'file' ? ',"kind":"file","size":' : ',"kind":"folder","size":');
    json.number(entry.size);
    json.ascii(',"modified":');
    json.date(entry.modified);
    json.ascii(',"created":');
    json.date(entry.created);
    optional(json, ',"mediaType":', entry.mediaType);
    optional(json, ',"sha1":', entry.sha1);
    optional(json, ',"revisionUid":', entry.revisionUid);
    optional(json, ',"parentUid":', entry.parentUid, folderUid);
    optional(json, ',"treeEventScopeId":', entry.treeEventScopeId, eventScopeId);
    json.ascii('}');
}

/** Writes `key` (`,"name":`) and `value`, unless the value is unset or the reader can tell it already. */
function optional(json: JsonBytes, key: string, value: string | undefined, implied?: string): void {
    if (value === undefined || value === implied) return;
    json.ascii(key);
    json.string(value);
}

const UTF8 = new TextEncoder();
/**
 * Printable ASCII with no quote or backslash: JSON.stringify writes it unchanged, so it goes in byte
 * for byte. Any other text goes through JSON.stringify.
 */
const PLAIN = /^[ !#-\[\]-~]*$/;

/** JSON text as UTF-8, built in one buffer that grows until it holds a slice and its last entry. */
class JsonBytes {
    private bytes = new Uint8Array(2 ** 16);
    length = 0;

    /** The text so far, as a view that stays valid until the next write; the buffer starts over. */
    take(): Uint8Array {
        const view = this.bytes.subarray(0, this.length);
        this.length = 0;
        return view;
    }

    /** Plain ASCII text, as PLAIN matches it. */
    ascii(text: string): void {
        this.room(text.length);
        for (let i = 0; i < text.length; i++) this.bytes[this.length++] = text.charCodeAt(i);
    }

    /** Any text, as UTF-8. */
    utf8(text: string): void {
        this.room(text.length * 3);
        this.length += UTF8.encodeInto(text, this.bytes.subarray(this.length)).written;
    }

    /** A byte count or other non-negative integer, as JSON.stringify writes it. */
    number(value: number): void {
        this.digits(value, 1);
    }

    /**
     * A date as a quoted ISO 8601 string, as JSON.stringify writes it. Drive dates fall in years
     * 0 to 9999, which toISOString writes with four year digits.
     */
    date(value: Date): void {
        this.ascii('"');
        this.digits(value.getUTCFullYear(), 4);
        this.ascii('-');
        this.digits(value.getUTCMonth() + 1, 2);
        this.ascii('-');
        this.digits(value.getUTCDate(), 2);
        this.ascii('T');
        this.digits(value.getUTCHours(), 2);
        this.ascii(':');
        this.digits(value.getUTCMinutes(), 2);
        this.ascii(':');
        this.digits(value.getUTCSeconds(), 2);
        this.ascii('.');
        this.digits(value.getUTCMilliseconds(), 3);
        this.ascii('Z"');
    }

    /** A non-negative integer in decimal, padded with zeros to `width` digits. */
    private digits(value: number, width: number): void {
        let count = 1;
        for (let rest = value; rest >= 10; rest = Math.floor(rest / 10)) count++;
        count = Math.max(count, width);
        this.room(count);
        for (let at = this.length + count - 1, rest = value; at >= this.length; at--, rest = Math.floor(rest / 10)) {
            this.bytes[at] = 0x30 + (rest % 10);
        }
        this.length += count;
    }

    /**
     * A string, quoted and escaped as JSON.stringify does it. Most names are plain ASCII and go
     * straight in; JSON.stringify writes the rest, which makes one short string for each.
     */
    string(text: string): void {
        if (PLAIN.test(text)) {
            this.ascii('"');
            this.ascii(text);
            this.ascii('"');
        } else {
            this.utf8(JSON.stringify(text));
        }
    }

    private room(needed: number): void {
        if (this.length + needed <= this.bytes.length) return;
        const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.length + needed));
        grown.set(this.bytes.subarray(0, this.length));
        this.bytes = grown;
    }
}

/** A stored entry as an Entry, or `undefined` when any field is missing or of the wrong type. */
function toEntry(stored: unknown, folderUid: string, eventScopeId: string): Entry | undefined {
    if (typeof stored !== 'object' || stored === null) {
        return undefined;
    }
    const entry = stored as Record<string, unknown>;
    const modified = toDate(entry.modified);
    const created = toDate(entry.created);
    if (
        typeof entry.uid !== 'string' ||
        typeof entry.name !== 'string' ||
        (entry.kind !== 'file' && entry.kind !== 'folder') ||
        typeof entry.size !== 'number' ||
        !modified ||
        !created ||
        !['mediaType', 'sha1', 'revisionUid', 'parentUid', 'treeEventScopeId', 'armoredNodeKey'].every(
            (field) => entry[field] === undefined || typeof entry[field] === 'string',
        )
    ) {
        return undefined;
    }
    // An earlier release saved each file's node key; the serve never reads it from here.
    const { armoredNodeKey: _, ...rest } = entry as Omit<Entry, 'modified' | 'created'>;
    return { ...rest, modified, created, parentUid: rest.parentUid ?? folderUid, treeEventScopeId: rest.treeEventScopeId ?? eventScopeId };
}

function toDate(value: unknown): Date | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
}
