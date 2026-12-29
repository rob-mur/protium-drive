import { type NodeEntity, NodeType } from '@protontech/drive-sdk';

/** A file or folder as the WebDAV layer sees it. */
export type Entry = {
    uid: string;
    name: string;
    kind: 'file' | 'folder';
    /** Clear-text size in bytes; 0 for folders. */
    size: number;
    modified: Date;
    created: Date;
    mediaType?: string;
    sha1?: string;
    /** Changes with each new revision; used as the ETag. */
    revisionUid?: string;
    /** UID of the folder that holds this node; missing for a root folder. */
    parentUid?: string;
    treeEventScopeId: string;
    /** A file's node key, armored and still locked; `migrate-node-keys` reads its version and lock from it. */
    armoredNodeKey?: string;
};

export type Skipped = { skipped: string };

/** Linux NAME_MAX: the most bytes one path segment can hold. */
const NAME_MAX_BYTES = 255;

/** Why no path can reach `name`, or undefined when one can. */
function unservableName(name: string): string | undefined {
    if (name === '.' || name === '..') {
        return `name ${name} is a path segment`;
    }
    if (name.includes('/')) {
        return 'name has a slash';
    }
    if (name.includes('\0')) {
        return 'name has a NUL';
    }
    if (Buffer.byteLength(name, 'utf8') > NAME_MAX_BYTES) {
        return `name is over ${NAME_MAX_BYTES} bytes`;
    }
    return undefined;
}

/**
 * Converts an SDK node. Returns `{ skipped }` for nodes the server must not
 * show: trashed nodes, names the SDK cannot decrypt, names no path can reach
 * (`.`, `..`, a slash, a NUL, over 255 bytes), albums, and files with no
 * clear-text size (a size of 0 would make rclone copy them as empty files).
 */
export function toEntry(node: NodeEntity): Entry | Skipped {
    if (node.trashTime) {
        return { skipped: 'trashed' };
    }
    if (!node.name.ok) {
        return { skipped: 'name cannot be decrypted' };
    }
    const unservable = unservableName(node.name.value);
    if (unservable) {
        return { skipped: unservable };
    }
    const base = {
        uid: node.uid,
        name: node.name.value,
        created: node.creationTime,
        parentUid: node.parentUid,
        treeEventScopeId: node.treeEventScopeId,
    };
    if (node.type === NodeType.Folder) {
        return { ...base, kind: 'folder', size: 0, modified: node.modificationTime };
    }
    if (node.type !== NodeType.File && node.type !== NodeType.Photo) {
        return { skipped: `type ${node.type} is not served` };
    }
    const revision = node.activeRevision;
    // The uploader's client claims the size and modification time; the listing file holds only
    // byte counts and dates that toISOString writes with four year digits.
    const size = revision?.claimedSize;
    if (revision === undefined || !(Number.isSafeInteger(size) && size! >= 0)) {
        return { skipped: 'no clear-text size' };
    }
    return {
        ...base,
        kind: 'file',
        size: size!,
        modified: fourDigitYear(revision.claimedModificationTime) ?? node.modificationTime,
        mediaType: node.mediaType === undefined ? undefined : cleanMediaType(node.mediaType),
        sha1: revision.claimedDigests?.sha1,
        revisionUid: revision.uid,
        armoredNodeKey: node.encryptedCrypto?.armoredKey,
    };
}

/** The date, when its year is 0 to 9999; else `undefined`. */
function fourDigitYear(date: Date | undefined): Date | undefined {
    const year = date?.getUTCFullYear();
    return year !== undefined && year >= 0 && year <= 9999 ? date : undefined;
}

// RFC 9110 section 8.3.1: type "/" subtype *( OWS ";" OWS [ name "=" ( token / quoted-string ) ] ),
// kept to US-ASCII so the value is always a valid header value.
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED_STRING = '"(?:[\\t \\x21\\x23-\\x5b\\x5d-\\x7e]|\\\\[\\t \\x21-\\x7e])*"';
const MEDIA_TYPE = new RegExp(`^${TOKEN}/${TOKEN}(?:[ \\t]*;[ \\t]*(?:${TOKEN}=(?:${TOKEN}|${QUOTED_STRING}))?)*$`);

/**
 * The Drive's media type when it is a valid media type, else `application/octet-stream`. The value
 * comes from whoever uploaded the file and goes into the Content-Type header and PROPFIND, so a CR,
 * LF or other control character in it must never reach them.
 */
function cleanMediaType(mediaType: string): string {
    return MEDIA_TYPE.test(mediaType) ? mediaType : 'application/octet-stream';
}

export function isSkipped(value: Entry | Skipped): value is Skipped {
    return 'skipped' in value;
}

/**
 * An entry as the tree keeps it in memory. A serve holds about 300k of them (MAC-3598), so it
 * keeps each UID without the volume ID that `uid`, `parentUid` and `revisionUid` all start with,
 * shares one copy of the volume and scope IDs and the media types, keeps dates as numbers, and
 * leaves out the parent when it is the folder the entry is listed under. `heldEntry` and
 * `entryOf` convert.
 */
export type HeldEntry = {
    /** The volume part of `uid` (`<volume>~<node>`), shared; empty when the UID has none. */
    volume: string;
    /** `uid` without the volume part. */
    node: string;
    name: string;
    kind: 'file' | 'folder';
    size: number;
    /** Milliseconds since the epoch. */
    modified: number;
    created: number;
    mediaType?: string;
    sha1?: string;
    /** `revisionUid` without the `<uid>~` it starts with. */
    revision?: string;
    /** Set only when it is not the folder the entry is listed under. */
    parentUid?: string;
    treeEventScopeId: string;
    /** Kept only for `migrate-node-keys`; the serve does not read it. */
    armoredNodeKey?: string;
};

/** The held form of an entry listed in `folderUid`. Keeps the node key only when `nodeKey` is set. */
export function heldEntry(entry: Entry, folderUid: string, nodeKey = false): HeldEntry {
    const cut = entry.uid.indexOf('~');
    const held: HeldEntry = {
        volume: cut < 0 ? '' : shared(entry.uid.slice(0, cut)),
        node: cut < 0 ? entry.uid : copied(entry.uid.slice(cut + 1)),
        name: entry.name,
        kind: entry.kind,
        size: entry.size,
        modified: entry.modified.getTime(),
        created: entry.created.getTime(),
        treeEventScopeId: shared(entry.treeEventScopeId),
    };
    if (entry.mediaType !== undefined) held.mediaType = shared(entry.mediaType);
    if (entry.sha1 !== undefined) held.sha1 = entry.sha1;
    if (entry.revisionUid !== undefined) {
        // The SDK makes every revision UID as `<volume>~<node>~<revision>` (makeNodeRevisionUid).
        if (!entry.revisionUid.startsWith(`${entry.uid}~`)) throw new Error(`revision UID ${entry.revisionUid} is not under ${entry.uid}`);
        held.revision = copied(entry.revisionUid.slice(entry.uid.length + 1));
    }
    if (entry.parentUid !== folderUid) held.parentUid = entry.parentUid;
    if (nodeKey && entry.armoredNodeKey !== undefined) held.armoredNodeKey = entry.armoredNodeKey;
    return held;
}

/** The UID of a held entry. */
export function uidOf(held: HeldEntry): string {
    return held.volume === '' ? held.node : `${held.volume}~${held.node}`;
}

/** The entry a held entry listed in `folderUid` stands for. */
export function entryOf(held: HeldEntry, folderUid: string): Entry {
    const uid = uidOf(held);
    const entry: Entry = {
        uid,
        name: held.name,
        kind: held.kind,
        size: held.size,
        modified: new Date(held.modified),
        created: new Date(held.created),
        parentUid: held.parentUid ?? folderUid,
        treeEventScopeId: held.treeEventScopeId,
    };
    if (held.mediaType !== undefined) entry.mediaType = held.mediaType;
    if (held.sha1 !== undefined) entry.sha1 = held.sha1;
    if (held.revision !== undefined) entry.revisionUid = `${uid}~${held.revision}`;
    if (held.armoredNodeKey !== undefined) entry.armoredNodeKey = held.armoredNodeKey;
    return entry;
}

/**
 * Bun's `slice` keeps the whole string it was cut from alive, so a UID cut that way saves no memory.
 * This copies the text into a string of its own. Proton's IDs are ASCII; other text is kept as is.
 */
function copied(text: string): string {
    return LATIN1.test(text) ? Buffer.from(text, 'latin1').toString('latin1') : text;
}
const LATIN1 = /^[\x00-\xff]*$/;

/** The most distinct strings `shared` keeps one copy of; past it, a string is held as it is. */
const SHARED_MAX = 1024;
const sharedStrings = new Map<string, string>();

/** One copy of a string many entries repeat: a volume or scope ID, a media type. */
function shared(text: string): string {
    const known = sharedStrings.get(text);
    if (known !== undefined) return known;
    if (sharedStrings.size >= SHARED_MAX) return text;
    const own = copied(text);
    sharedStrings.set(own, own);
    return own;
}
