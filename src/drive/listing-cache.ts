import { chmod, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import { type Entry, type HeldEntry, heldEntry } from './entry';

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
    listings: Map<string, HeldEntry[]>;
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

    /**
     * The saved snapshot, or `undefined` when there is none or it is not in this version's format.
     * Reads the file a piece at a time and parses one folder's listing at a time, so the whole file
     * is never in memory as text or as parsed JSON (MAC-3598).
     */
    async read(): Promise<ListingSnapshot | undefined> {
        const header: Record<string, unknown> = {};
        const listings = new Map<string, HeldEntry[]>();
        let listingsSeen = false;
        const valid = () =>
            header.version === FORMAT_VERSION &&
            typeof header.rootUid === 'string' &&
            typeof header.eventScopeId === 'string' &&
            typeof header.lastEventId === 'string';
        try {
            await readMembers(Bun.file(this.filePath).stream(), {
                header: (key, value) => {
                    header[key] = value;
                    // `listings` comes here only when it is not an object.
                    if (key === 'listings') throw new Error('listings is not an object');
                },
                listing: (folderUid, value) => {
                    // The file names its version and scope before its listings; a file that does not is not ours.
                    if (!valid() || !Array.isArray(value)) throw new Error('not a listing file');
                    listingsSeen = true;
                    const entries: HeldEntry[] = [];
                    for (const stored of value as unknown[]) {
                        const entry = toEntry(stored, folderUid, header.eventScopeId as string);
                        if (!entry) throw new Error('not a listing entry');
                        entries.push(heldEntry(entry, folderUid));
                    }
                    listings.set(folderUid, entries);
                },
                listingsObject: () => {
                    listingsSeen = true;
                },
            });
        } catch {
            return undefined;
        }
        if (!valid() || !listingsSeen) {
            return undefined;
        }
        return { rootUid: header.rootUid as string, eventScopeId: header.eventScopeId as string, lastEventId: header.lastEventId as string, listings };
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

type MemberHandlers = {
    /** A member of the top object, other than an object-valued `listings`. */
    header: (key: string, value: unknown) => void;
    /** A member of the top object's `listings` object: one folder's listing. */
    listing: (folderUid: string, value: unknown) => void;
    /** The top object's `listings` member is an object. */
    listingsObject: () => void;
};

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * Splits a stream of one JSON object into its members, and the members of its `listings` object
 * into theirs, and parses each of those on its own. Only one member's text is held at a time.
 * Throws when the text is not a JSON object, or a handler throws.
 */
async function readMembers(stream: ReadableStream<Uint8Array>, handlers: MemberHandlers): Promise<void> {
    /** Open objects and arrays. Members are split at depth 1, and at depth 2 inside `listings`. */
    let depth = 0;
    let inListings = false;
    /** At a member's depth: what comes next. */
    let phase = 'key' as 'key' | 'colon' | 'value' | 'capture' | 'next';
    let inString = false;
    let escaped = false;
    let key = '';
    /** The text of the key or value being read: the pieces from earlier chunks, and where it starts in this one. */
    let parts: Uint8Array[] = [];
    let capturing = false;
    let start = 0;
    let done = false;

    for await (const chunk of stream) {
        if (done) break;
        start = 0;
        const take = (end: number): string => {
            parts.push(chunk.subarray(start, end));
            const text = DECODER.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts));
            parts = [];
            capturing = false;
            return text;
        };
        const emit = (end: number) => {
            const value: unknown = JSON.parse(take(end));
            if (inListings) handlers.listing(key, value);
            else handlers.header(key, value);
        };
        const close = () => {
            if (inListings) {
                inListings = false;
                depth = 1;
                phase = 'next';
            } else {
                depth = 0;
                done = true;
            }
        };
        let nextBackslash = -1;
        for (let i = 0; i < chunk.length && !done; i++) {
            const c = chunk[i]!;
            if (inString) {
                if (escaped) {
                    escaped = false;
                    continue;
                }
                // Jump to the next quote or backslash: most of the file is inside strings.
                if (nextBackslash !== Infinity && nextBackslash < i) {
                    const found = chunk.indexOf(BACKSLASH, i);
                    nextBackslash = found < 0 ? Infinity : found;
                }
                const quote = chunk.indexOf(QUOTE, i);
                const stop = Math.min(quote < 0 ? Infinity : quote, nextBackslash);
                if (stop === Infinity) {
                    i = chunk.length;
                    break;
                }
                i = stop;
                if (chunk[i] === BACKSLASH) {
                    escaped = true;
                    continue;
                }
                inString = false;
                if (phase === 'key' && capturing) {
                    key = JSON.parse(take(i + 1)) as string;
                    phase = 'colon';
                }
                continue;
            }
            if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) continue;
            const level = inListings ? 2 : 1;
            if (depth === 0) {
                if (c !== 0x7b) throw new Error('not a JSON object');
                depth = 1;
                phase = 'key';
                continue;
            }
            // `close` sets 'next', which the checker does not see.
            const at = phase as typeof phase | 'next';
            if (depth === level && at !== 'value' && at !== 'capture') {
                if (at === 'key' && c === QUOTE) {
                    capturing = true;
                    start = i;
                    inString = true;
                } else if (at === 'colon' && c === 0x3a) phase = 'value';
                else if (at === 'next' && c === 0x2c) phase = 'key';
                else if ((at === 'key' || at === 'next') && c === 0x7d) close();
                else throw new Error(`unexpected ${String.fromCharCode(c)} where the ${at} of a member goes`);
                continue;
            }
            if (depth === level && phase === 'value') {
                if (!inListings && key === 'listings' && c === 0x7b) {
                    handlers.listingsObject();
                    inListings = true;
                    depth = 2;
                    phase = 'key';
                    continue;
                }
                capturing = true;
                start = i;
                phase = 'capture';
            }
            // Inside a value: its end is the comma or brace that brings it back to the member's depth.
            if (c === QUOTE) inString = true;
            else if (c === 0x7b || c === 0x5b) depth++;
            else if (depth === level && c === 0x2c) {
                emit(i);
                phase = 'key';
            } else if (depth === level && c === 0x7d) {
                emit(i);
                close();
            } else if (c === 0x7d || c === 0x5d) depth--;
        }
        if (capturing) {
            parts.push(chunk.slice(start));
        }
    }
    if (!done) throw new Error('the file ends early');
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
            writeEntry(json, entries[index]!, snapshot.eventScopeId);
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
 * the folder the entry is listed under, as the held entry leaves it out, and `treeEventScopeId`
 * when it is the snapshot's scope.
 */
function writeEntry(json: JsonBytes, entry: HeldEntry, eventScopeId: string): void {
    json.ascii('{"uid":');
    json.uid(entry.volume, entry.node);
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
    if (entry.revision !== undefined) {
        json.ascii(',"revisionUid":');
        json.uid(entry.volume, entry.node, entry.revision);
    }
    optional(json, ',"parentUid":', entry.parentUid);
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

    /** One Date, reset for each date written, so a save makes none. */
    private readonly scratch = new Date(0);

    /**
     * A date, in milliseconds since the epoch, as a quoted ISO 8601 string, as JSON.stringify writes
     * it. Drive dates fall in years 0 to 9999, which toISOString writes with four year digits.
     */
    date(ms: number): void {
        const value = this.scratch;
        value.setTime(ms);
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
        this.ascii('"');
        this.unquoted(text);
        this.ascii('"');
    }

    /** A UID made of its parts, `<volume>~<node>[~<revision>]`, as `string` writes it, without making the string. An empty volume is no part. */
    uid(volume: string, node: string, revision?: string): void {
        this.ascii('"');
        if (volume !== '') {
            this.unquoted(volume);
            this.ascii('~');
        }
        this.unquoted(node);
        if (revision !== undefined) {
            this.ascii('~');
            this.unquoted(revision);
        }
        this.ascii('"');
    }

    /** `text` escaped as in a JSON string, without its quotes. */
    private unquoted(text: string): void {
        if (PLAIN.test(text)) this.ascii(text);
        else this.utf8(JSON.stringify(text).slice(1, -1));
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
