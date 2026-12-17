import * as needle from 'needle';
import type { RceDeviceConfig } from './DeviceConfig';
import { isRceDeviceConfigById, isRceDeviceConfigByUrl } from './DeviceConfig';
import { util } from './util';
import { applyHttpsProxy } from './proxy';
import { RceManagementApiError } from './Errors';
import type { RceManagementApiErrorDetails, RceManagementValidationError } from './Errors';

/**
 * Default base URL for the Roku Cloud Emulator (RCE) management API (distinct from a running
 * device's own instance API).
 * @public
 */
export const defaultRceManagementBaseUrl = 'https://api.rce.roku.com/api/v1';

/**
 * Client for the Roku Cloud Emulator management API. All calls send the bearer token and return the
 * parsed JSON response.
 *
 * The api speaks snake_case on the wire; this client converts at the boundary so callers only ever
 * see camelCase: request bodies are converted camelCase -> snake_case on the way out, and response
 * bodies snake_case -> camelCase on the way in. Caller-defined data bags (`properties`) pass
 * through untouched in both directions.
 * @public
 */
export class RceManagementClient {
    constructor(options: RceManagementClientOptions) {
        this.token = options.token;
        this.baseUrl = (options.baseUrl ?? defaultRceManagementBaseUrl).replace(/\/+$/, '');
        this.timeout = options.timeout ?? 30000;
    }

    private readonly token: string;

    private readonly baseUrl: string;

    private readonly timeout: number;

    /**
     * Get the authenticated user and their organisation (device/snapshot limits, current counts).
     * @public
     */
    public getUserInfo(options?: GetUserInfoOptions): Promise<User> {
        return this.send('get', '/user/me', { token: options?.token });
    }

    /**
     * List the firmware versions available for creating and starting devices.
     * @public
     */
    public listFirmwareVersions(options?: ListFirmwareVersionsOptions): Promise<FirmwareVersion[]> {
        return this.send('get', '/firmwareVersions', { query: { items: options?.items, page: options?.page }, token: options?.token });
    }

    /**
     * List the caller's devices.
     * @public
     */
    public listDevices(options?: ListDevicesOptions): Promise<RceDevice[]> {
        return this.send('get', '/devices', { query: { items: options?.items, page: options?.page }, token: options?.token });
    }

    /**
     * Get a single device by id.
     * @public
     */
    public getDevice(options: GetDeviceOptions): Promise<RceDevice> {
        return this.send('get', `/devices/${options.deviceId}`, { token: options.token });
    }

    /**
     * Create a new device.
     * @public
     */
    public createDevice(options: CreateDeviceOptions): Promise<RceDevice> {
        return this.send('post', '/devices', { body: options.device, token: options.token });
    }

    /**
     * Update a device's mutable fields (name, account name, note, properties).
     * @public
     */
    public updateDevice(options: UpdateDeviceOptions): Promise<RceDevice> {
        return this.send('patch', `/devices/${options.deviceId}`, { body: options.update, token: options.token });
    }

    /**
     * Boot a device from a snapshot. Resolves with the device, whose `runningDevice` block carries
     * the instance API URL and video (Janus) connection details.
     * @public
     */
    public startDevice(options: StartDeviceOptions): Promise<RceDevice> {
        return this.send('post', `/devices/${options.deviceId}/start`, { body: options.start, token: options.token });
    }

    /**
     * Shut down a running device.
     * @public
     */
    public stopDevice(options: StopDeviceOptions): Promise<RceDevice> {
        return this.send('post', `/devices/${options.deviceId}/stop`, { token: options.token });
    }

    /**
     * Get a device's run history.
     * @public
     */
    public getDeviceRuns(options: GetDeviceRunsOptions): Promise<DeviceRun[]> {
        return this.send('get', `/devices/${options.deviceId}/runs`, { token: options.token });
    }

    /**
     * List a device's snapshots.
     * @public
     */
    public listSnapshots(options: ListSnapshotsOptions): Promise<Snapshot[]> {
        return this.send('get', `/devices/${options.deviceId}/snapshots`, { query: { items: options.items, page: options.page }, token: options.token });
    }

    /**
     * Create a snapshot of a device.
     * @public
     */
    public createSnapshot(options: CreateSnapshotOptions): Promise<Snapshot> {
        return this.send('post', `/devices/${options.deviceId}/snapshots`, { body: options.snapshot, token: options.token });
    }

    /**
     * Get a single snapshot by id.
     * @public
     */
    public getSnapshot(options: GetSnapshotOptions): Promise<Snapshot> {
        return this.send('get', `/devices/${options.deviceId}/snapshots/${options.snapshotId}`, { token: options.token });
    }

    /**
     * Update a snapshot's mutable fields (name, description).
     * @public
     */
    public updateSnapshot(options: UpdateSnapshotOptions): Promise<Snapshot> {
        return this.send('patch', `/devices/${options.deviceId}/snapshots/${options.snapshotId}`, { body: options.update, token: options.token });
    }

    /**
     * Delete a snapshot.
     * @public
     */
    public deleteSnapshot(options: DeleteSnapshotOptions): Promise<void> {
        return this.send('delete', `/devices/${options.deviceId}/snapshots/${options.snapshotId}`, { token: options.token });
    }

    /**
     * Find a device by its serial number (ESN), or undefined when the caller has no such device.
     * @public
     */
    public async findDeviceByEsn(options: FindDeviceByEsnOptions): Promise<RceDevice | undefined> {
        //the devices endpoint is paginated and defaults to 100 items per page, which would silently
        //hide a device past the first page; `items: 0` is the api's documented "no limit" value, and
        //the response is a plain array (no total-count envelope), so this is also the only way to
        //know the whole inventory was searched
        const devices = await this.listDevices({ items: 0, token: options.token });
        return devices.find((device) => device.serialNumber === options.esn);
    }

    /**
     * Resolve an RCE device config to its live instance API URL (trailing slashes stripped). An
     * instanceUrl-addressed config is returned directly; an id- or esn-addressed config is resolved
     * through the management api and must be running.
     * @public
     */
    public async getInstanceUrl(options: GetInstanceUrlOptions): Promise<string> {
        const config = options.device;
        let instanceUrl: string;
        if (isRceDeviceConfigByUrl(config)) {
            instanceUrl = config.instanceUrl;
        } else if (isRceDeviceConfigById(config)) {
            instanceUrl = await this.getRunningInstanceApiUrl({ deviceId: this.parseDeviceId(config.id), token: options.token });
        } else {
            const device = await this.findDeviceByEsn({ esn: config.esn, token: options.token });
            if (!device) {
                throw new Error(`No RCE device found with esn '${config.esn}'`);
            }
            instanceUrl = await this.getRunningInstanceApiUrl({ deviceId: device.id, token: options.token });
        }
        return instanceUrl.replace(/\/+$/, '');
    }

    /**
     * Normalize a device config's id to the numeric device id the management api uses. Device
     * configs also arrive from untyped sources, so a numeric string is coerced and anything else
     * throws a clear error instead of turning into a request to `/devices/NaN`.
     */
    private parseDeviceId(id: number | string): number {
        if (typeof id === 'number' && Number.isInteger(id)) {
            return id;
        }
        if (typeof id === 'string' && /^\d+$/.test(id)) {
            return Number(id);
        }
        throw new Error(`Invalid RCE device id '${id}': expected a numeric id`);
    }

    /**
     * Resolve the live instance API URL for a running device, throwing when the device is not running.
     * This is the base URL a caller uses to talk ECP and logs directly to the instance.
     * @public
     */
    public async getRunningInstanceApiUrl(options: GetRunningInstanceApiUrlOptions): Promise<string> {
        const device = await this.getDevice({ deviceId: options.deviceId, token: options.token });
        const url = device.runningDevice?.instanceApiUrl;
        if (!url) {
            throw new Error(`Device ${options.deviceId} is not running (status '${device.status}'); start it before connecting to its instance`);
        }
        return url;
    }

    /**
     * Enter the developer-settings key combo on a running RCE device through its instance api, bringing
     * up the on-screen developer setup wizard for the user to complete (this only triggers the screen,
     * it does not finish setup). The instance api proxies the device, so the token rides the
     * `X-Authorization` header, leaving `Authorization` free for the proxied device.
     * @public
     */
    public sendDeveloperSettingsCombo(options: SendDeveloperSettingsComboOptions): Promise<void> {
        const path = '/api/v0/xi/developer-settings-combo';
        const url = `${options.instanceUrl.replace(/\/+$/, '')}${path}`;
        const needleOptions: needle.NeedleOptions = {
            'open_timeout': this.timeout,
            'response_timeout': this.timeout,
            connection: 'close',
            agent: false,
            headers: { 'X-Authorization': `Bearer ${options.token ?? this.token}` }
        };
        applyHttpsProxy(url, needleOptions);
        return new Promise<void>((resolve, reject) => {
            needle.request('post', url, null, needleOptions, (error, response) => {
                if (error) {
                    reject(error);
                    return;
                }
                const statusCode = response.statusCode ?? 0;
                if (statusCode < 200 || statusCode >= 300) {
                    reject(new RceManagementApiError(
                        `RCE instance POST ${path} failed (status ${statusCode})`,
                        buildApiErrorDetails('POST', path, statusCode, response.body)
                    ));
                    return;
                }
                resolve();
            });
        });
    }

    /**
     * Sends an authenticated request and returns the parsed JSON body; non-2xx responses reject.
     * The single HTTP choke point, so auth and error handling stay consistent and tests can stub
     * one method rather than the network. A per-call token wins over the constructor token.
     */
    protected send<TResponse>(method: HttpMethod, path: string, options?: SendOptions): Promise<TResponse> {
        const url = this.baseUrl + path + this.buildQueryString(options?.query);
        const needleOptions: needle.NeedleOptions = {
            json: true,
            //needle's `timeout` alias only bounds connection establishment; a server that accepts the
            //connection but never responds would hang the request forever. Bound both the connection and
            //first-response-byte timers, the same way request.ts does (and like there, deliberately do
            //NOT set `read_timeout` - see request.ts for the hazards of needle's read timer)
            'open_timeout': this.timeout,
            'response_timeout': this.timeout,
            //disable keep-alive/pooling so a lingering socket doesn't hold the Node event loop
            //open after the response (see request.ts); fine for this low-volume api
            connection: 'close',
            agent: false,
            headers: {
                Authorization: `Bearer ${options?.token ?? this.token}`,
                Accept: 'application/json'
            }
        };
        //tunnel through an env proxy via CONNECT rather than needle's absolute-form proxying (see proxy.ts)
        applyHttpsProxy(url, needleOptions);
        const wireBody = options?.body === undefined
            ? null
            : convertKeys(options.body, toSnakeCaseKey);
        return new Promise<TResponse>((resolve, reject) => {
            needle.request(method, url, wireBody, needleOptions, (error, response) => {
                if (error) {
                    reject(error);
                    return;
                }
                const statusCode = response.statusCode ?? 0;
                if (statusCode < 200 || statusCode >= 300) {
                    const details = buildApiErrorDetails(method.toUpperCase(), path, statusCode, response.body);
                    const serverText = details.apiMessage ?? details.apiCode ?? details.validationErrors?.map((validationError) => validationError.msg).join('; ');
                    reject(new RceManagementApiError(
                        `RCE management ${details.method} ${path} failed (status ${statusCode})${serverText ? `: ${serverText}` : ''}`,
                        details
                    ));
                    return;
                }
                resolve(convertKeys(response.body, toCamelCaseKey) as TResponse);
            });
        });
    }

    private buildQueryString(query?: Record<string, string | number | undefined>): string {
        if (!query) {
            return '';
        }
        const parts = Object.entries(query)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
        return parts.length > 0 ? `?${parts.join('&')}` : '';
    }
}

/**
 * Extract the api's error information from a non-2xx response body. The body may be an `ApiError`
 * (`detail` is a string or `{ code, message }`), an `HTTPValidationError` (`detail` is a list of
 * `{ loc, msg, type }`), or missing, empty or not JSON, in which case only the request and status are recorded.
 * Validation error items are reduced to `loc` (string and number elements only), `msg` and `type`
 * (`input` and `ctx` are dropped); items that are not objects or have no string `msg` are skipped.
 */
function buildApiErrorDetails(method: string, path: string, statusCode: number, body: unknown): RceManagementApiErrorDetails {
    const details: RceManagementApiErrorDetails = { method: method, path: path, statusCode: statusCode };
    const detail = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).detail : undefined;
    if (typeof detail === 'string' && detail) {
        details.apiMessage = detail;
    } else if (Array.isArray(detail)) {
        const validationErrors: RceManagementValidationError[] = [];
        for (const item of detail) {
            if (typeof item === 'object' && item !== null && typeof item.msg === 'string') {
                validationErrors.push({
                    loc: Array.isArray(item.loc) ? item.loc.filter((part: unknown) => typeof part === 'string' || typeof part === 'number') : [],
                    msg: item.msg,
                    type: typeof item.type === 'string' ? item.type : ''
                });
            }
        }
        if (validationErrors.length > 0) {
            details.validationErrors = validationErrors;
        }
    } else if (typeof detail === 'object' && detail !== null) {
        const { code, message } = detail as Record<string, unknown>;
        if (typeof code === 'string' && code) {
            details.apiCode = code;
        }
        if (typeof message === 'string' && message) {
            details.apiMessage = message;
        }
    }
    return details;
}

/**
 * Object keys whose VALUES are caller-defined data bags rather than api schema: their contents must
 * pass through the wire-casing conversion untouched (in both directions).
 */
const passthroughKeys = new Set(['properties', 'currentDevices', 'current_devices']);

function toSnakeCaseKey(key: string): string {
    return key.replace(/([A-Z])/g, (match) => `_${match.toLowerCase()}`);
}

function toCamelCaseKey(key: string): string {
    return util.camelCase(key);
}

/**
 * Recursively rename the keys of plain objects (and objects inside arrays) using `convert`,
 * leaving `passthroughKeys` values and all non-object values untouched.
 */
function convertKeys(value: unknown, convert: (key: string) => string): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => convertKeys(item, convert));
    }
    if (value && typeof value === 'object' && value.constructor === Object) {
        const result: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value)) {
            result[convert(key)] = passthroughKeys.has(key) ? child : convertKeys(child, convert);
        }
        return result;
    }
    return value;
}

/**
 * @public
 */
export interface RceManagementClientOptions {
    /**
     * RCE bearer token (the same token used for a device's instance API).
     */
    token: string;
    /**
     * Override the management API base URL. Defaults to the public api.rce.roku.com surface.
     */
    baseUrl?: string;
    /**
     * Per-request timeout in milliseconds. Defaults to 30000.
     */
    timeout?: number;
}

/**
 * @public
 */
export type HttpMethod = 'get' | 'post' | 'patch' | 'delete';

/**
 * @public
 */
export type DeviceId = number;

/**
 * Options accepted by every RceManagementClient call.
 * @public
 */
export interface RceManagementRequestOptions {
    /**
     * RCE bearer token to use for this call, overriding the client's constructor token.
     */
    token?: string;
}

/**
 * Paging options accepted by the paginated list endpoints (devices, firmware versions, snapshots).
 * @public
 */
export interface RceManagementPagingOptions {
    /**
     * The number of items per page. The api defaults to 100 when omitted; `0` means no limit
     * (return everything in one response).
     */
    items?: number;
    /**
     * The zero-based page number. Defaults to `0` (the first page).
     */
    page?: number;
}

/**
 * @public
 */
export type GetUserInfoOptions = RceManagementRequestOptions;

/**
 * @public
 */
export type ListFirmwareVersionsOptions = RceManagementRequestOptions & RceManagementPagingOptions;

/**
 * @public
 */
export type ListDevicesOptions = RceManagementRequestOptions & RceManagementPagingOptions;

/**
 * @public
 */
export interface GetDeviceOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
}

/**
 * @public
 */
export interface CreateDeviceOptions extends RceManagementRequestOptions {
    device: DeviceCreate;
}

/**
 * @public
 */
export interface UpdateDeviceOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
    update: DeviceUpdate;
}

/**
 * @public
 */
export interface StartDeviceOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
    start: DeviceStart;
}

/**
 * @public
 */
export interface StopDeviceOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
}

/**
 * @public
 */
export interface GetDeviceRunsOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
}

/**
 * @public
 */
export interface ListSnapshotsOptions extends RceManagementRequestOptions, RceManagementPagingOptions {
    deviceId: DeviceId;
}

/**
 * @public
 */
export interface CreateSnapshotOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
    snapshot: SnapshotCreate;
}

/**
 * @public
 */
export interface GetSnapshotOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
    snapshotId: number;
}

/**
 * @public
 */
export interface UpdateSnapshotOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
    snapshotId: number;
    update: SnapshotUpdate;
}

/**
 * @public
 */
export interface DeleteSnapshotOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
    snapshotId: number;
}

/**
 * @public
 */
export interface FindDeviceByEsnOptions extends RceManagementRequestOptions {
    esn: string;
}

/**
 * @public
 */
export interface GetInstanceUrlOptions extends RceManagementRequestOptions {
    device: RceDeviceConfig;
}

/**
 * @public
 */
export interface GetRunningInstanceApiUrlOptions extends RceManagementRequestOptions {
    deviceId: DeviceId;
}

/**
 * @public
 */
export interface SendDeveloperSettingsComboOptions extends RceManagementRequestOptions {
    /** The running device's instance api url (see `getInstanceUrl`). */
    instanceUrl: string;
}

/**
 * @public
 */
export interface SendOptions {
    query?: Record<string, string | number | undefined>;
    body?: unknown;
    /**
     * RCE bearer token to use for this request, overriding the client's constructor token.
     */
    token?: string;
}

/**
 * @public
 */
export type DeviceType = 'tv' | 'stb' | 'streambar';

/**
 * @public
 */
export type CreatableDeviceType = 'tv' | 'stb';

/**
 * @public
 */
export type DeviceStatus = 'shutdown' | 'pending' | 'running';

/**
 * @public
 */
export type DeviceInstanceStatus = 'created' | 'pending' | 'running' | 'completed' | 'failed' | 'crashed' | 'unknown';

/**
 * @public
 */
export interface IceServer {
    urls: string[];
    username?: string | null;
    credential?: string | null;
}

/**
 * @public
 */
export interface RceDeviceInstance {
    id: number;
    creatorId: string;
    createdAt: string;
    startedAt?: string | null;
    snapshotId: number;
    snapshotName?: string;
    janusId?: number | null;
    janusPin?: string | null;
    janusToken?: string | null;
    janusWebsocketUrl?: string | null;
    janusIceServers?: IceServer[] | null;
    instanceApiUrl?: string | null;
    instanceUuid: string;
    firmwareVersionId: string;
    maxRuntime: number;
}

/**
 * @public
 */
export interface RceDevice {
    id: number;
    deviceType: DeviceType;
    name: string;
    accountName?: string | null;
    lastSnapshotName?: string | null;
    snapshots?: number[];
    status?: DeviceStatus;
    createdAt: string;
    note?: string | null;
    serialNumber?: string | null;
    properties?: Record<string, any> | null;
    lastSnapshotId?: number | null;
    firmwareVersionId?: string | null;
    runningDevice?: RceDeviceInstance | null;
}

/**
 * @public
 */
export interface DeviceCreate {
    name: string;
    deviceType: CreatableDeviceType;
    accountName?: string | null;
    note?: string | null;
    properties?: Record<string, any> | null;
}

/**
 * @public
 */
export interface DeviceStart {
    snapshotId: number;
    firmwareVersionId: string;
    maxRuntime: number;
}

/**
 * @public
 */
export interface DeviceUpdate {
    name?: string;
    accountName?: string | null;
    note?: string | null;
    properties?: Record<string, any> | null;
}

/**
 * @public
 */
export interface DeviceRun {
    id: number;
    /**
     * ID of the device instance.
     */
    instanceId?: number;
    /**
     * The ID of the user who started the device.
     */
    creatorId?: string;
    /**
     * The username of the user who started the device.
     */
    creatorUsername?: string;
    snapshotId?: number;
    snapshotName?: string;
    status?: DeviceInstanceStatus;
    createdAt?: string;
    startedAt?: string | null;
    endedAt?: string | null;
    /**
     * Runtime of the device instance, in seconds.
     */
    runtime?: number;
    firmwareVersionId?: string | null;
    /**
     * The maximum runtime allowed for the device instance, in seconds.
     */
    maxRuntime?: number;
    [key: string]: unknown;
}

/**
 * @public
 */
export interface Snapshot {
    id: number;
    createdAt: string;
    parentId?: number | null;
    name?: string;
    firmwareVersionDisplayName?: string | null;
    startedAt?: string | null;
    children?: number[];
    ready?: boolean;
    live: boolean;
    base: boolean;
    note?: string | null;
    properties?: Record<string, any> | null;
    firmwareVersionId?: string | null;
}

/**
 * @public
 */
export interface SnapshotCreate {
    name: string;
    parentId?: number | null;
    note?: string | null;
    properties?: Record<string, any> | null;
}

/**
 * @public
 */
export interface SnapshotUpdate {
    name?: string;
    note?: string | null;
    properties?: Record<string, any> | null;
}

/**
 * @public
 */
export interface FirmwareVersion {
    firmwareVersionId: string;
    deviceType: DeviceType;
    displayName?: string | null;
}

/**
 * @public
 */
export interface UserOrganisation {
    id: number;
    idpId: string;
    name: string;
    maxDevices: number;
    maxSnapshots: number;
    maxProjectRuntime: number;
    currentDevices: Record<string, number>;
}

/**
 * @public
 */
export interface User {
    id: string;
    username: string;
    fullName?: string | null;
    email?: string | null;
    organisation: UserOrganisation;
}
