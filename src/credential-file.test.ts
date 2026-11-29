import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { makeOrReadCredentialFile, readCredentialFile } from './credential-file.ts';

let dir: string;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pdm-credential-file-XXXXXX'));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

function credentialFile(content: string, mode = 0o600): string {
    const path = join(dir, 'credential');
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
}

describe('readCredentialFile', () => {
    test('gives the whole file as the credential', () => {
        expect(readCredentialFile(credentialFile('c2VjcmV0LXRva2Vu'))).toBe('c2VjcmV0LXRva2Vu');
    });

    test('trims the whitespace around the credential, such as the newline an editor adds', () => {
        expect(readCredentialFile(credentialFile('  c2VjcmV0 LXRva2Vu\n\n'))).toBe('c2VjcmV0 LXRva2Vu');
    });

    test('takes a file only the owner can read, mode 0400', () => {
        expect(readCredentialFile(credentialFile('token', 0o400))).toBe('token');
    });

    test('refuses a file that does not exist, naming it', () => {
        const path = join(dir, 'absent');
        expect(() => readCredentialFile(path)).toThrow(`The credential file ${path} cannot be read`);
    });

    test('refuses a folder', () => {
        expect(() => readCredentialFile(dir)).toThrow(`The credential file ${dir} is not a file.`);
    });

    test('refuses a FIFO without waiting for a writer', () => {
        const path = join(dir, 'fifo');
        execFileSync('mkfifo', ['-m', '600', path]);
        expect(() => readCredentialFile(path)).toThrow(`The credential file ${path} is not a file.`);
    });

    for (const [name, content] of [
        ['an empty file', ''],
        ['a file of whitespace only', ' \n\t\n'],
    ] as const) {
        test(`refuses ${name}`, () => {
            const path = credentialFile(content);
            expect(() => readCredentialFile(path)).toThrow(`The credential file ${path} is empty.`);
        });
    }

    for (const mode of [0o644, 0o640, 0o620, 0o604, 0o602, 0o601, 0o610, 0o660, 0o666]) {
        const octal = mode.toString(8).padStart(4, '0');
        test(`refuses mode ${octal}, which lets group or other use the file, and says how to fix it`, () => {
            const path = credentialFile('token', mode);
            expect(() => readCredentialFile(path)).toThrow(
                `The credential file ${path} has mode ${octal}: group or other can use it. Run "chmod 600 ${path}".`,
            );
        });
    }

    test('judges the file a symlink points to, not the link', () => {
        const target = credentialFile('token', 0o644);
        const link = join(dir, 'link');
        symlinkSync(target, link);
        expect(() => readCredentialFile(link)).toThrow('has mode 0644');
        chmodSync(target, 0o600);
        expect(readCredentialFile(link)).toBe('token');
    });
});

describe('makeOrReadCredentialFile', () => {
    test('makes a random credential in a file with mode 0600 in a new folder with mode 0700, and leaves no draft', () => {
        const folder = join(dir, 'state');
        const path = join(folder, 'serve-credential');
        const credential = makeOrReadCredentialFile(path);
        expect(credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(readFileSync(path, 'utf8').trim()).toBe(credential);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(statSync(folder).mode & 0o777).toBe(0o700);
        expect(readdirSync(folder)).toEqual(['serve-credential']);
    });

    test('keeps the credential across runs', () => {
        const path = join(dir, 'serve-credential');
        const first = makeOrReadCredentialFile(path);
        expect(makeOrReadCredentialFile(path)).toBe(first);
    });

    test('reads a file the user wrote, and makes each new file with its own credential', () => {
        expect(makeOrReadCredentialFile(credentialFile('the-users-token\n'))).toBe('the-users-token');
        expect(makeOrReadCredentialFile(join(dir, 'a'))).not.toBe(makeOrReadCredentialFile(join(dir, 'b')));
    });

    test('refuses a file there that group or other can use, as readCredentialFile does', () => {
        const path = credentialFile('token', 0o644);
        expect(() => makeOrReadCredentialFile(path)).toThrow('has mode 0644');
    });

    test('says why when it cannot make the file', () => {
        const folder = join(dir, 'locked');
        makeOrReadCredentialFile(join(folder, 'x'));
        chmodSync(folder, 0o500);
        try {
            expect(() => makeOrReadCredentialFile(join(folder, 'serve-credential'))).toThrow(`The credential file ${join(folder, 'serve-credential')} cannot be made`);
        } finally {
            chmodSync(folder, 0o700);
        }
    });
});
