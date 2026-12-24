import type { Logger } from '../../vendor/proton-drive-sdk-account';
import type { Backoff } from './backoff.ts';
import { DriveError } from './errors.ts';

/** How long the serve answers the storage it read last before it reads the user record again. */
export const ACCOUNT_SPACE_MAX_AGE_MS = 10 * 60 * 1000;

/** How long an ask waits for a read before it answers the last storage; the read goes on. */
export const ACCOUNT_SPACE_WAIT_MS = 2000;

export const COULD_NOT_READ_SPACE = (reason: string) => `Could not read the Proton storage: ${reason}`;

/** The account's storage, in bytes, as the WebDAV quota properties give it. */
export type Space = { used: number; available: number };

/** The part of the account module's user record (`AccountApi.users`, `/core/v4/users`) with the storage. */
export type UserRecord = () => Promise<{ User?: { UsedSpace: number; MaxSpace: number } }>;

/**
 * The storage the Proton account uses and has left, read from its user record when a client asks,
 * and at most once every ACCOUNT_SPACE_MAX_AGE_MS. Between reads it answers the last one. A read
 * waits out a 429 pause of the Drive calls, and the first ask after the pause reads. A read
 * that fails logs one warning and leaves the last storage in place, or none before the first read
 * succeeds. An ask waits at most `waitMs` for a read, so a slow Proton never holds the PROPFIND.
 */
export class AccountSpace {
    private last?: Space;
    private nextReadAt = 0;
    private reading?: Promise<Space | undefined>;

    constructor(
        private readonly options: {
            userRecord: UserRecord;
            backoff: Backoff;
            logger: Logger;
            now?: () => number;
            /** ACCOUNT_SPACE_WAIT_MS when omitted. */
            waitMs?: number;
        },
    ) {}

    /** The storage, read now if the last read is ACCOUNT_SPACE_MAX_AGE_MS old; undefined when none was read. */
    current(): Promise<Space | undefined> {
        if (!this.reading) {
            const now = (this.options.now ?? Date.now)();
            if (now < this.nextReadAt) return Promise.resolve(this.last);
            this.nextReadAt = now + ACCOUNT_SPACE_MAX_AGE_MS;
            this.reading = this.read().finally(() => {
                this.reading = undefined;
            });
        }
        return this.within(this.reading);
    }

    /** The read's storage, or the last storage if the read takes longer than `waitMs`. */
    private within(reading: Promise<Space | undefined>): Promise<Space | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waited = new Promise<Space | undefined>((resolve) => {
            timer = setTimeout(() => resolve(this.last), this.options.waitMs ?? ACCOUNT_SPACE_WAIT_MS);
        });
        return Promise.race([reading, waited]).finally(() => clearTimeout(timer));
    }

    private async read(): Promise<Space | undefined> {
        const { backoff, userRecord, logger } = this.options;
        try {
            // Proton's schema marks User optional, but /core/v4/users answers it for every signed-in
            // user; were it absent, the read would fail with a TypeError and warn as any failed read.
            const { UsedSpace: used, MaxSpace: max } = (await backoff.run(userRecord)).User!;
            this.last = { used, available: Math.max(0, max - used) };
        } catch (error: unknown) {
            const paused = error instanceof DriveError && error.status === 503;
            // A rate-limit pause stops a read until it ends, so the first ask after it reads again.
            if (paused) this.nextReadAt = 0;
            if (!paused) {
                logger.warn(COULD_NOT_READ_SPACE(error instanceof Error ? error.message : String(error)));
            }
        }
        return this.last;
    }
}
