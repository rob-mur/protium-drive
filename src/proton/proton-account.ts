import path from 'node:path';

import { CryptoProxy } from '@protontech/crypto';
import { computeKeyPassword, generateKeySalt, getRandomSrpVerifier, getSrp } from '@protontech/crypto/srp';
import {
    OpenPGPCryptoWithCryptoProxy,
    type ProtonDriveHTTPClientBlobRequest,
    type ProtonDriveHTTPClientJsonRequest,
    ProtonDriveClient,
} from '@protontech/drive-sdk';

import { createServerTimeAfterResponseHook } from '../../vendor/proton-drive-cli/serverTimeHook';
import { ApiClient, initAccount, type Logger } from '../../vendor/proton-drive-sdk-account';
import { createTelemetry } from '../logger';
import { APP_VERSION } from '../version';
import type { FileCredentials } from '../session/credentials';
import type { DriveSdk } from '../drive/sdk';
import { ListingSaver } from '../drive/listing-saver';
import { AUTH_CLIENT_ID, CLIENT_SDK_VERSION, type Connection } from './connect';
import { cacheUnlockedKeys, initCryptoWorker, stopCryptoWorker } from './crypto-pool';
import { UnlockedKeyCache } from './key-cache';
import { systemKeyring } from './keyring';
import { createRequirementHook } from './requirement-hook';
import { createSdkCaches } from './sdk-caches';

const DEFAULT_BASE_URL = 'drive-api.proton.me';
const CLIENT_UID_FILE = 'client-uid';

/**
 * The real-Proton half of `connect()`: signs the vendored account module in
 * against Proton and builds the real Drive client. The acceptance suite runs
 * against the fake drive only, so spec reach excuses this file.
 */
export async function connectProton(options: { stateDir: string; logger: Logger; credentials: FileCredentials }): Promise<Connection> {
    const { stateDir, logger, credentials } = options;
    initCryptoWorker();
    const apiClient = new ApiClient({
        baseUrl: DEFAULT_BASE_URL,
        appVersion: APP_VERSION,
        credentials,
        logger,
        headers: { 'x-pm-drive-sdk-version': CLIENT_SDK_VERSION },
        afterResponseHooks: [createServerTimeAfterResponseHook(), createRequirementHook(CLIENT_SDK_VERSION, logger)],
    });
    const { auth, srp, addresses, accountApi } = await initAccount({
        authClientId: AUTH_CLIENT_ID,
        apiClient,
        credentials,
        cryptoProxy: CryptoProxy,
        srpApi: { computeKeyPassword, generateKeySalt, getRandomSrpVerifier, getSrp },
        logger,
    });
    // Opened with the first Drive client, after the account keys are unlocked, so signing in
    // never asks the keyring and the cache holds node keys only.
    let keyCache: { cache: UnlockedKeyCache; saver: ListingSaver } | undefined;
    const createDriveClient = async (): Promise<DriveSdk> => {
        if (keyCache === undefined) {
            const cache = await UnlockedKeyCache.open({ stateDir, keyring: systemKeyring, logger });
            const saver = new ListingSaver({
                state: () => cache.state(),
                save: () => cache.save(),
                onError: (error) => logger.warn(`Could not save the unlocked-key cache: ${errorMessage(error)}`),
            });
            cacheUnlockedKeys(cache);
            saver.start();
            keyCache = { cache, saver };
        }
        return new ProtonDriveClient({
            config: { baseUrl: DEFAULT_BASE_URL, clientUid: await getOrCreateClientUid(stateDir) },
            httpClient: new SdkHttpClient(apiClient),
            ...createSdkCaches({ clearKey: (key) => CryptoProxy.clearKey({ key }) }),
            account: addresses,
            srpModule: srp,
            openPGPCryptoModule: new OpenPGPCryptoWithCryptoProxy(CryptoProxy),
            telemetry: createTelemetry(logger),
        });
    };
    const stop = async (): Promise<void> => {
        if (keyCache !== undefined) {
            await keyCache.saver.stop();
            await keyCache.cache.save().catch((error: unknown) => logger.warn(`Could not save the unlocked-key cache: ${errorMessage(error)}`));
            cacheUnlockedKeys(undefined);
            keyCache = undefined;
        }
        await stopCryptoWorker();
    };
    return { auth, credentials, createDriveClient, userRecord: () => accountApi.users(), stop };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Same as the CLI's HTTP client, but with ky retries off: the SDK already retries and backs off on 429. */
class SdkHttpClient {
    constructor(private readonly apiClient: ApiClient) {}

    fetchJson(options: ProtonDriveHTTPClientJsonRequest): Promise<Response> {
        return this.apiClient.authenticatedRequest(options.url, {
            method: options.method,
            ...(options.json !== undefined ? { json: options.json } : {}),
            ...(options.body !== undefined && options.json === undefined ? { body: options.body } : {}),
            headers: options.headers,
            timeout: options.timeoutMs,
            signal: options.signal,
            throwHttpErrors: false,
            retry: 0,
        });
    }

    fetchBlob(options: ProtonDriveHTTPClientBlobRequest): Promise<Response> {
        return this.apiClient.authenticatedRequest(options.url, {
            method: options.method,
            body: options.body,
            headers: options.headers,
            timeout: options.timeoutMs,
            signal: options.signal,
            throwHttpErrors: false,
            retry: 0,
        });
    }
}

/** `protondrivemount-<uuid>`, kept in the state directory so Proton sees one stable client. */
async function getOrCreateClientUid(stateDir: string): Promise<string> {
    const file = Bun.file(path.join(stateDir, CLIENT_UID_FILE));
    if (await file.exists()) {
        const value = (await file.text()).trim();
        if (value) {
            return value;
        }
    }
    const value = `protondrivemount-${crypto.randomUUID()}`;
    await Bun.write(file, `${value}\n`, { mode: 0o600 });
    return value;
}
