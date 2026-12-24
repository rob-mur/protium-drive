import { VERSION as SDK_VERSION } from '@protontech/drive-sdk';

import type { Auth, Logger } from '../../vendor/proton-drive-sdk-account';
import { startReceiveArm, type ReceiveArm } from '../../fake-drive/receive-arm.ts';
import type { Clock } from '../../fake-drive/clock.ts';
import { APP_VERSION } from '../version';
import { FileCredentials } from '../session/credentials';
import { SessionFileStore } from '../session/store';
import type { UserRecord } from '../drive/account-space';
import type { DriveSdk } from '../drive/sdk';
import { connectProton } from './proton-account';
import { createRequirementHook } from './requirement-hook';

/** Third-party clients sign in as `external-drive`; `cli-drive` is reserved for Proton's own CLI. */
export const AUTH_CLIENT_ID = 'external-drive';
/** The SDK version this build tells Proton it runs, and compares Proton's requirements against. */
export const CLIENT_SDK_VERSION = `js@${SDK_VERSION}`;

/**
 * The parts of a Proton connection that the commands need: the account module's
 * `Auth`, the session credentials it saves through, and the Drive client. The
 * Drive client is created lazily, so a command that never touches the Drive
 * (signing in) makes no Drive setup. `stop()` ends whatever the connection
 * started (the fake drive's control channel, if any).
 */
export type Connection = {
    auth: Pick<Auth, 'isLoggedIn' | 'loadSession' | 'logout' | 'authViaWeb'>;
    credentials: FileCredentials;
    createDriveClient(): Promise<DriveSdk>;
    /** Reads the account's user record (`/core/v4/users`), which holds its storage. */
    userRecord: UserRecord;
    /**
     * The clock the product takes, under `--fake-drive`: the 429 back-off reads
     * it so the scenarios can move time. `undefined` runs on the real clock.
     */
    clock?: Clock;
    stop(): Promise<void>;
};

/**
 * Signs the account module in: either the vendored one, against Proton, or the
 * fake drive's stand-in when `--fake-drive DIR` says the account lives there.
 * Loading a session makes no network call; the first API call refreshes.
 */
export async function connect(options: {
    stateDir: string;
    logger: Logger;
    /** The fake drive's directory; the account, the clock and the Drive then come from the Receive arm. */
    fakeDriveDir?: string;
    /** The fake drive's control channel, once the Receive arm has started it. */
    onControlUrl?: (url: URL) => void;
}): Promise<Connection> {
    const { stateDir, logger, fakeDriveDir } = options;
    const store = new SessionFileStore(stateDir);
    const credentials = new FileCredentials(store, APP_VERSION);

    const connectFake = async (fakeDriveDir: string): Promise<Connection> => {
        const arm: ReceiveArm = await startReceiveArm(fakeDriveDir);
        try {
            options.onControlUrl?.(arm.controlUrl);
            const requirementHook = createRequirementHook(CLIENT_SDK_VERSION, logger);
            arm.onResponse((_request, _options, response) => requirementHook({ response }));
            const { auth, accountApi }: { auth: Connection['auth']; accountApi?: { users: UserRecord } } = await arm.account.initAccount({
                authClientId: AUTH_CLIENT_ID,
                credentials,
                logger,
            });
            return {
                auth,
                credentials,
                createDriveClient: () => Promise.resolve(arm.client),
                userRecord: () => (accountApi ? accountApi.users() : Promise.reject(new Error('the fake Drive answers no user record'))),
                clock: arm.clock,
                stop: () => arm.stop(),
            };
        } catch (error: unknown) {
            await arm.stop();
            throw error;
        }
    };
    return fakeDriveDir === undefined ? connectProton({ stateDir, logger, credentials }) : connectFake(fakeDriveDir);
}
