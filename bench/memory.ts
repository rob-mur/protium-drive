/**
 * The serve's memory on a tree the size of the live one (MAC-3598): 305k entries in 12.7k folders,
 * with UIDs as long as Proton's. Each phase runs in its own process, so one phase's garbage never
 * counts against the next:
 *
 *  - `live`: lists every folder through a fake SDK, as a serve that started with no listing file,
 *    reports its steady RSS, then saves the listing file and reports the save's peak.
 *  - `restore`: reads that file as a restarted serve does, and reports the read's peak, the steady
 *    RSS and a save's peak.
 *
 * `bun bench/memory.ts [--folders 12700] [--entries 305000]`. RSS is the process's, after a full GC;
 * a peak is the most RSS the step reached (VmHWM, reset before the step).
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type NodeEntity, NodeType } from '@protontech/drive-sdk';

import { Backoff } from '../src/drive/backoff';
import { ListingCacheFile } from '../src/drive/listing-cache';
import type { DriveSdk } from '../src/drive/sdk';
import { DriveTree } from '../src/drive/tree';

const QUIET = { debug() {}, info() {}, warn() {}, error() {} };
const MiB = 2 ** 20;

/** A base64url ID as long as Proton's volume, node and revision IDs. */
const id = (kind: string, index: number) => `${kind}${index}`.padEnd(88, 'Q');
const VOLUME = id('volume', 1);
const uidOf = (index: number) => `${VOLUME}~${id('node', index)}`;
/** About as long as a locked v4 node key in ASCII armor. */
const ARMORED_KEY = `-----BEGIN PGP PRIVATE KEY BLOCK-----\n\n${'A'.repeat(640)}\n=AAAA\n-----END PGP PRIVATE KEY BLOCK-----`;

/** A new copy of the text, as each node the SDK decrypts holds its own. */
const fresh = (text: string) => Buffer.from(text).toString();

/**
 * Root, then `top` folders, each holding its share of the other folders; files spread evenly over
 * those leaf folders. Node `i` is a folder when `i < folders`. Nodes are made on each ask, as the
 * SDK decrypts them anew, so the tree holds the only copy of each string.
 */
function shape(folders: number, entries: number) {
    const top = Math.round(Math.sqrt(folders));
    const leaves = folders - 1 - top;
    const files = entries - (folders - 1);
    const children = (folder: number): number[] => {
        if (folder === 0) return Array.from({ length: top }, (_, i) => 1 + i);
        if (folder <= top) {
            const out: number[] = [];
            for (let leaf = folder - 1; leaf < leaves; leaf += top) out.push(1 + top + leaf);
            return out;
        }
        const leaf = folder - 1 - top;
        const out: number[] = [];
        for (let file = leaf; file < files; file += leaves) out.push(folders + file);
        return out;
    };
    const parentOf = (node: number): number =>
        node <= top ? 0 : node < folders ? 1 + ((node - 1 - top) % top) : 1 + top + ((node - folders) % leaves);
    const node = (index: number): NodeEntity => {
        const base = {
            uid: uidOf(index),
            parentUid: index === 0 ? undefined : uidOf(parentOf(index)),
            name: { ok: true, value: index < folders ? `Folder ${index}` : `IMG_20240101_${String(index).padStart(6, '0')}.jpg` },
            creationTime: new Date(1_700_000_000_000 + index * 1000),
            modificationTime: new Date(1_700_000_000_000 + index * 1000),
            treeEventScopeId: fresh(VOLUME),
        };
        if (index < folders) return { ...base, type: NodeType.Folder } as unknown as NodeEntity;
        return {
            ...base,
            type: NodeType.Photo,
            mediaType: 'image/jpeg',
            encryptedCrypto: { armoredKey: fresh(ARMORED_KEY) },
            activeRevision: {
                uid: `${uidOf(index)}~${id('revision', index)}`,
                claimedSize: 3_000_000 + index,
                claimedModificationTime: new Date(1_700_000_000_000 + index * 1000),
                claimedDigests: { sha1: (index.toString(16) + 'a'.repeat(40)).slice(0, 40) },
            },
        } as unknown as NodeEntity;
    };
    const indexOf = (uid: string) => Number(uid.slice(VOLUME.length + 1 + 4).replace(/Q+$/, ''));
    const sdk = {
        getMyFilesRootFolder: async () => node(0),
        async *iterateFolderChildrenNodeUids(folderUid: string) {
            yield* children(indexOf(folderUid)).map(uidOf);
        },
        async *iterateNodes(uids: string[]) {
            for (const uid of uids) yield node(indexOf(uid));
        },
    } as unknown as DriveSdk;
    return { sdk, top };
}

function gc(): number {
    Bun.gc(true);
    Bun.gc(true);
    return process.memoryUsage().rss;
}

/** Resets VmHWM to the current RSS (Linux 4.0+). */
async function resetPeak(): Promise<void> {
    await writeFile('/proc/self/clear_refs', '5');
}

async function peak(): Promise<number> {
    const status = await readFile('/proc/self/status', 'utf8');
    return Number(/VmHWM:\s+(\d+) kB/.exec(status)![1]) * 1024;
}

type Result = Record<string, number>;

async function save(tree: DriveTree, file: ListingCacheFile, result: Result): Promise<void> {
    gc();
    await resetPeak();
    const bytes = await file.write({ ...tree.snapshot()!, lastEventId: 'event-1' });
    result.savePeak = await peak();
    result.fileBytes = bytes;
}

async function phase(name: string, dir: string, folders: number, entries: number): Promise<Result> {
    const { sdk } = shape(folders, entries);
    const file = new ListingCacheFile(dir);
    const result: Result = { baseline: gc() };
    await resetPeak();
    let tree: DriveTree;
    if (name === 'live') {
        tree = new DriveTree(sdk, QUIET, new Backoff());
        const walk = async (folder: Awaited<ReturnType<DriveTree['root']>>): Promise<void> => {
            for (const child of await tree.list(folder)) if (child.kind === 'folder') await walk(child);
        };
        await walk(await tree.root());
        result.loadPeak = await peak();
    } else {
        tree = new DriveTree(sdk, QUIET, new Backoff(), { restore: await file.read() });
        await tree.root();
        result.loadPeak = await peak();
    }
    const snapshot = tree.snapshot()!;
    result.folders = snapshot.listings.size;
    result.entries = [...snapshot.listings.values()].reduce((sum, listing) => sum + [...listing].length, 0);
    result.steady = gc();
    await save(tree, file, result);
    return result;
}

async function main(argv: string[]): Promise<void> {
    const flag = (name: string, fallback: string) => {
        const at = argv.indexOf(name);
        return at < 0 ? fallback : argv[at + 1]!;
    };
    const folders = Number(flag('--folders', '12700'));
    const entries = Number(flag('--entries', '305000'));
    const phaseName = flag('--phase', '');
    if (phaseName) {
        console.log(JSON.stringify(await phase(phaseName, flag('--dir', ''), folders, entries)));
        return;
    }
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pdm-memory-'));
    try {
        for (const name of ['live', 'restore']) {
            const child = Bun.spawnSync([process.execPath, import.meta.path, '--phase', name, '--dir', dir, '--folders', String(folders), '--entries', String(entries)], {
                stderr: 'inherit',
            });
            if (!child.success) throw new Error(`phase ${name} failed`);
            const result = JSON.parse(child.stdout.toString()) as Result;
            const mib = (key: string) => `${(result[key]! / MiB).toFixed(0)} MiB`;
            console.log(
                `${name.padEnd(8)} ${result.entries} entries in ${result.folders} folders: ` +
                    `load peak ${mib('loadPeak')}, steady ${mib('steady')} (baseline ${mib('baseline')}), ` +
                    `save peak ${mib('savePeak')}, file ${mib('fileBytes')}`,
            );
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

await main(process.argv.slice(2));
