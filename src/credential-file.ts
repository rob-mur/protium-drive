import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The credential file a serve without --credential-file makes in its state folder. */
export const SERVE_CREDENTIAL_FILE = 'serve-credential';

/**
 * Reads the credential a standalone serve demands (`serve --credential-file PATH`): the whole
 * file with the whitespace around it trimmed. It throws, with a message for the user, when the
 * file cannot be read, is not a file, is empty, or lets group or other use it (any bit of
 * 0o077), as ssh refuses a private key. A symlink is judged by the file it points to.
 *
 * It checks the mode of the file it opened and reads that same file, so the file cannot change
 * between the check and the read.
 */
export function readCredentialFile(path: string): string {
    let fd: number;
    try {
        // Non-blocking, so a FIFO at the path cannot hang the serve; isFile then refuses it.
        fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error: unknown) {
        throw new Error(`The credential file ${path} cannot be read: ${reason(error)}`);
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw new Error(`The credential file ${path} is not a file.`);
        }
        const mode = stat.mode & 0o7777;
        if (mode & 0o077) {
            const octal = mode.toString(8).padStart(4, '0');
            throw new Error(`The credential file ${path} has mode ${octal}: group or other can use it. Run "chmod 600 ${path}".`);
        }
        const credential = readFileSync(fd, 'utf8').trim();
        if (credential === '') {
            throw new Error(`The credential file ${path} is empty.`);
        }
        return credential;
    } finally {
        closeSync(fd);
    }
}

/**
 * The credential in `path`, made first when no file is there: 32 random bytes, base64url, in a
 * file with mode 0600 (and its folder with mode 0700 when it is new). The file is written in full
 * under another name and linked into place, so a second serve never reads it half written. A file
 * already there is kept and read as `readCredentialFile` reads it.
 */
export function makeOrReadCredentialFile(path: string): string {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const draft = `${path}.${process.pid}.new`;
    rmSync(draft, { force: true });
    try {
        writeFileSync(draft, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
        linkSync(draft, path);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw new Error(`The credential file ${path} cannot be made: ${reason(error)}`);
        }
    } finally {
        rmSync(draft, { force: true });
    }
    return readCredentialFile(path);
}

function reason(error: unknown): string {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'it does not exist.';
    if (code === 'EACCES') return 'permission denied.';
    return error instanceof Error ? error.message : String(error);
}
