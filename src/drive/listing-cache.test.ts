import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Entry } from './entry.ts';
import { LISTING_CACHE_FILE_NAME, ListingCacheFile, type ListingSnapshot } from './listing-cache.ts';

function stateDir(): string {
    return path.join(mkdtempSync(path.join(tmpdir(), 'listing-cache-')), 'state');
}

const photo: Entry = {
    uid: 'photo-1',
    name: 'IMG_0001.jpg',
    kind: 'file',
    size: 42,
    modified: new Date('2026-01-02T03:04:05.678Z'),
    created: new Date('2026-01-01T00:00:00Z'),
    mediaType: 'image/jpeg',
    sha1: 'abc',
    revisionUid: 'photo-1-rev',
    parentUid: 'photos',
    treeEventScopeId: 'volume-1',
    armoredNodeKey: '-----BEGIN PGP PRIVATE KEY BLOCK-----',
};

const snapshot: ListingSnapshot = {
    rootUid: 'root',
    eventScopeId: 'volume-1',
    lastEventId: 'event-7',
    listings: new Map([['photos', [photo]]]),
};

describe('ListingCacheFile', () => {
    test('a written snapshot reads back whole, dates and all, less the node keys', async () => {
        const cache = new ListingCacheFile(stateDir());
        await cache.write(snapshot);
        const read = await cache.read();
        const { armoredNodeKey: _, ...photoWithoutKey } = photo;
        expect(read).toEqual({ ...snapshot, listings: new Map([['photos', [photoWithoutKey]]]) });
        expect(read?.listings.get('photos')?.[0]).not.toHaveProperty('armoredNodeKey');
        expect(read?.listings.get('photos')?.[0]?.modified).toBeInstanceOf(Date);
    });

    test('the file holds no node keys: only migrate-node-keys reads them, and it lists Drive itself', async () => {
        const dir = stateDir();
        await new ListingCacheFile(dir).write(snapshot);
        const text = await Bun.file(path.join(dir, LISTING_CACHE_FILE_NAME)).text();
        expect(text).not.toContain('armoredNodeKey');
        expect(text).not.toContain('PGP');
    });

    test('a version-1 file an earlier release wrote, node keys and all, still loads, without the keys', async () => {
        const dir = stateDir();
        const cache = new ListingCacheFile(dir);
        mkdirSync(dir, { recursive: true });
        const stored = { ...photo, modified: photo.modified.toISOString(), created: photo.created.toISOString() };
        writeFileSync(
            path.join(dir, LISTING_CACHE_FILE_NAME),
            JSON.stringify({ version: 1, savedAt: '2026-01-01T00:00:00Z', rootUid: 'root', eventScopeId: 'volume-1', lastEventId: 'event-7', listings: { photos: [stored] } }),
        );
        const read = await cache.read();
        expect(read?.lastEventId).toBe('event-7');
        expect(read?.listings.get('photos')?.[0]).toMatchObject({ uid: 'photo-1', name: 'IMG_0001.jpg', sha1: 'abc' });
        expect(read?.listings.get('photos')?.[0]).not.toHaveProperty('armoredNodeKey');
    });

    test('the file leaves out a parent and scope that repeat the folder key and the snapshot scope, and reads them back', async () => {
        const dir = stateDir();
        const moved: Entry = { ...photo, uid: 'photo-2', parentUid: 'elsewhere', treeEventScopeId: 'volume-2' };
        const cache = new ListingCacheFile(dir);
        await cache.write({ ...snapshot, listings: new Map([['photos', [photo, moved]]]) });
        const raw = JSON.parse(await Bun.file(path.join(dir, LISTING_CACHE_FILE_NAME)).text());
        expect(raw.listings.photos[0]).not.toHaveProperty('parentUid');
        expect(raw.listings.photos[0]).not.toHaveProperty('treeEventScopeId');
        expect(raw.listings.photos[1]).toMatchObject({ parentUid: 'elsewhere', treeEventScopeId: 'volume-2' });
        const read = (await cache.read())?.listings.get('photos');
        expect(read?.map(({ parentUid, treeEventScopeId }) => ({ parentUid, treeEventScopeId }))).toEqual([
            { parentUid: 'photos', treeEventScopeId: 'volume-1' },
            { parentUid: 'elsewhere', treeEventScopeId: 'volume-2' },
        ]);
    });

    test('a write of a large tree holds its extra memory to a bounded amount', async () => {
        const dir = stateDir();
        const listings = new Map<string, Entry[]>();
        for (let folder = 0; folder < 1_000; folder++) {
            const folderUid = `volume-1~folder-${folder}-${'f'.repeat(60)}`;
            const entries = Array.from({ length: 200 }, (_, i) => ({
                ...photo,
                uid: `volume-1~photo-${folder}-${i}-${'n'.repeat(80)}`,
                name: `IMG_${folder}_${i}.jpg`,
                revisionUid: `volume-1~rev-${folder}-${i}-${'r'.repeat(80)}`,
                parentUid: folderUid,
            }));
            // Through JSON, as the tree's entries come: a string built by a template is first stored in
            // parts, and the write's first read of it would join them, which is the test's memory, not the write's.
            const parsed = JSON.parse(JSON.stringify(entries)) as Entry[];
            listings.set(
                JSON.parse(JSON.stringify(folderUid)) as string,
                parsed.map((entry) => ({ ...entry, modified: photo.modified, created: photo.created })),
            );
        }
        Bun.gc(true);
        const before = process.memoryUsage().rss;
        let peak = before;
        const sampler = setInterval(() => {
            peak = Math.max(peak, process.memoryUsage().rss);
        }, 5);
        const bytes = await new ListingCacheFile(dir).write({ ...snapshot, listings });
        clearInterval(sampler);
        // A write that built a string and an object per entry grew by about 60 MB here; this one grows by about 12 MB.
        expect(bytes).toBeGreaterThan(64 * 2 ** 20);
        expect(peak - before).toBeLessThan(32 * 2 ** 20);
    }, 30_000);

    test('the file is the JSON that JSON.stringify writes, for names with quotes, control characters and emoji', async () => {
        const dir = stateDir();
        const odd: Entry = {
            ...photo,
            name: 'a "b" \\ c\n\t\u0000\u001f é € \u2028 😀 \ud800 end',
            size: 2 ** 53 - 1,
            modified: new Date(Date.UTC(9999, 11, 31, 23, 59, 59, 999)),
            created: new Date(Date.UTC(5, 0, 1, 2, 3, 4, 5)),
        };
        const cache = new ListingCacheFile(dir);
        const accented: Entry = { ...photo, uid: 'accented', name: 'Été € 中.jpg' };
        await cache.write({ ...snapshot, listings: new Map([['ph"otos', [odd, accented]]]) });
        const raw = await Bun.file(path.join(dir, LISTING_CACHE_FILE_NAME)).text();
        expect(raw).toBe(JSON.stringify(JSON.parse(raw)));
        const [read, readAccented] = (await cache.read())?.listings.get('ph"otos') ?? [];
        expect(read).toMatchObject({ name: odd.name, size: odd.size, modified: odd.modified, created: odd.created });
        expect(readAccented?.name).toBe(accented.name);
    });

    test('a write gives the bytes it wrote, which are the size of the file', async () => {
        const dir = stateDir();
        const bytes = await new ListingCacheFile(dir).write(snapshot);
        expect(bytes).toBe(statSync(path.join(dir, LISTING_CACHE_FILE_NAME)).size);
    });

    test('a write of many listings lets the event loop run while it writes', async () => {
        const dir = stateDir();
        const entries: Entry[] = Array.from({ length: 50_000 }, (_, i) => ({ ...photo, uid: `photo-${i}`, name: `IMG_${i}.jpg` }));
        const big: ListingSnapshot = { ...snapshot, listings: new Map([['photos', entries]]) };
        let turns = 0;
        let writing = true;
        const turn = () => {
            turns++;
            if (writing) setImmediate(turn);
        };
        setImmediate(turn);
        const bytes = await new ListingCacheFile(dir).write(big);
        writing = false;
        // One turn at least for each MiB written, so no request waits for the whole file.
        expect(bytes).toBeGreaterThan(8 * 2 ** 20);
        expect(turns).toBeGreaterThanOrEqual(Math.floor(bytes / 2 ** 20));
        expect((await new ListingCacheFile(dir).read())?.listings.get('photos')).toHaveLength(50_000);
    });

    test('the file is listing-cache.json with mode 0600, in a 0700 state dir', async () => {
        const dir = stateDir();
        await new ListingCacheFile(dir).write(snapshot);
        expect(statSync(path.join(dir, LISTING_CACHE_FILE_NAME)).mode & 0o777).toBe(0o600);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
    });

    test('the file carries format version 1', async () => {
        const dir = stateDir();
        await new ListingCacheFile(dir).write(snapshot);
        const raw = JSON.parse(await Bun.file(path.join(dir, LISTING_CACHE_FILE_NAME)).text());
        expect(raw).toMatchObject({ version: 1, rootUid: 'root', eventScopeId: 'volume-1', lastEventId: 'event-7' });
        expect(typeof raw.savedAt).toBe('string');
        expect(raw.listings.photos[0].modified).toBe('2026-01-02T03:04:05.678Z');
    });

    test('a missing file reads as no snapshot', async () => {
        expect(await new ListingCacheFile(stateDir()).read()).toBeUndefined();
    });

    test('a file of another version is ignored, not an error', async () => {
        const dir = stateDir();
        const cache = new ListingCacheFile(dir);
        await cache.write(snapshot);
        const file = path.join(dir, LISTING_CACHE_FILE_NAME);
        const raw = JSON.parse(await Bun.file(file).text());
        writeFileSync(file, JSON.stringify({ ...raw, version: 2 }));
        expect(await cache.read()).toBeUndefined();
    });

    test('a file that is not JSON, or lacks a field, is ignored, not an error', async () => {
        const dir = stateDir();
        const cache = new ListingCacheFile(dir);
        await cache.write(snapshot);
        const file = path.join(dir, LISTING_CACHE_FILE_NAME);
        writeFileSync(file, '{"version":1,');
        expect(await cache.read()).toBeUndefined();
        writeFileSync(file, JSON.stringify({ version: 1, rootUid: 'root', eventScopeId: 'volume-1', listings: {} }));
        expect(await cache.read()).toBeUndefined();
        writeFileSync(
            file,
            JSON.stringify({ version: 1, rootUid: 'root', eventScopeId: 'volume-1', lastEventId: 'event-1', listings: { root: 'x' } }),
        );
        expect(await cache.read()).toBeUndefined();
    });

    test('a version-1 file whose listings are not entries is ignored, not an error', async () => {
        const dir = stateDir();
        const cache = new ListingCacheFile(dir);
        await cache.write(snapshot);
        const file = path.join(dir, LISTING_CACHE_FILE_NAME);
        const raw = JSON.parse(await Bun.file(file).text());
        const good = raw.listings.photos[0];
        const bad: unknown[] = [
            null,
            { ...good, name: undefined },
            { ...good, uid: undefined },
            { ...good, kind: 'album' },
            { ...good, size: '42' },
            { ...good, modified: undefined },
            { ...good, modified: 'not a date' },
            { ...good, created: 'not a date' },
            { ...good, treeEventScopeId: 7 },
            { ...good, parentUid: 7 },
            'photo',
        ];
        for (const entry of bad) {
            writeFileSync(file, JSON.stringify({ ...raw, listings: { photos: [good, entry] } }));
            expect(await cache.read()).toBeUndefined();
        }
        writeFileSync(file, JSON.stringify({ ...raw, listings: null }));
        expect(await cache.read()).toBeUndefined();
    });

    test('a write whose rename fails leaves no temporary file', async () => {
        const dir = stateDir();
        const cache = new ListingCacheFile(dir);
        mkdirSync(path.join(dir, LISTING_CACHE_FILE_NAME), { recursive: true });
        await expect(cache.write(snapshot)).rejects.toThrow();
        expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    test('remove also deletes a temporary file a failed save left', async () => {
        const dir = stateDir();
        const cache = new ListingCacheFile(dir);
        await cache.write(snapshot);
        writeFileSync(path.join(dir, `${LISTING_CACHE_FILE_NAME}.123.tmp`), '{}');
        writeFileSync(path.join(dir, 'session.json'), '{}');
        await cache.remove();
        expect(readdirSync(dir)).toEqual(['session.json']);
    });

    test('a write deletes the temporary files saves that died midway left', async () => {
        const dir = stateDir();
        const cache = new ListingCacheFile(dir);
        await cache.write(snapshot);
        writeFileSync(path.join(dir, `${LISTING_CACHE_FILE_NAME}.123.tmp`), '{}');
        await cache.write(snapshot);
        expect(readdirSync(dir).sort()).toEqual([LISTING_CACHE_FILE_NAME]);
    });

    test('remove on a missing state dir is fine', async () => {
        await new ListingCacheFile(stateDir()).remove();
    });

    test('remove deletes the file, and removing a missing file is fine', async () => {
        const cache = new ListingCacheFile(stateDir());
        await cache.write(snapshot);
        await cache.remove();
        expect(await cache.read()).toBeUndefined();
        await cache.remove();
    });
});
