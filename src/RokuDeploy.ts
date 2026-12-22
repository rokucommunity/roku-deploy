import * as path from 'path';
import * as os from 'os';
import * as fsExtra from 'fs-extra';
import type { WriteStream, ReadStream } from 'fs-extra';
import { request } from './request';
import type { HttpResponse, RequestOptions } from './request';
import * as JSZip from 'jszip';
import {
    CompileError,
    ConnectionResetError,
    ConvertError,
    DeviceError,
    DeviceUnreachableError,
    EcpNetworkAccessModeDisabledError,
    extractHttpDetails,
    FailedDeviceResponseError,
    InvalidDeviceResponseCodeError,
    InvalidOptionError,
    UnauthorizedDeviceResponseError,
    UnknownDeviceResponseError,
    UnparsableDeviceResponseError,
    UnsupportedFirmwareVersionError,
    UpdateCheckRequiredError,
    MissingRequiredOptionError,
    NoFilesStagedError
} from './Errors';
import type { HttpDetails, RokuDeployError } from './Errors';
import * as xml2js from 'xml2js';
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { util } from './util';
import type { FileEntry, RokuDeployConstructorOptions, RokuDeployOptions } from './RokuDeployOptions';
import { isLocalDeviceConfig, isRceDeviceConfig, isRceDeviceConfigById, isRceDeviceConfigByUrl, validateDeviceConfig } from './DeviceConfig';
import type { DeviceConfig, DeviceOption, RceDeviceConfig } from './DeviceConfig';
import { RceManagementClient } from './RceManagementClient';
import { logger } from '@rokucommunity/logger';
import { createRokuDeploySocket } from './RokuDeploySocket';
import type { RokuDeploySocket } from './RokuDeploySocket';
import type { DeviceInfo, DeviceInfoRaw } from './DeviceInfo';
import * as semver from 'semver';
import { formatTimestampForPackage, formatTimestampForScreenshot } from './dateUtils';
import * as WebSocket from 'ws';

/**
 * @public
 */
export class RokuDeploy {

    /**
     * Create a new RokuDeploy instance with optional default options
     */
    constructor(options?: RokuDeployConstructorOptions) {
        this.options = options ?? {};

        //each instance gets its own logger so changing one instance's logLevel never affects another
        this.logger = this.options.logger ?? logger.createLogger();
    }

    /**
     * The minimum zip size (in bytes) the Roku firmware will sideload. A zip smaller than this is rejected
     * with "Install Failure: Unzip failed. Invalid or corrupt zip archive." (observed on firmware 15.x for
     * both channels and component libraries).
     */
    private static readonly MINIMUM_INSTALLABLE_ZIP_SIZE = 512;

    /**
     * The logger instance for this RokuDeploy instance
     * @public
     */
    public readonly logger: typeof logger;

    /**
     * Default values for common options used across multiple functions
     */
    private static readonly defaults = {
        packagePort: 80,
        ecpPort: 8060,
        outDir: './out',
        outFile: 'roku-deploy.zip'
    };

    /**
     * Per-action request timeouts, in milliseconds. A caller's `timeout` option overrides these.
     * Raising a value is not a breaking change; lowering one is.
     */
    private static readonly timeouts = {
        /**
         * Quick requests over ECP or the installer: device info, key presses, reboot, update check,
         * channel delete, password check.
         */
        quick: 10_000,
        /**
         * Long-running on-device operations that upload or build: sideload, package, convert to
         * squashfs, rekey.
         */
        extended: 300_000,
        /**
         * How long `rebootDevice` waits for the device to reboot and come back, when `wait` is on. A reboot
         * can take a couple of minutes.
         */
        rebootWait: 120_000
    };

    /**
     * How often `rebootDevice` polls the device while waiting, which is also how long one poll waits for an answer.
     */
    private static readonly rebootPollIntervalMs = 3000;

    /**
     * How long `rebootDevice` waits once the device answers again, because some devices are not fully ready yet.
     */
    private static readonly rebootSettleMs = 5000;

    /**
     * Network error codes that mean the request never reached a live endpoint (host gone,
     * connection refused/reset, timed out).
     */
    private static readonly rceInstanceUnreachableNetworkErrorCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ETIMEDOUT', 'ESOCKETTIMEDOUT']);

    /**
     * Instance-level default options merged into every method call
     */
    private readonly options: RokuDeployConstructorOptions;

    /**
     * Resolved RCE instance urls, cached per device config for the lifetime of this instance so a
     * multi-request flow avoids re-resolving through the management api on every request. Failed
     * resolutions are evicted so the next call retries.
     */
    private readonly rceInstanceUrlsByCacheKey = new Map<string, Promise<string>>();

    private _packageVersion: string;

    /**
     * Copies all of the referenced files to the staging folder
     * @param options
     * @public
     */
    public async stage(options: StageOptions): Promise<StageResult> {
        options = { ...this.options, ...options };
        this.logger.info('Beginning to copy files to staging folder');
        const cwd = options.cwd ?? process.cwd();

        const rootDir = path.resolve(cwd, options.rootDir ?? './');
        const files = options.files ?? [...DefaultFiles];

        const out = options.out
            ? path.resolve(cwd, options.out)
            : path.resolve(cwd, RokuDeploy.defaults.outDir, '.roku-deploy-staging');

        await fsExtra.remove(out);
        await fsExtra.ensureDir(out);

        if (!await fsExtra.pathExists(rootDir)) {
            throw new Error(`rootDir does not exist at "${rootDir}"`);
        }

        let fileObjects = await this.resolveFilesArray({ files: files, rootDir: rootDir });
        if (fileObjects.length === 0) {
            throw this.buildNoFilesStagedError(rootDir, files);
        }
        await Promise.all(fileObjects.map(async (fileObject) => {
            let destFilePath = util.standardizePath(`${out}/${fileObject.dest}`);

            await fsExtra.ensureDir(path.dirname(destFilePath));

            //sometimes the copyfile action fails due to race conditions (normally to poorly constructed src;dest; objects with duplicate files in them
            await util.tryRepeatAsync(async () => {
                //copy the src item using the filesystem
                await fsExtra.copy(fileObject.src, destFilePath, {
                    //copy the actual files that symlinks point to, not the symlinks themselves
                    dereference: true
                });
            }, 10);
        }));
        if (options.incrementBuildNumber) {
            await this.incrementManifestBuildNumber(util.standardizePath(`${out}/manifest`));
        }
        this.logger.info('Relevant files copied to:', out);
        return { stagingDir: out };
    }

    /**
     * Explain an empty staging run: the files array is listed so a bad pattern or wrong rootDir is visible.
     */
    private buildNoFilesStagedError(rootDir: string, files: FileEntry[]): NoFilesStagedError {
        const shownFiles = files.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(', ');
        return new NoFilesStagedError(
            `stage: no files matched in "${rootDir}" with files [${shownFiles}]. Check rootDir and the files array.`,
            { rootDir: rootDir, files: files }
        );
    }

    /**
     * Given an already-populated staging folder, create a zip archive of it and copy it to the output folder
     * @param options
     * @public
     */
    public async zip(options: ZipOptions): Promise<ZipResult> {
        options = { ...this.options, ...options };
        logger.info('Beginning to zip');
        const cwd = options.cwd ?? process.cwd();

        this.checkRequiredOptions(options, ['dir'], RokuDeploy.prototype.zip.name);

        const dir = path.resolve(cwd, options.dir);

        // Resolve output zip path - use 'out' if provided, otherwise default
        let out = options.out
            ? path.resolve(cwd, options.out)
            : path.resolve(cwd, RokuDeploy.defaults.outDir, RokuDeploy.defaults.outFile);

        // Ensure .zip extension
        if (!out.toLowerCase().endsWith('.zip')) {
            out += '.zip';
        }

        // Get files to include - use provided files array or default to everything
        const files = options.files ?? ['**/*'];

        // Check that manifest will be included
        const filePaths = await this.resolveFilesArray({ files: files, rootDir: dir });
        const hasManifest = filePaths.some(f => f.dest.toLowerCase() === 'manifest');
        if (!hasManifest) {
            throw new Error(`Cannot zip package: missing manifest file in "${dir}"`);
        }

        //create a zip of the folder
        await this.makeZip(dir, out, files, options.incrementBuildNumber);
        this.logger.info('Zip created at:', out);
        return { zipPath: out };
    }

    /**
     * Sideload a zip to a remote Roku. Either `zip` (path to a pre-built zip) or `dir` (directory
     * to zip on-the-fly) must be provided.
     * @param options
     * @public
     */
    public async sideload(options: SideloadOptions): Promise<SideloadResult> {
        options = { ...this.options, ...options } as SideloadOptions;
        this.logger.info('Beginning to sideload package');
        //a zip is the preferred input; a dir stands in for it (the folder is zipped first)
        this.checkRequiredOptions(options, ['device', 'password', ...(options.dir ? [] : ['zip' as const])], RokuDeploy.prototype.sideload.name);
        this.validatePort(options.packagePort, 'packagePort');
        this.validateTimeout(options.timeout);
        this.validateEnum(options.appType, 'appType', ['channel', 'dcl'] as const);

        const deviceConfig = this.resolveDevice(options.device);

        const cwd = options.cwd ?? process.cwd();
        // Set defaults
        const deleteDevChannel = options.deleteDevChannel ?? true;
        const failOnCompileError = options.failOnCompileError ?? true;

        let zipFilePath: string;
        let deleteZipAfterSideload = false;

        // Close the channel before sideloading unless explicitly disabled
        if (options.close !== false) {
            await this.closeChannel(options as CloseChannelOptions);
        }

        // Determine the zip file path based on whether zip or dir was provided
        if (options.zip) {
            zipFilePath = path.resolve(cwd, options.zip);
        } else {
            // Generate zip from directory to a temp location
            zipFilePath = path.resolve(cwd, RokuDeploy.defaults.outDir, RokuDeploy.defaults.outFile);
            await this.zip({ dir: path.resolve(cwd, options.dir), out: zipFilePath, cwd: cwd, incrementBuildNumber: options.incrementBuildNumber });
            deleteZipAfterSideload = true;
        }

        //only delete the dev channel for channel sideloads; a component library (`dcl`) lives in a separate
        //slot, so deleting the dev channel would needlessly wipe an installed channel that has nothing to do
        //with the complib being installed.
        if (deleteDevChannel && options.appType !== 'dcl') {
            try {
                await this.deleteDevChannel(options);
            } catch (e) {
                // note we don't report the error; as we don't actually care that we could not deploy - it's just useless noise to log it.
            }
        }

        let readStream: ReadStream;
        try {
            if ((await fsExtra.pathExists(zipFilePath)) === false) {
                throw new Error(`Cannot sideload because file does not exist at '${zipFilePath}'`);
            }

            let response: HttpResponse;
            try {
                response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
                    //a rerun needs its own stream: the previous attempt already consumed the last one
                    try {
                        readStream?.close();
                    } catch { }
                    readStream = fsExtra.createReadStream(zipFilePath);
                    //wait for the stream to open (no harm in doing this, and it helps solve an issue in the tests)
                    await new Promise((resolve) => {
                        readStream.on('open', resolve);
                    });

                    const route = options.packageUploadOverrides?.route ?? 'plugin_install';
                    let requestOptions = await this.generateBaseRequestOptions(route, deviceConfig, options, {
                        mysubmit: 'Replace',
                        archive: readStream,
                        ...(options.appType ? { 'app_type': options.appType } : {})
                    }, RokuDeploy.timeouts.extended);

                    //attach the remotedebug flag if configured
                    if (options.remoteDebug) {
                        requestOptions.formData.remotedebug = '1';
                    }

                    //attach the remotedebug_connect_early if present
                    if (options.remoteDebugConnectEarly) {
                        requestOptions.formData = { ...requestOptions.formData, 'remotedebug_connect_early': '1' };
                    }

                    //autoLaunch is on by default on the device; send dev_autolaunch=0 to suppress the post-install launch
                    if (options.autoLaunch === false) {
                        requestOptions.formData = { ...requestOptions.formData, 'dev_autolaunch': '0' };
                    }

                    //apply any supplied formData overrides
                    for (const key in options.packageUploadOverrides?.formData ?? {}) {
                        const value = options.packageUploadOverrides.formData[key];
                        if (value === undefined || value === null) {
                            delete requestOptions.formData[key];
                        } else {
                            requestOptions.formData[key] = value;
                        }
                    }

                    //try to "replace" the channel first since that usually works.
                    try {
                        return await this.doPostRequest(requestOptions);
                    } catch (replaceError: any) {
                        //fail if this is a compile error
                        if (this.isCompileError(replaceError.message) && failOnCompileError) {
                            const rokuMessages = this.getRokuMessagesFromResponseBody(replaceError.results?.body ?? '');
                            throw new CompileError('Compile error', {
                                httpDetails: extractHttpDetails(replaceError.results),
                                rokuMessages: rokuMessages
                            }, replaceError);
                        } else if (this.isUpdateRequiredError(replaceError)) {
                            throw replaceError;
                        } else {
                            requestOptions.formData.mysubmit = 'Install';
                            return await this.doPostRequest(requestOptions);
                        }
                    }
                });
            } catch (e: any) {
                //if this is a 577 error, we have high confidence that the device needs to do an update check
                if (this.isUpdateRequiredError(e)) {
                    throw new UpdateCheckRequiredError({
                        httpDetails: e.details?.httpDetails
                    }, e);

                    //a reset connection could be cause by several things, but most likely it's due to the device needing to check for updates
                } else if (e.code === 'ECONNRESET') {
                    throw new ConnectionResetError({
                        httpDetails: e.details?.httpDetails
                    }, e);
                } else {
                    //a "corrupt zip" failure is often just an undersized zip; add a helpful hint if so
                    const errorText = `${e.message} ${e.results?.body ?? ''}`;
                    if (this.isCorruptZipError(errorText)) {
                        e.message = `${e.message}${this.getUndersizedZipHint(zipFilePath)}`;
                    }
                    throw e;
                }
            }

            //if we got a non-error status code, but the body includes a message about needing to update, throw a special error
            if (this.isUpdateCheckRequiredResponse(response.body)) {
                throw new UpdateCheckRequiredError({
                    httpDetails: extractHttpDetails(response)
                });
            }

            //a "corrupt zip" failure can also come back in a non-error response body; add the size hint if so
            if (this.isCorruptZipError(response.body)) {
                const hint = this.getUndersizedZipHint(zipFilePath);
                if (hint) {
                    throw new Error(`Failed to publish: ${response.body}${hint}`);
                }
            }

            if (failOnCompileError) {
                if (this.isCompileError(response.body)) {
                    const rokuMessages = this.getRokuMessagesFromResponseBody(response.body);
                    throw new CompileError('Compile error', {
                        httpDetails: extractHttpDetails(response),
                        rokuMessages: rokuMessages
                    });
                }
            }

            if (response.body.includes('Identical to previous version -- not replacing.')) {
                return { message: 'Identical to previous version -- not replacing', rokuMessages: this.getRokuMessagesFromResponseBody(response.body) };
            }
            this.logger.info('Successful sideload');
            return { message: 'Successful sideload', rokuMessages: this.getRokuMessagesFromResponseBody(response.body) };
        } finally {
            //delete the zip file if we generated it from rootDir
            if (deleteZipAfterSideload) {
                await fsExtra.remove(zipFilePath);
            }
            //try to close the read stream to prevent files becoming locked
            try {
                readStream?.close();
            } catch (e) {
                this.logger.warn('Error closing read stream', e);
            }
        }
    }

    /**
     * Converts the currently sideloaded dev app to squashfs for faster loading packages
     * @param options
     * @public
     */
    public async convertToSquashfs(options: ConvertToSquashfsOptions): Promise<ConvertToSquashfsResult> {
        options = { ...this.options, ...options } as ConvertToSquashfsOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.convertToSquashfs.name);
        this.validatePort(options.packagePort, 'packagePort');
        this.validateTimeout(options.timeout);

        const deviceConfig = this.resolveDevice(options.device);

        let squashfsConfirmedAfterInvalidResponse = false;
        const results = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            squashfsConfirmedAfterInvalidResponse = false;
            let requestOptions = await this.generateBaseRequestOptions('plugin_install', deviceConfig, options, {
                archive: '',
                mysubmit: 'Convert to squashfs'
            }, RokuDeploy.timeouts.extended);
            try {
                return await this.doPostRequest(requestOptions);
            } catch (error) {
                //Occasionally this error is seen if the zip size and file name length at the
                //wrong combination. The device fails to respond to our request with a valid response.
                //The device successfully converted the zip, so ping the device and and check the response
                //for "fileType": "squashfs" then return a happy response, otherwise throw the original error
                if ((error as any).code === 'HPE_INVALID_CONSTANT') {
                    let pingResults;
                    try {
                        pingResults = await this.doPostRequest(requestOptions, false);
                    } catch (e) {
                        this.logger.warn('Error converting to squashfs:', error);
                        throw error;
                    }
                    squashfsConfirmedAfterInvalidResponse = /"fileType"\s*:\s*"squashfs"/.test(pingResults.body);
                    return pingResults;
                }
                throw error;
            }
        });
        if (!squashfsConfirmedAfterInvalidResponse && results.body.indexOf('Conversion succeeded') === -1) {
            throw new ConvertError('Squashfs conversion failed', {
                httpDetails: extractHttpDetails(results),
                rokuMessages: this.getRokuMessagesFromResponseBody(results.body)
            });
        }
        return { rokuMessages: this.getRokuMessagesFromResponseBody(results.body) };
    }

    /**
     * Sign a pre-existing package using Roku and return path to it locally
     * @param options
     * @public
     */
    public async createSignedPackage(options: CreateSignedPackageOptions): Promise<CreateSignedPackageResult> {
        options = { ...this.options, ...options } as CreateSignedPackageOptions;
        this.logger.info('Creating signed package');
        this.checkRequiredOptions(options, ['device', 'password', 'signingPassword'], RokuDeploy.prototype.createSignedPackage.name);
        this.validatePort(options.packagePort, 'packagePort');
        this.validateTimeout(options.timeout);

        const deviceConfig = this.resolveDevice(options.device);

        const cwd = options.cwd ?? process.cwd();

        // Resolve output pkg path - use 'out' if provided, otherwise derive from default
        let out = options.out
            ? path.resolve(cwd, options.out)
            : path.resolve(cwd, RokuDeploy.defaults.outDir, 'roku-deploy.pkg');

        // Ensure .pkg extension
        if (out.toLowerCase().endsWith('.zip')) {
            out = out.replace(/\.zip$/i, '.pkg');
        } else if (!out.toLowerCase().endsWith('.pkg')) {
            out += '.pkg';
        }

        // Process options for app title and app version
        if (options.appTitle || options.appVersion) {
            if (!options.appTitle || !options.appVersion) {
                throw new Error('Either appTitle and appVersion is missing; both must be provided, or a manifestPath can be provided instead.');
            }
        } else if (options.manifestPath) {
            let manifestPath = path.resolve(cwd, options.manifestPath);
            let parsedManifest = await this.parseManifest(manifestPath);
            if (parsedManifest.major_version === undefined || parsedManifest.minor_version === undefined) {
                throw new Error('Either major or minor version is missing from the manifest');
            }
            options.appVersion = parsedManifest.major_version + '.' + parsedManifest.minor_version;
            options.appTitle = parsedManifest.title;
            if (!options.appTitle) {
                throw new Error('Value for appTitle is missing from the manifest');
            }
        } else {
            throw new Error('Either appTitle and appVersion or manifestPath must be provided');
        }

        let appName = options.appTitle + '/' + options.appVersion;

        //prevent devId mismatch (if devId is specified)
        if (options.devId) {
            const { devId: deviceDevId } = await this.getDevId(options);
            if (options.devId !== deviceDevId) {
                throw new Error(`Package signing cancelled: provided devId '${options.devId}' does not match on-device devId '${deviceDevId}'`);
            }
        }

        let results = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            let requestOptions = await this.generateBaseRequestOptions('plugin_package', deviceConfig, options, {
                mysubmit: 'Package',
                'pkg_time': (new Date()).getTime(),
                passwd: options.signingPassword,
                'app_name': appName
            }, RokuDeploy.timeouts.extended);
            return this.doPostRequest(requestOptions);
        });

        let failedSearchMatches = /<font.*>Failed: (.*)/.exec(results.body);
        if (failedSearchMatches) {
            throw new FailedDeviceResponseError(failedSearchMatches[1], {
                httpDetails: extractHttpDetails(results),
                rokuMessages: this.getRokuMessagesFromResponseBody(results.body)
            });
        }

        //grab the package url from the JSON on the page if it exists (https://regex101.com/r/1HUXgk/1)
        let pkgSearchMatches = /"pkgPath"\s*:\s*"(.*?)"/.exec(results.body);
        if (!pkgSearchMatches) {
            //for some reason we couldn't find the pkgPath from json, look in the <a> tag
            pkgSearchMatches = /<a href="(pkgs\/[^\.]+\.pkg)">/.exec(results.body);
        }
        if (pkgSearchMatches) {
            const url = pkgSearchMatches[1];
            let requestOptions2 = await this.generateBaseRequestOptions(url, deviceConfig, options);
            await this.downloadFile(requestOptions2, out);
            this.logger.info('Signed package created at:', out);
            return { pkgPath: out };
        }

        throw new UnknownDeviceResponseError('Unknown error signing package', {
            httpDetails: extractHttpDetails(results),
            rokuMessages: this.getRokuMessagesFromResponseBody(results.body)
        });
    }

    /**
     * resign Roku Device with a supplied signed pkg and
     * @param options
     * @public
     */
    public async rekeyDevice(options: RekeyDeviceOptions) {
        options = { ...this.options, ...options } as RekeyDeviceOptions;
        this.checkRequiredOptions(options, ['device', 'password', 'pkg', 'signingPassword'], RokuDeploy.prototype.rekeyDevice.name);
        this.validatePort(options.packagePort, 'packagePort');
        this.validateTimeout(options.timeout);

        const deviceConfig = this.resolveDevice(options.device);

        const cwd = path.resolve(process.cwd(), options.cwd ?? '.');

        let pkgPath = options.pkg;
        if (!path.isAbsolute(options.pkg)) {
            pkgPath = path.resolve(cwd, options.pkg);
        }
        let archiveStream: ReadStream;
        let results: HttpResponse;
        try {
            results = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
                //a rerun needs its own stream: the previous attempt already consumed the last one
                try {
                    archiveStream?.close();
                } catch { }
                archiveStream = fsExtra.createReadStream(pkgPath);
                let requestOptions = await this.generateBaseRequestOptions('plugin_inspect', deviceConfig, options as any, {
                    mysubmit: 'Rekey',
                    passwd: options.signingPassword,
                    archive: archiveStream
                }, RokuDeploy.timeouts.extended);
                return this.doPostRequest(requestOptions);
            });
        } finally {
            await this.closeStream(archiveStream);
        }

        let resultTextSearch = /<font color="red">([^<]+)<\/font>/.exec(results.body);
        if (!resultTextSearch) {
            throw new UnparsableDeviceResponseError('Unknown Rekey Failure', {
                httpDetails: extractHttpDetails(results),
                rokuMessages: this.getRokuMessagesFromResponseBody(results.body)
            });
        }

        if (resultTextSearch[1] !== 'Success.') {
            throw new FailedDeviceResponseError('Rekey Failure: ' + resultTextSearch[1], {
                httpDetails: extractHttpDetails(results),
                rokuMessages: this.getRokuMessagesFromResponseBody(results.body)
            });
        }

        if (options.devId) {
            const { devId } = await this.getDevId(options);

            if (devId !== options.devId) {
                throw new UnknownDeviceResponseError(
                    'Rekey was successful but resulting Dev ID "' + devId + '" did not match expected value of "' + options.devId + '"',
                    {
                        httpDetails: extractHttpDetails(results)
                    }
                );
            }
        }
    }

    /**
     * Get the `device-info` response from a Roku device
     * @param host the host or IP address of the Roku
     * @param port the port to use for the ECP request (defaults to 8060)
     * @public
     */
    public async getDeviceInfo(options?: GetDeviceInfoOptions & { enhance: true }): Promise<DeviceInfo>;
    /**
     * @public
     */
    public async getDeviceInfo(options?: GetDeviceInfoOptions): Promise<DeviceInfoRaw>;
    /**
     * @public
     */
    public async getDeviceInfo(options: GetDeviceInfoOptions) {
        options = { ...this.options, ...options } as GetDeviceInfoOptions;
        this.checkRequiredOptions(options, ['device'], RokuDeploy.prototype.getDeviceInfo.name);

        let result: EcpResult;
        try {
            result = await this.sendEcpRequest({
                device: options.device,
                route: 'query/device-info',
                verify: true,
                ecpPort: options.ecpPort,
                timeout: options.timeout ?? RokuDeploy.timeouts.quick
            });
        } catch (e) {
            if ((e as any)?.details?.httpDetails?.response?.headers?.server?.includes('Roku')) {
                throw new EcpNetworkAccessModeDisabledError(
                    `Unable to access device-info because ecp-setting-mode is 'disabled'`,
                    {
                        // The condition above guarantees details.httpDetails exists
                        httpDetails: (e as any).details.httpDetails
                    },
                    e instanceof Error ? e : undefined
                );
            }
            throw e;
        }
        const deviceInfoRoot = (await this.parseEcpXml(result))?.['device-info'];
        if (!deviceInfoRoot) {
            //the response was not device-info XML (an empty body, a proxy error page, ...) - there
            //is no underlying error to carry as a cause, the body just wasn't what we asked for
            this.logger.warn('Error getting device info: response had no device-info element');
            throw new UnparsableDeviceResponseError('Could not retrieve device info', {
                httpDetails: this.buildEcpHttpDetails(result)
            });
        }
        try {
            let deviceInfo = { ...deviceInfoRoot } as Record<string, any>;

            if (options.enhance) {
                deviceInfo = this.enhanceDeviceInfo(deviceInfo as DeviceInfoRaw);
            }
            this.logger.debug('Device info:', deviceInfo);
            return deviceInfo;
        } catch (e) {
            this.logger.warn('Error getting device info:', e);
            throw new UnparsableDeviceResponseError('Could not retrieve device info', {
                httpDetails: this.buildEcpHttpDetails(result)
            }, e instanceof Error ? e : undefined);
        }
    }

    /**
     * Get the External Control Protocol (ECP) setting mode of the device. This determines whether
     * the device accepts remote control commands via the ECP API.
     *
     * @param options - Configuration options including host, ecpPort, timeout, etc.
     * @returns The ECP setting mode:
     *   - 'enabled': fully enabled and accepting commands
     *   - 'disabled': ECP is disabled (device may still be reachable but ECP commands won't work)
     *   - 'limited': Restricted functionality, text and movement commands only
     *   - 'permissive': Full access for internal networks
     * @public
     */
    public async getEcpNetworkAccessMode(options: GetDeviceInfoOptions): Promise<EcpNetworkAccessMode> {
        options = { ...this.options, ...options } as GetDeviceInfoOptions;
        this.checkRequiredOptions(options, ['device'], RokuDeploy.prototype.getEcpNetworkAccessMode.name);
        try {
            const deviceInfo = await this.getDeviceInfo(options);
            return deviceInfo['ecp-setting-mode'];
        } catch (e) {
            if ((e as any)?.details?.httpDetails?.response?.headers?.server?.includes('Roku')) {
                return 'disabled';
            }
            throw new UnknownDeviceResponseError('Could not retrieve device ECP setting', {}, e instanceof Error ? e : undefined);
        }
    }

    /**
     * Get the developer ID from the device-info response
     * @param options
     * @returns
     * @public
     */
    public async getDevId(options?: GetDevIdOptions): Promise<GetDevIdResult> {
        options = { ...this.options, ...options } as GetDevIdOptions;
        this.checkRequiredOptions(options, ['device'], RokuDeploy.prototype.getDevId.name);
        const deviceInfo = await this.getDeviceInfo(options);
        this.logger.debug('Found dev id:', deviceInfo['keyed-developer-id']);
        return { devId: deviceInfo['keyed-developer-id'] };
    }

    /**
     * Folders to try for screenshots when the caller doesn't supply `screenshotDir`, in priority order.
     * The shared `<tmp>/roku-deploy` folder can be owned by a different OS user (e.g. CI runners that
     * each run as their own user), so we fall back to the current user's home folder.
     */
    private getScreenshotDirCandidates(): string[] {
        return [
            path.join(util.tempDir, 'roku-deploy', 'screenshots'),
            path.join(os.homedir(), '.roku-deploy', 'screenshots')
        ];
    }

    /**
     * Return the first candidate folder that we can actually create a file in. We probe with a real write
     * rather than `fs.access(W_OK)`, which isn't reliable for Windows ACLs or some mounted filesystems.
     */
    private async getWritableScreenshotDir(candidates = this.getScreenshotDirCandidates()): Promise<string> {
        const failures: string[] = [];
        for (const dir of candidates) {
            const probeFile = path.join(dir, `.roku-deploy-write-test-${process.pid}-${Date.now()}`);
            try {
                await fsExtra.ensureDir(dir);
                await fsExtra.writeFile(probeFile, '');
                await fsExtra.remove(probeFile);
                return dir;
            } catch (e) {
                this.logger.warn(`Screenshot folder "${dir}" is not writable, trying the next one:`, `${e}`);
                failures.push(`"${dir}": ${e}`);
            }
        }
        throw new Error(`Unable to find a writable folder for screenshots. Pass \`screenshotDir\` explicitly. Tried:\n${failures.join('\n')}`);
    }

    /**
     * Gets a screenshot from the device. A side-loaded channel must be running or an error will be thrown.
     * Always returns an object with the screenshot buffer. If `out` is provided, also saves to disk.
     */

    /**
     * @public
     */
    public async captureScreenshot(options: CaptureScreenshotOptions): Promise<CaptureScreenshotResult> {
        options = { ...this.options, ...options } as CaptureScreenshotOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.captureScreenshot.name);
        this.validatePort(options.packagePort, 'packagePort');
        this.validateTimeout(options.timeout);

        const deviceConfig = this.resolveDevice(options.device);

        // Ask for the device to make an image
        let createScreenshotResult = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            return this.doPostRequest({
                ...(await this.generateBaseRequestOptions('plugin_inspect', deviceConfig, options)),
                formData: {
                    mysubmit: 'Screenshot',
                    archive: ''
                }
            });
        });

        // Pull the image url out of the response body
        const [_, imageUrlOnDevice, deviceExt] = /["'](pkgs\/dev(\.jpg|\.png)\?.+?)['"]/gi.exec(createScreenshotResult.body) ?? [];

        if (!imageUrlOnDevice) {
            throw new Error('No screenshot url returned from device');
        }

        const requestParams = await this.generateBaseRequestOptions(imageUrlOnDevice, deviceConfig, options);

        // Always download to buffer
        const buffer = await this.downloadToBuffer(requestParams);

        const result: CaptureScreenshotResult = {
            buffer: buffer,
            format: deviceExt.slice(1).toLowerCase() as 'jpg' | 'png'
        };

        // If out is provided, also save to disk
        if (options.out) {
            const cwd = options.cwd ?? process.cwd();
            let filePath: string;
            if (options.out === true) {
                // Use default directory with generated filename. An explicit screenshotDir is used as-is;
                // the default shared temp folder may be owned by another OS user, so it can fall back
                const screenshotDir = options.screenshotDir
                    ? path.resolve(cwd, options.screenshotDir)
                    : await this.getWritableScreenshotDir();
                const defaultFilename = `screenshot-${formatTimestampForScreenshot()}${deviceExt}`;
                filePath = path.resolve(cwd, screenshotDir, defaultFilename);
            } else {
                // User provided a path
                filePath = path.resolve(cwd, options.out);
                const userExt = path.extname(filePath).toLowerCase();
                const deviceExtLower = deviceExt.toLowerCase();

                if (options.autoExtension) {
                    if (userExt === deviceExtLower) {
                        // User extension matches device extension - use as-is
                    } else if (userExt === '.jpg' || userExt === '.jpeg' || userExt === '.png') {
                        // User provided an image extension that doesn't match - swap it
                        filePath = filePath.slice(0, -userExt.length) + deviceExt;
                    } else {
                        // No recognized image extension - append device extension
                        filePath += deviceExt;
                    }
                }
            }

            await fsExtra.ensureFile(filePath);
            await fsExtra.writeFile(filePath, buffer);
            result.filePath = filePath;
        }

        return result;
    }

    /**
     * Reboot the device. By default this resolves once the device has rebooted and is ready again; pass
     * `wait: false` to resolve as soon as the device accepts the reboot request.
     * @public
     */
    public async rebootDevice(options: RebootDeviceOptions): Promise<RebootDeviceResult> {
        options = { ...this.options, ...options } as RebootDeviceOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.rebootDevice.name);

        const deviceConfig = this.resolveDevice(options.device);

        // Get device info to check software version
        const deviceInfo = await this.getDeviceInfo(options);
        const softwareVersion = deviceInfo['software-version'];

        // Check if device version is at least 15.0.4
        if (!softwareVersion || semver.lt(semver.coerce(softwareVersion), '15.0.4')) {
            throw new UnsupportedFirmwareVersionError(
                `Device software version ${softwareVersion} is below the minimum required version 15.0.4 for reboot operation`,
                {
                    currentVersion: softwareVersion,
                    minimumVersion: '15.0.4',
                    operation: 'reboot'
                }
            );
        }

        //a finished reboot shows as the uptime dropping below what it is now
        const baselineUptime = parseInt(deviceInfo.uptime ?? '', 10);

        const response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            return this.doPostRequest({
                ...(await this.generateBaseRequestOptions('plugin_swup', deviceConfig, options)),
                formData: {
                    mysubmit: 'Reboot',
                    archive: ''
                }
            });
        });

        if (options.wait ?? true) {
            await this.waitForDeviceReboot(options, Number.isNaN(baselineUptime) ? undefined : baselineUptime);
        }
        return { rokuMessages: this.getRokuMessagesFromResponseBody(response.body) };
    }

    /**
     * Wait for a device that was just told to reboot to be back and ready. The reboot is recognized by the uptime
     * dropping below `baselineUptime`, or, when the device does not report uptime, by the device having stopped
     * answering at some point. ECP answers before the installer does, so both must respond before this returns.
     */
    private async waitForDeviceReboot(options: RebootDeviceOptions, baselineUptime: number | undefined): Promise<void> {
        const waitTimeout = options.waitTimeout ?? RokuDeploy.timeouts.rebootWait;
        const deadline = Date.now() + waitTimeout;
        let sawOffline = false;
        let lastError: Error | undefined;

        //undefined when the device did not answer
        const probeEcp = async () => {
            try {
                const info = await this.getDeviceInfo({ ...options, timeout: RokuDeploy.rebootPollIntervalMs });
                const uptime = parseInt(info.uptime ?? '', 10);
                return { uptime: Number.isNaN(uptime) ? undefined : uptime };
            } catch (e) {
                //a device with ECP disabled still answers, it just refuses the request
                if (e instanceof EcpNetworkAccessModeDisabledError) {
                    return { uptime: undefined };
                }
                lastError = e as Error;
                return undefined;
            }
        };

        while (Date.now() < deadline) {
            const ecp = await probeEcp();
            if (!ecp) {
                sawOffline = true;
            } else {
                const rebooted = baselineUptime !== undefined && ecp.uptime !== undefined
                    ? ecp.uptime < baselineUptime
                    : sawOffline;
                if (rebooted) {
                    try {
                        await this.listSideloadedPlugins({ ...options, timeout: RokuDeploy.rebootPollIntervalMs });
                        await util.sleep(RokuDeploy.rebootSettleMs);
                        return;
                    } catch (e) {
                        lastError = e as Error;
                    }
                }
            }
            await util.sleep(RokuDeploy.rebootPollIntervalMs);
        }
        throw new DeviceUnreachableError(
            `Timed out after ${waitTimeout}ms waiting for the device to reboot and come back online`,
            undefined,
            lastError
        );
    }

    /**
     * @public
     */
    public async checkForUpdate(options: CheckForUpdateOptions): Promise<CheckForUpdateResult> {
        options = { ...this.options, ...options } as CheckForUpdateOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.checkForUpdate.name);

        const deviceConfig = this.resolveDevice(options.device);

        // Get device info to check software version
        const deviceInfo = await this.getDeviceInfo(options);
        const softwareVersion = deviceInfo['software-version'];

        // Check if device version is at least 15.0.4
        if (!softwareVersion || semver.lt(semver.coerce(softwareVersion), '15.0.4')) {
            throw new UnsupportedFirmwareVersionError(
                `Device software version ${softwareVersion} is below the minimum required version 15.0.4 for check update operation`,
                {
                    currentVersion: softwareVersion,
                    minimumVersion: '15.0.4',
                    operation: 'checkForUpdate'
                }
            );
        }

        const response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            return this.doPostRequest({
                ...(await this.generateBaseRequestOptions('plugin_swup', deviceConfig, options)),
                formData: {
                    mysubmit: 'CheckUpdate',
                    archive: ''
                }
            });
        });
        return { rokuMessages: this.getRokuMessagesFromResponseBody(response.body) };
    }

    /**
     * Check whether the given developer password is accepted by a Roku device.
     * Resolves `true` if the device accepts the credentials, `false` if it rejects them.
     * Throws `DeviceUnreachableError` for network failures and `InvalidDeviceResponseCodeError` for unexpected statuses.
     * @public
     */
    public async validateDeveloperPassword(options: ValidateDeveloperPasswordOptions): Promise<boolean> {
        options = { ...this.options, ...options } as ValidateDeveloperPasswordOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.validateDeveloperPassword.name);

        const deviceConfig = this.resolveDevice(options.device);

        const username = options.username ?? 'rokudev';
        const port = options.port ?? 80;
        const timeout = options.timeout ?? RokuDeploy.timeouts.quick;

        //for the unreachable/unexpected-status messages: a local device is identified by its host (unchanged
        //from before), an RCE device by its installer base url (never includes credentials)
        let displayTarget = '';

        const response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            const { baseUrl, headers } = await this.getInstallerRequestBase(deviceConfig, port);
            //probe the root page, not /plugin_install: same digest credentials, but /plugin_install
            //answers a HEAD with a body, which Node's http parser rejects
            const url = `${baseUrl}/`;
            displayTarget = isRceDeviceConfig(deviceConfig) ? baseUrl : deviceConfig.host;

            let headResponse: HttpResponse;
            try {
                headResponse = await request.head({
                    url: url,
                    auth: {
                        username: username,
                        password: options.password
                    },
                    timeout: timeout,
                    headers: headers
                });
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                throw new DeviceUnreachableError(
                    `Device ${displayTarget} was unreachable: ${message}`,
                    {},
                    err instanceof Error ? err : undefined
                );
            }
            //the transport does not throw on a status code, so surface a mesh-generated 404 (a stale
            //instance url) to the retry wrapper as the error verification would have produced
            if (isRceDeviceConfig(deviceConfig) && this.isRceInstanceGoneResponse(headResponse.statusCode, headResponse.headers)) {
                throw new InvalidDeviceResponseCodeError(`Unexpected status ${headResponse.statusCode} from device at ${displayTarget}`, {
                    httpDetails: extractHttpDetails(headResponse)
                });
            }
            return headResponse;
        });

        if (response.statusCode === 200) {
            return true;
        }
        if (response.statusCode === 401) {
            return false;
        }
        throw new InvalidDeviceResponseCodeError(`Unexpected status ${response.statusCode} from device at ${displayTarget}`, {
            httpDetails: extractHttpDetails(response)
        });
    }

    /**
     * Send a raw External Control Protocol (ECP) request to a device and return the raw response
     * (status code and body). This is the single ECP transport: every ECP convenience method
     * funnels through it, and it is public so any ECP route can be reached even when no dedicated
     * wrapper exists for it yet. Local devices are addressed as `http://<host>:<ecpPort>/<route>`;
     * Cloud Emulator devices go through their instance's `/api/v0/ports/<ecpPort>/http/<route>` proxy, so callers
     * never branch on device kind.
     * @param options
     * @public
     */
    public async sendEcpRequest(options: SendEcpRequestOptions): Promise<EcpResult> {
        options = { ...this.options, ...options } as SendEcpRequestOptions;
        this.checkRequiredOptions(options, ['device', 'route'], RokuDeploy.prototype.sendEcpRequest.name);
        this.validatePort(options.ecpPort, 'ecpPort');
        this.validateTimeout(options.timeout);

        const deviceConfig = this.resolveDevice(options.device);
        const timeout = options.timeout ?? RokuDeploy.timeouts.quick;
        const ecpPort = options.ecpPort ?? RokuDeploy.defaults.ecpPort;

        const verify = options.verify ?? false;
        //with verify off, an instance-gone 404 comes back as a normal response rather than a throw;
        //it is surfaced to the retry wrapper as an error, and held here so the caller still receives
        //the raw response when the retry does not apply
        let instanceGoneResponse: HttpResponse | undefined;
        const response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            instanceGoneResponse = undefined;
            const { baseUrl, headers } = await this.getEcpRequestBase(deviceConfig, ecpPort);
            const requestOptions: RequestOptions = {
                url: `${baseUrl}/${options.route}`,
                timeout: timeout,
                headers: { ...headers, ...options.headers },
                body: options.body
            };
            const result = options.method === 'POST'
                ? await this.doPostRequest(requestOptions, verify)
                : await this.doGetRequest(requestOptions, verify);
            if (!verify && isRceDeviceConfig(deviceConfig) && this.isRceInstanceGoneResponse(result?.statusCode, result?.headers)) {
                instanceGoneResponse = result;
                throw new InvalidDeviceResponseCodeError(`Invalid response code: ${result.statusCode}`, {
                    httpDetails: extractHttpDetails(result)
                });
            }
            return result;
        }).catch((error) => {
            if (instanceGoneResponse) {
                return instanceGoneResponse;
            }
            throw error;
        });

        return {
            status: response?.statusCode,
            body: response?.body,
            headers: response?.headers ?? {}
        };
    }

    /**
     * Open a websocket to an ECP route that speaks WebSocket rather than plain HTTP (for example a
     * device's perfetto-session trace stream). The websocket companion to `sendEcpRequest`: the
     * single ECP websocket transport, so any current or future ECP websocket route can be reached
     * the same way, smart-switching between a local device and a Roku Cloud Emulator (RCE) instance
     * so callers never branch on device kind.
     *
     * Resolves once the websocket handshake completes; the caller then attaches its own
     * `'message'`/`'error'`/`'close'` listeners exactly as it would for a websocket constructed
     * directly.
     * @public
     */
    public async createEcpSocket(options: CreateEcpSocketOptions): Promise<WebSocket> {
        options = { ...this.options, ...options } as CreateEcpSocketOptions;
        this.checkRequiredOptions(options, ['device', 'route'], RokuDeploy.prototype.createEcpSocket.name);
        this.validatePort(options.ecpPort, 'ecpPort');
        this.validateTimeout(options.timeout);

        const deviceConfig = this.resolveDevice(options.device);
        const timeout = options.timeout ?? RokuDeploy.timeouts.quick;
        const ecpPort = options.ecpPort ?? RokuDeploy.defaults.ecpPort;

        return this.withRceInstanceUrlRetry(deviceConfig, async () => {
            const { baseUrl, headers } = await this.getEcpRequestBase(deviceConfig, ecpPort);
            const url = this.buildEcpWebSocketUrl(baseUrl, options.route);
            return this.connectEcpWebSocket(url, headers, timeout);
        });
    }

    /**
     * Maps an ECP request base url (`http:`/`https:`) to its websocket equivalent (`ws:`/`wss:`) and
     * appends the route. An already-`ws:`/`wss:` base (not expected from `getEcpRequestBase` today,
     * but future-proof) passes through unchanged.
     */
    private buildEcpWebSocketUrl(baseUrl: string, route: string): string {
        const url = new URL(`${baseUrl}/${route}`);
        if (url.protocol === 'https:') {
            url.protocol = 'wss:';
        } else if (url.protocol === 'http:') {
            url.protocol = 'ws:';
        }
        return url.toString();
    }

    /**
     * Waits for an ECP websocket handshake to complete, rejecting with a descriptive error (carrying
     * the HTTP status when the rejection came from the handshake response itself) instead of leaving
     * every caller to juggle `'open'`/`'error'`/`'unexpected-response'` by hand. A handshake response
     * that looks like a stale RCE instance (see `isRceInstanceGoneResponse`) is thrown as the same
     * `InvalidDeviceResponseCodeError` `sendEcpRequest` throws for that case, so `withRceInstanceUrlRetry`
     * recognizes it and retries against a freshly-resolved instance url exactly like every other RCE
     * request.
     *
     * The resolved socket has no listeners attached, so callers must register their own `'error'`
     * handler synchronously; a socket error with no listener crashes the process.
     */
    private async connectEcpWebSocket(url: string, headers: Record<string, string>, timeout: number): Promise<WebSocket> {
        return new Promise<WebSocket>((resolve, reject) => {
            const webSocket = this.createWebSocket(url, { headers: headers, handshakeTimeout: timeout });

            const onOpen = () => {
                removeHandshakeListeners();
                resolve(webSocket);
            };
            const onError = (error: NodeJS.ErrnoException) => {
                removeHandshakeListeners();
                reject(error);
            };
            const onUnexpectedResponse = (incomingRequest: unknown, response: { statusCode?: number; headers?: Record<string, string> }) => {
                removeHandshakeListeners();
                //`terminate()` on a still-connecting socket emits `'error'` a tick later. We reject below and
                //throw this socket away, so absorb that error rather than let node crash on an unhandled one.
                webSocket.on('error', () => { });
                webSocket.terminate();
                reject(new InvalidDeviceResponseCodeError(`Unexpected status ${response.statusCode} from the ECP websocket at ${url}`, {
                    httpDetails: extractHttpDetails({ statusCode: response.statusCode, headers: response.headers })
                }));
            };
            const removeHandshakeListeners = () => {
                webSocket.removeListener('open', onOpen);
                webSocket.removeListener('error', onError);
                webSocket.removeListener('unexpected-response', onUnexpectedResponse);
            };

            webSocket.once('open', onOpen);
            webSocket.once('error', onError);
            webSocket.once('unexpected-response', onUnexpectedResponse);
        });
    }

    /**
     * Creates the websocket used by `createEcpSocket`. A dedicated method (rather than an inline
     * `new WebSocket(...)`) so tests can stub it with a fake.
     */
    protected createWebSocket(url: string, requestOptions: WebSocket.ClientOptions): WebSocket {
        return new WebSocket(url, requestOptions);
    }

    /**
     * Press and release a remote-control key. Pass the key raw (e.g. `Lit_&` for a literal
     * character) - it is URI-encoded when the URL is built, so a pre-encoded value gets
     * double-encoded.
     * @public
     */
    public async keyPress(options: KeyPressOptions) {
        options = { ...this.options, ...options } as KeyPressOptions;
        this.checkRequiredOptions(options, ['device', 'key'], RokuDeploy.prototype.keyPress.name);
        return this.sendKeyEvent({
            ...options,
            key: options.key,
            action: 'keypress'
        });
    }

    /**
     * Press a remote-control key without releasing it (pair with `keyUp`). Pass the key raw -
     * it is URI-encoded when the URL is built, so a pre-encoded value gets double-encoded.
     * @public
     */
    public async keyDown(options: KeyDownOptions) {
        options = { ...this.options, ...options } as KeyDownOptions;
        this.checkRequiredOptions(options, ['device', 'key'], RokuDeploy.prototype.keyDown.name);
        return this.sendKeyEvent({
            ...options,
            action: 'keydown'
        });
    }

    /**
     * Release a remote-control key held by `keyDown`. Pass the key raw - it is URI-encoded when
     * the URL is built, so a pre-encoded value gets double-encoded.
     * @public
     */
    public async keyUp(options: KeyUpOptions) {
        options = { ...this.options, ...options } as KeyUpOptions;
        this.checkRequiredOptions(options, ['device', 'key'], RokuDeploy.prototype.keyUp.name);
        return this.sendKeyEvent({
            ...options,
            action: 'keyup'
        });
    }

    /**
     * Type text on the device by sending each character as a `Lit_` keypress. Pass the text raw -
     * each character is URI-encoded when the URL is built, so pre-encoded text gets double-encoded.
     * @public
     */
    public async sendText(options: SendTextOptions) {
        options = { ...this.options, ...options } as SendTextOptions;
        this.checkRequiredOptions(options, ['device', 'text'], RokuDeploy.prototype.sendText.name);
        for (const char of options.text) {
            await this.sendKeyEvent({
                ...options,
                key: `lit_${char}`,
                action: 'keypress'
            });
        }
    }

    /**
     * Press a sequence of remote keys, in order, waiting for each press's response plus `keyDelay`
     * so on-screen navigation keeps up. The first failed press throws with the failing key and step.
     * @public
     */
    public async sendKeySequence(options: SendKeySequenceOptions): Promise<void> {
        options = { ...this.options, ...options } as SendKeySequenceOptions;
        this.checkRequiredOptions(options, ['device', 'keys'], RokuDeploy.prototype.sendKeySequence.name);
        const keyDelay = options.keyDelay ?? 250;
        for (let stepIndex = 0; stepIndex < options.keys.length; stepIndex++) {
            if (stepIndex > 0 && keyDelay > 0) {
                await util.sleep(keyDelay);
            }
            const key = options.keys[stepIndex];
            let result: EcpResult;
            try {
                result = await this.keyPress({ device: options.device, key: key, ecpPort: options.ecpPort, timeout: options.timeout });
            } catch (error) {
                throw new Error(`Key press '${key}' (step ${stepIndex + 1} of ${options.keys.length}) failed: ${(error as Error).message}`);
            }
            if (result?.status && (result.status < 200 || result.status >= 300)) {
                throw new Error(`Key press '${key}' (step ${stepIndex + 1} of ${options.keys.length}) failed (status ${result.status})`);
            }
        }
    }

    /**
     * Launch a channel on the device (the ECP `launch/{appId}` endpoint).
     * @param options
     * @public
     */
    public async launchApp(options: LaunchAppOptions): Promise<void> {
        options = { ...this.options, ...options } as LaunchAppOptions;
        this.checkRequiredOptions(options, ['device', 'appId'], RokuDeploy.prototype.launchApp.name);

        const queryString = this.buildLaunchQueryString(options);
        await this.sendEcpRequest({
            device: options.device,
            route: `launch/${encodeURIComponent(options.appId)}${queryString}`,
            method: 'POST',
            verify: true,
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
    }

    /**
     * Exit a running channel on the device (the ECP `exit-app/{appId}` endpoint).
     * @param options
     * @public
     */
    public async exitApp(options: ExitAppOptions): Promise<void> {
        options = { ...this.options, ...options } as ExitAppOptions;
        this.checkRequiredOptions(options, ['device', 'appId'], RokuDeploy.prototype.exitApp.name);

        const forceSegment = options.force ? '/true' : '';
        const result = await this.sendEcpRequest({
            device: options.device,
            route: `exit-app/${encodeURIComponent(options.appId)}${forceSegment}`,
            method: 'POST',
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
        //devices report exit-app failures through the ECP envelope (a 202 with the error in the
        //body), so surface that message; fall back to a plain status check when there is no envelope
        const root = (await this.parseEcpXml(result))?.['exit-app'];
        if (root && typeof root.status === 'string' && root.status.toLowerCase() !== 'ok') {
            throw new FailedDeviceResponseError(`Could not exit app: ${root.error ?? 'Unknown error'}`, {
                httpDetails: this.buildEcpHttpDetails(result)
            });
        }
        if (!root) {
            this.assertEcpStatusOk(result);
        }
    }

    /**
     * @public
     */
    public async closeChannel(options: CloseChannelOptions) {
        options = { ...this.options, ...options } as CloseChannelOptions;
        this.checkRequiredOptions(options, ['device'], RokuDeploy.prototype.closeChannel.name);
        // TODO: After 13.0 releases, add check for ECP close-app support, and use that twice to kill instant resume if available
        await this.sendKeyEvent({
            ...options,
            action: 'keypress',
            key: 'home'
        });
    }

    /**
     * Query the list of channels currently installed on the device (the ECP `query/apps` endpoint).
     * @param options
     * @public
     */
    public async getApps(options: GetAppsOptions): Promise<RokuAppDescriptor[]> {
        options = { ...this.options, ...options } as GetAppsOptions;
        this.checkRequiredOptions(options, ['device'], RokuDeploy.prototype.getApps.name);

        let result: EcpResult;
        let json: Record<string, any> | undefined;
        try {
            result = await this.sendEcpRequest({
                device: options.device,
                route: 'query/apps',
                ecpPort: options.ecpPort,
                timeout: options.timeout
            });
            json = await this.parseEcpXml(result);
        } catch (e) {
            if (e instanceof UnparsableDeviceResponseError) {
                this.logger.warn('Error parsing installed app list:', e);
                throw new UnparsableDeviceResponseError('Could not retrieve installed app list', e.details, e);
            }
            throw e;
        }
        this.assertEcpStatusOk(result);
        const rawAppNodes = json?.apps?.app;
        if (!rawAppNodes) {
            return [];
        }
        const appNodes = Array.isArray(rawAppNodes) ? rawAppNodes : [rawAppNodes];
        return appNodes.map((appNode) => {
            const parsedApp = this.parseEcpAppElement(appNode);
            return {
                id: parsedApp.id ?? '',
                title: parsedApp.title ?? '',
                type: parsedApp.type,
                subtype: parsedApp.subtype,
                version: parsedApp.version
            };
        });
    }

    /**
     * Query the currently active app on the device (the ECP `query/active-app` endpoint). The active
     * "app" may be the Roku home screen or a screensaver rather than a sideloaded channel.
     * @param options
     * @public
     */
    public async getActiveApp(options: GetActiveAppOptions): Promise<RokuActiveApp> {
        options = { ...this.options, ...options } as GetActiveAppOptions;
        this.checkRequiredOptions(options, ['device'], RokuDeploy.prototype.getActiveApp.name);

        let result: EcpResult;
        let json: Record<string, any> | undefined;
        try {
            result = await this.sendEcpRequest({
                device: options.device,
                route: 'query/active-app',
                ecpPort: options.ecpPort,
                timeout: options.timeout
            });
            json = await this.parseEcpXml(result);
        } catch (e) {
            if (e instanceof UnparsableDeviceResponseError) {
                this.logger.warn('Error parsing active app:', e);
                throw new UnparsableDeviceResponseError('Could not retrieve active app', e.details, e);
            }
            throw e;
        }
        this.assertEcpStatusOk(result);
        const rawActiveAppNode = json?.['active-app']?.app;
        if (!rawActiveAppNode) {
            return {};
        }
        return this.parseEcpAppElement(rawActiveAppNode);
    }

    /**
     * Query a sideloaded (or installed) app's registry (the ECP `query/registry/{appId}` endpoint).
     * Throws a FailedDeviceResponseError when the device reports a failure (for example
     * `Device not keyed`).
     * @param options
     * @public
     */
    public async getRegistry(options: GetRegistryOptions): Promise<RokuRegistry> {
        options = { ...this.options, ...options } as GetRegistryOptions;
        this.checkRequiredOptions(options, ['device', 'appId'], RokuDeploy.prototype.getRegistry.name);

        const result = await this.sendEcpRequest({
            device: options.device,
            route: `query/registry/${encodeURIComponent(options.appId)}`,
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
        const root = await this.getEcpEnvelope(result, 'plugin-registry', 'Could not retrieve registry');

        const registry = root.registry ?? {};
        const sections: RokuRegistry['sections'] = {};
        for (const section of this.toArray(registry.sections?.section)) {
            if (!section || typeof section === 'string') {
                continue;
            }
            const sectionName = section.name;
            for (const item of this.toArray(section.items?.item)) {
                if (!item || typeof item === 'string') {
                    continue;
                }
                sections[sectionName] ??= {};
                sections[sectionName][item.key] = item.value;
            }
        }
        return {
            devId: registry['dev-id'],
            plugins: typeof registry.plugins === 'string' ? registry.plugins.split(',') : undefined,
            spaceAvailable: registry['space-available'],
            sections: sections
        };
    }

    /**
     * Query the state of an app on the device (the ECP `query/app-state/{appId}` endpoint).
     * Throws a FailedDeviceResponseError when the device reports a failure.
     * @param options
     * @public
     */
    public async getAppState(options: GetAppStateOptions): Promise<RokuAppState> {
        options = { ...this.options, ...options } as GetAppStateOptions;
        this.checkRequiredOptions(options, ['device', 'appId'], RokuDeploy.prototype.getAppState.name);

        const result = await this.sendEcpRequest({
            device: options.device,
            route: `query/app-state/${encodeURIComponent(options.appId)}`,
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
        const root = await this.getEcpEnvelope(result, 'app-state', 'Could not retrieve app state');

        const knownStates: RokuAppStateValue[] = ['active', 'background', 'inactive'];
        const state = knownStates.find(knownState => knownState === root.state?.toLowerCase()) ?? 'unknown';
        return {
            appId: root['app-id'],
            appDevId: root['app-dev-id'],
            appTitle: root['app-title'],
            appVersion: root['app-version'],
            state: state
        };
    }

    /**
     * Query SceneGraph rendezvous tracking (the ECP `query/sgrendezvous` endpoint): whether tracking
     * is enabled, plus any rendezvous events recorded since the last query.
     * Throws a FailedDeviceResponseError when the device reports a failure.
     * @param options
     * @public
     */
    public async getRendezvousTracking(options: GetRendezvousTrackingOptions): Promise<RokuRendezvous> {
        options = { ...this.options, ...options } as GetRendezvousTrackingOptions;
        this.checkRequiredOptions(options, ['device'], RokuDeploy.prototype.getRendezvousTracking.name);

        const result = await this.sendEcpRequest({
            device: options.device,
            route: 'query/sgrendezvous',
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
        const root = await this.getEcpEnvelope(result, 'sgrendezvous', 'Could not retrieve rendezvous tracking');

        return {
            trackingEnabled: root.data?.['tracking-enabled'] === 'true',
            items: this.toArray(root.data?.item).filter(item => item && typeof item !== 'string').map(item => ({
                id: item.id,
                startTime: item['start-tm'],
                endTime: item['end-tm'],
                lineNumber: item['line-number'],
                file: item.file
            }))
        };
    }

    /**
     * Enable or disable SceneGraph rendezvous tracking (the ECP `sgrendezvous/track|untrack`
     * endpoint) and return the tracking state the device reports afterwards.
     * Throws a FailedDeviceResponseError when the device reports a failure.
     * @param options
     * @public
     */
    public async setRendezvousTracking(options: SetRendezvousTrackingOptions): Promise<boolean> {
        options = { ...this.options, ...options } as SetRendezvousTrackingOptions;
        this.checkRequiredOptions(options, ['device', 'enabled'], RokuDeploy.prototype.setRendezvousTracking.name);

        const result = await this.sendEcpRequest({
            device: options.device,
            route: `sgrendezvous/${options.enabled ? 'track' : 'untrack'}`,
            method: 'POST',
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
        const root = await this.getEcpEnvelope(result, 'sgrendezvous', 'Could not set rendezvous tracking');
        return root['tracking-enabled'] === 'true';
    }

    /**
     * Enable perfetto tracing for a channel on the device (the ECP `perfetto/enable/{appId}` endpoint).
     * Throws a FailedDeviceResponseError when the device reports a failure.
     * @param options
     * @public
     */
    public async enablePerfettoTracing(options: EnablePerfettoTracingOptions): Promise<RokuPerfettoTracing> {
        options = { ...this.options, ...options } as EnablePerfettoTracingOptions;
        this.checkRequiredOptions(options, ['device', 'appId'], RokuDeploy.prototype.enablePerfettoTracing.name);

        const result = await this.sendEcpRequest({
            device: options.device,
            route: `perfetto/enable/${encodeURIComponent(options.appId)}`,
            method: 'POST',
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
        const root = await this.getEcpEnvelope(result, 'perfetto-enable', 'Could not enable perfetto tracing');

        return {
            enabledChannels: this.toArray(root['enabled-channels']?.channel).filter(item => typeof item === 'string'),
            applicationAlreadyStarted: root['application-already-started'] === 'true',
            timestamp: root.timestamp !== undefined ? Number(root.timestamp) : undefined,
            timestampEnd: root['timestamp-end'] !== undefined ? Number(root['timestamp-end']) : undefined
        };
    }

    /**
     * Open a websocket carrying a device's perfetto session (the ECP `perfetto-session` endpoint):
     * a stream of binary Perfetto trace frames the device pushes once tracing has been turned on
     * (see `enablePerfettoTracing`). A thin wrapper over `createEcpSocket`.
     * @public
     */
    public async startPerfettoSession(options: StartPerfettoSessionOptions): Promise<WebSocket> {
        this.checkRequiredOptions({ ...this.options, ...options }, ['device'], RokuDeploy.prototype.startPerfettoSession.name);
        return this.createEcpSocket({ ...options, route: 'perfetto-session' });
    }

    /**
     * Trigger a heap snapshot capture on the device (the ECP `perfetto/heapgraph/trigger/{appId}` endpoint).
     * The snapshot itself is not returned by this call; the device writes it to the already-connected
     * perfetto websocket instead.
     * Throws a FailedDeviceResponseError when the device reports a failure.
     * @param options
     * @public
     */
    public async triggerHeapSnapshot(options: TriggerHeapSnapshotOptions): Promise<RokuHeapSnapshotTrigger> {
        options = { ...this.options, ...options } as TriggerHeapSnapshotOptions;
        this.checkRequiredOptions(options, ['device', 'appId'], RokuDeploy.prototype.triggerHeapSnapshot.name);

        const result = await this.sendEcpRequest({
            device: options.device,
            route: `perfetto/heapgraph/trigger/${encodeURIComponent(options.appId)}`,
            method: 'POST',
            ecpPort: options.ecpPort,
            timeout: options.timeout
        });
        const root = await this.getEcpEnvelope(result, 'perfetto-heapgraph-trigger', 'Could not trigger heap snapshot');

        return {
            timestamp: root.timestamp !== undefined ? Number(root.timestamp) : undefined,
            timestampEnd: root['timestamp-end'] !== undefined ? Number(root['timestamp-end']) : undefined
        };
    }

    /**
     * Deletes any installed dev channel on the target Roku device
     * @param options
     * @public
     */
    public async deleteDevChannel(options?: DeleteDevChannelOptions): Promise<DeleteDevChannelResult> {
        options = { ...this.options, ...options } as DeleteDevChannelOptions;
        this.logger.info('Deleting dev channel...');
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.deleteDevChannel.name);
        this.validatePort(options.packagePort, 'packagePort');
        this.validateTimeout(options.timeout);

        const deviceConfig = this.resolveDevice(options.device);

        const response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            let deleteOptions = await this.generateBaseRequestOptions('plugin_install', deviceConfig, options);
            deleteOptions.formData = {
                mysubmit: 'Delete',
                archive: ''
            };
            return this.doPostRequest(deleteOptions);
        });
        return { rokuMessages: this.getRokuMessagesFromResponseBody(response.body) };
    }

    /**
     * Deletes any installed dev channel, and any installed component libraries on the target Roku device
     * @param options
     * @public
     */
    public async deleteAllSideloadedPlugins(options?: DeleteDevChannelOptions): Promise<DeleteAllSideloadedPluginsResult> {
        options = { ...this.options, ...options } as DeleteDevChannelOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.deleteAllSideloadedPlugins.name);

        const deviceConfig = this.resolveDevice(options.device);

        const response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            let deleteOptions = await this.generateBaseRequestOptions('plugin_install', deviceConfig, options);
            deleteOptions.formData = {
                mysubmit: 'DeleteAll',
                archive: ''
            };
            return this.doPostRequest(deleteOptions);
        });
        return { rokuMessages: this.getRokuMessagesFromResponseBody(response.body) };
    }

    /**
     * Delete the component library with the specified filename from the device
     * @public
     */
    public async deleteComponentLibrary(options?: DeleteComponentLibraryOptions) {
        options = { ...this.options, ...options } as DeleteComponentLibraryOptions;
        this.checkRequiredOptions(options, ['device', 'password', 'fileName'], RokuDeploy.prototype.deleteComponentLibrary.name);

        const deviceConfig = this.resolveDevice(options.device);

        await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            let deleteOptions = await this.generateBaseRequestOptions('plugin_install', deviceConfig, options);
            deleteOptions.formData = {
                mysubmit: 'Delete',
                'app_type': 'dcl',
                fileName: options.fileName
            };
            deleteOptions.qs = { ...deleteOptions.qs, 'dcl_enabled': '1' };
            return this.doPostRequest(deleteOptions);
        });
    }

    /**
     * Delete all component libraries from the device
     * @public
     */
    public async deleteAllComponentLibraries(options: DeleteAllComponentLibrariesOptions) {
        options = { ...this.options, ...options } as DeleteAllComponentLibrariesOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.deleteAllComponentLibraries.name);
        const packages = await this.listSideloadedPlugins(options);
        for (const pkg of packages) {
            if (pkg.appType === 'dcl') {
                await this.deleteComponentLibrary({
                    ...options,
                    fileName: pkg.archiveFileName
                });
            }
        }
    }

    /**
     * Fetch the full list of installed plugins (side-loaded packages) from the device. Useful for finding the
     * file names of installed component libraries or the dev channel.
     * @public
     */
    public async listSideloadedPlugins(options: ListSideloadedPluginsOptions): Promise<RokuPlugin[]> {
        options = { ...this.options, ...options } as ListSideloadedPluginsOptions;
        this.checkRequiredOptions(options, ['device', 'password'], RokuDeploy.prototype.listSideloadedPlugins.name);

        const deviceConfig = this.resolveDevice(options.device);

        const result = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
            let deleteOptions = await this.generateBaseRequestOptions('plugin_install', deviceConfig, options);
            deleteOptions.qs = { ...deleteOptions.qs, 'dcl_enabled': '1' };
            return this.doGetRequest(deleteOptions);
        });
        const packages = this.getPackagesFromResponseBody(result.body);
        return packages;
    }

    /**
     * The config keys that hold a file or folder path. `loadConfigFile` resolves these against the
     * config file's own folder.
     */
    private static readonly configPathKeys: ReadonlyArray<keyof RokuDeployOptions> = [
        'rootDir', 'stagingDir', 'stagingFolderPath', 'outDir', 'rekeySignedPackage', 'screenshotDir'
    ];

    /**
     * Load a `rokudeploy.json` config file (jsonc: comments and trailing commas allowed). Returns the
     * flat config as written, except that relative paths are resolved against the config file's own
     * folder (so the file means the same thing no matter where it is run from); the empty object when
     * the file is absent. `files` globs are left alone, since they are relative to `rootDir`. The library
     * never loads config implicitly — the CLI calls this for every command; library consumers call it explicitly.
     * @public
     */
    public loadConfigFile(options?: LoadConfigFileOptions): RokuDeployOptions {
        const cwd = options?.cwd ?? process.cwd();
        const configPath = options?.configPath ?? path.join(cwd, 'rokudeploy.json');

        let config: RokuDeployOptions = {};
        if (fsExtra.existsSync(configPath)) {
            const configFileText = fsExtra.readFileSync(configPath).toString();
            const parseErrors: ParseError[] = [];
            //empty file (or a bare comment) parses to undefined
            config = parseJsonc(configFileText, parseErrors, {
                allowEmptyContent: true,
                allowTrailingComma: true,
                disallowComments: false
            }) ?? {};
            if (parseErrors.length > 0) {
                throw new Error(`Error parsing "${path.resolve(configPath)}": ` + JSON.stringify(
                    parseErrors.map(x => {
                        return {
                            message: printParseErrorCode(x.error),
                            offset: x.offset,
                            length: x.length
                        };
                    })
                ));
            }
            //paths in the file are relative to the file itself, not to wherever the caller runs from.
            //an empty string means "not set" (the sample ships blank values), so it is left as-is
            const configDir = path.dirname(path.resolve(configPath));
            for (const key of RokuDeploy.configPathKeys) {
                const value = config[key];
                if (typeof value === 'string' && value !== '') {
                    (config[key] as string) = util.standardizePath(
                        path.resolve(configDir, value)
                    );
                }
            }
        }
        return config;
    }

    /**
     * Resolve the `files` array into the concrete list of `{src, dest}` file mappings used to
     * build the staging folder: globs expanded against `rootDir`, each match paired with its
     * destination path inside the package.
     * @public
     */
    public async resolveFilesArray(options: ResolveFilesArrayOptions): Promise<StandardizedFileEntry[]> {
        options = { ...this.options, ...options } as ResolveFilesArrayOptions;
        this.checkRequiredOptions(options, ['rootDir', 'files'], RokuDeploy.prototype.resolveFilesArray.name);
        let rootDir = options.rootDir;
        const files = options.files;

        //if the rootDir isn't absolute, convert it to absolute
        if (path.isAbsolute(rootDir) === false) {
            rootDir = path.resolve(process.cwd(), rootDir);
        }
        const entries = util.normalizeFilesArray(files);
        const srcPathsByIndex = await util.globAllByIndex(
            entries.map(x => {
                return typeof x === 'string' ? x : x.src;
            }),
            rootDir
        );

        /**
         * Result indexed by the dest path
         */
        let result = new Map<string, StandardizedFileEntry>();

        //compute `dest` path for every file
        for (let i = 0; i < srcPathsByIndex.length; i++) {
            const srcPaths = srcPathsByIndex[i];
            const entry = entries[i];
            if (srcPaths) {
                for (let srcPath of srcPaths) {
                    srcPath = util.standardizePath(srcPath);

                    const dest = util.computeFileDestPath(srcPath, entry, rootDir);
                    //the last file with this `dest` will win, so just replace any existing entry with this one.
                    result.set(dest, {
                        src: srcPath,
                        dest: dest
                    });
                }
            }
        }
        return [...result.values()];
    }

    /**
     * Create a socket to one of the device's telnet consoles (for example port 8085 for the BrightScript
     * console). Unlike the standalone `createRokuDeploySocket`, this honors the constructor options and
     * falls back to the constructor's `device`.
     * @public
     */
    public createSocket(options: CreateSocketOptions): RokuDeploySocket {
        options = { ...this.options, ...options } as CreateSocketOptions;
        this.checkRequiredOptions(options, ['device', 'port'], RokuDeploy.prototype.createSocket.name);
        const deviceConfig = this.resolveDevice(options.device);
        return createRokuDeploySocket({ device: deviceConfig, port: options.port });
    }

    /**
     * Given the absolute path to a file, determine its dest path (relative to the package root) per the
     * `files` array, or undefined when no entry matches it (or one negates it).
     * @param skipMatch - assume the file is a match and skip the glob matching
     * @public
     */
    public getDestPath(srcPathAbsolute: string, files: FileEntry[], rootDir: string, skipMatch = false): string {
        return util.getDestPath(srcPathAbsolute, files, rootDir, skipMatch);
    }

    /**
     * Resolve a device config's host through DNS, returning a new config with the host replaced by
     * its ip address (some Rokus reject ECP requests addressed by hostname or mDNS name, so callers
     * use this to pin a config to an ip up front). Only local devices are addressed by host; any
     * other device config (like a Roku Cloud Emulator device) is returned unchanged. A failed
     * lookup throws so the caller decides how to handle an unreachable host.
     * @public
     */
    public async withDnsResolvedHost<T extends DeviceConfig>(device: T): Promise<T> {
        if (device && isLocalDeviceConfig(device)) {
            return { ...device, host: await util.dnsLookup(device.host) };
        }
        return device;
    }

    /**
     * Enhance a raw device-info object into its normalized form: camel-cases the property names and
     * normalizes each value to its native format (booleans, numbers, decoded html entities, etc.).
     * The same enhancement `getDeviceInfo` applies with `{ enhance: true }`, for callers that
     * already have a raw device-info object and don't want another device request.
     * @param deviceInfo the raw device-info object to enhance
     * @public
     */
    public enhanceDeviceInfo(deviceInfo: DeviceInfoRaw): DeviceInfo {
        const result = {} as DeviceInfo;
        // sanitize/normalize values to their native formats, and also convert property names to camelCase
        for (let key in deviceInfo) {
            result[util.camelCase(key)] = this.normalizeDeviceInfoFieldValue(deviceInfo[key]);
        }
        return result;
    }

    /**
     * Throw a MissingRequiredOptionError naming the method and every required option that is still
     * undefined after the instance and per-call options were merged.
     */
    private checkRequiredOptions<T extends Record<string, any>>(options: T, requiredOptions: Array<keyof T>, methodName?: string) {
        const missing = (requiredOptions as string[]).filter(x => options[x] === undefined);
        if (missing.length > 0) {
            const list = `required option${missing.length > 1 ? 's' : ''} ${missing.map(x => `'${x}'`).join(', ')}`;
            throw new MissingRequiredOptionError(
                methodName ? `${methodName}: missing ${list}` : `Missing ${list}`,
                { methodName: methodName, optionName: missing[0], optionNames: missing }
            );
        }
    }

    /**
     * Given a path to a folder, zip up that folder and all of its contents
     * @param srcFolder the folder that should be zipped
     * @param zipFilePath the path to the zip that will be created
     * @param files a files array used to filter the files from `srcFolder`
     */
    private async makeZip(srcFolder: string, zipFilePath: string, files: FileEntry[] = ['**/*'], incrementBuildNumber = false) {
        const filePaths = await this.resolveFilesArray({ files: files, rootDir: srcFolder });

        const zip = new JSZip();
        // Allows us to wait until all are done before we build the zip
        const promises = [];
        for (const file of filePaths) {
            const promise = fsExtra.readFile(file.src).then((data) => {
                const ext = path.extname(file.dest).toLowerCase();
                let compression: 'DEFLATE' | 'STORE' = 'DEFLATE';

                if (ext === '.jpg' || ext === '.png' || ext === '.jpeg') {
                    compression = 'STORE';
                }
                //bump the manifest's build_version in the zipped copy without touching the source file
                const content = incrementBuildNumber && file.dest.toLowerCase() === 'manifest'
                    ? Buffer.from(this.setManifestBuildNumber(data.toString('utf8')), 'utf8')
                    : data;
                zip.file(file.dest.replace(/[\\/]/g, '/'), content as Uint8Array, {
                    compression: compression
                });
            });
            promises.push(promise);
        }
        await Promise.all(promises);

        //ensure the output directory exists
        await fsExtra.ensureDir(
            path.dirname(zipFilePath)
        );
        // level 2 compression seems to be the best balance between speed and file size. Speed matters more since most will be calling squashfs afterwards.
        const content = await zip.generateAsync({ type: 'nodebuffer', compressionOptions: { level: 2 } });
        return fsExtra.writeFile(zipFilePath, content);
    }

    private async generateBaseRequestOptions<T>(requestPath: string, deviceConfig: DeviceConfig, options: BaseRequestOptions, formData = {} as T, defaultTimeout: number = RokuDeploy.timeouts.quick): Promise<RequestOptions> {
        // Merge constructor options with call options
        const mergedOptions = { ...this.options, ...options };
        // Set defaults for request options. A caller-supplied timeout overrides the action's default.
        const packagePort = mergedOptions.packagePort ?? RokuDeploy.defaults.packagePort;
        const timeout = mergedOptions.timeout ?? defaultTimeout;
        const username = mergedOptions.username ?? 'rokudev';

        const { baseUrl, headers } = await this.getInstallerRequestBase(deviceConfig, packagePort);
        let baseRequestOptions = {
            url: `${baseUrl}/${requestPath}`,
            timeout: timeout,
            headers: headers,
            auth: {
                username: username,
                password: mergedOptions.password
            },
            formData: formData
        };
        return baseRequestOptions;
    }

    /**
     * Resolve the request base (base url + headers that must be sent with every request) for reaching a
     * device's installer. Local devices hit the classic port-80 dev installer directly; RCE devices are
     * reached through the instance api's `/sideload` proxy, which forwards to the emulated device's installer.
     *
     * The RCE instance api sits behind a service mesh that authenticates the bearer token via the
     * `X-Authorization` header (rather than the standard `Authorization` header, which is reserved for
     * the installer's own HTTP Digest challenge) - two independent auth layers that can't share the
     * `Authorization` header.
     */
    private async getInstallerRequestBase(deviceConfig: DeviceConfig, packagePort: number): Promise<{ baseUrl: string; headers: Record<string, string> }> {
        if (!isRceDeviceConfig(deviceConfig)) {
            return {
                baseUrl: `http://${deviceConfig.host}:${packagePort}`,
                headers: {}
            };
        }
        const rceToken = this.getRceToken(deviceConfig);
        if (!rceToken) {
            throw new Error('An rceToken is required to reach the installer on an RCE device');
        }
        const instanceUrl = await this.getRceInstanceUrl(deviceConfig);
        return {
            baseUrl: `${instanceUrl}/sideload`,
            headers: this.buildRceAuthHeaders(rceToken)
        };
    }

    /**
     * Resolve the request base (base url + headers that must be sent with every request) for reaching a
     * device's ECP server. Local devices hit the HTTP ECP port directly; RCE devices are reached through
     * the instance's raw `/api/v0/ports/<ecpPort>/http` proxy, which forwards to the emulated device's ECP port
     * and authenticates via the `X-Authorization` bearer header (the same service-mesh auth carrier the
     * installer proxy uses).
     */
    private async getEcpRequestBase(deviceConfig: DeviceConfig, ecpPort: number): Promise<{ baseUrl: string; headers: Record<string, string> }> {
        if (!isRceDeviceConfig(deviceConfig)) {
            let host = this.getHost(deviceConfig);
            //if the host is a DNS name, look up the IP address
            try {
                host = await util.dnsLookup(host);
            } catch (e) {
                //try using the host as-is (it'll probably fail...)
            }
            return {
                baseUrl: `http://${host}:${ecpPort}`,
                headers: {}
            };
        }
        const rceToken = this.getRceToken(deviceConfig);
        if (!rceToken) {
            throw new Error('An rceToken is required to reach ECP on an RCE device');
        }
        const instanceUrl = await this.getRceInstanceUrl(deviceConfig);
        return {
            baseUrl: `${instanceUrl}/api/v0/ports/${ecpPort}/http`,
            headers: this.buildRceAuthHeaders(rceToken)
        };
    }

    /**
     * Centralized function for handling POST http requests
     * @param params
     */
    private async doPostRequest(params: RequestOptions, verify = true) {
        this.logger.info('handling POST request to', params.url);
        this.setUserAgentIfMissing(params);
        const results = await request.post(params);
        if (verify) {
            this.checkRequest(results);
        }
        return results;
    }

    /**
     * Centralized function for handling GET http requests
     * @param params
     */
    private async doGetRequest(params: RequestOptions, verify = true) {
        this.logger.info('handling GET request to', params.url);
        this.setUserAgentIfMissing(params);
        const results = await request.get(params);
        if (verify) {
            this.checkRequest(results);
        }
        return results;
    }

    /**
     * Set the `User-Agent` header if missing from the request params, ensuring it's included in all requests made by roku-deploy
     * @param params
     * @returns
     */
    private setUserAgentIfMissing(params: RequestOptions) {
        if (!params) {
            params = {} as RequestOptions;
        }
        if (!params.headers) {
            params.headers = {};
        }
        if (!params.headers['User-Agent']) {
            params.headers['User-Agent'] = this.getUserAgent();
        }
        return params;
    }

    /**
     * Get the user-agent string used for HTTP requests sent by this package
     * @returns
     */
    private getUserAgent() {
        try {
            if (this._packageVersion === undefined) {
                this._packageVersion = fsExtra.readJsonSync(`${__dirname}/../package.json`).version;
            }
        } catch (e) {
            this._packageVersion = null;
        }
        return `roku-deploy/${this._packageVersion ?? 'unknown'}`;
    }

    private checkRequest(results: HttpResponse) {
        if (!results || typeof results.body !== 'string') {
            throw new UnparsableDeviceResponseError('Invalid response', {
                httpDetails: extractHttpDetails(results)
            });
        }

        const host = results.request?.host;
        const httpDetails = extractHttpDetails(results);

        if (results.statusCode === 401) {
            throw new UnauthorizedDeviceResponseError(
                `Unauthorized. Please verify credentials for host '${host}'`,
                {
                    httpDetails: httpDetails
                }
            );
        }

        let rokuMessages = this.getRokuMessagesFromResponseBody(results.body);

        if (rokuMessages.errors.length > 0) {
            throw new FailedDeviceResponseError(rokuMessages.errors[0], {
                httpDetails: httpDetails,
                rokuMessages: rokuMessages
            });
        }

        if (results.statusCode !== 200) {
            throw new InvalidDeviceResponseCodeError(
                'Invalid response code: ' + results.statusCode,
                {
                    httpDetails: httpDetails,
                    rokuMessages: rokuMessages
                }
            );
        }
    }

    private async downloadFile(requestParams: any, filePath: string) {
        let writeStream: WriteStream;
        await fsExtra.ensureFile(filePath);
        try {
            return await new Promise<string>((resolve, reject) => {
                writeStream = fsExtra.createWriteStream(filePath, {
                    flags: 'w'
                });
                if (!writeStream) {
                    reject(new Error(`Unable to create write stream for "${filePath}"`));
                    return;
                }
                //when the file has finished writing to disk, we can finally resolve and say we're done
                writeStream.on('finish', () => {
                    resolve(filePath);
                });
                //if anything does wrong with the write stream, reject the promise
                writeStream.on('error', (error) => {
                    reject(error);
                });

                request.getStream(requestParams).on('error', (err) => {
                    reject(err);
                }).on('response', (response) => {
                    if (response.statusCode !== 200) {
                        return reject(new Error('Invalid response code: ' + response.statusCode));
                    }
                }).pipe(writeStream);
            });
        } finally {
            await this.closeStream(writeStream);
        }
    }

    /**
     * Close a file stream and wait for its file handle to actually be released. `close()` is async (it waits for a pending
     * `open` first), so not waiting leaves an `open` in flight that can fail later as an uncaught error, or keep the file
     * locked so Windows can't move or delete it. Never throws: a missing stream, a failed open/close, or a `close()` that
     * throws all count as released.
     */
    private closeStream(stream: { close: (callback?: (err?: Error) => void) => void; on?: (event: 'error', listener: (err: Error) => void) => unknown } | undefined): Promise<void> {
        return new Promise<void>((resolve) => {
            if (!stream) {
                resolve();
                return;
            }
            try {
                //we're discarding the stream, so a late error (e.g. its pending `open` failing) is irrelevant. Without a
                //listener it would be thrown as an uncaught error (a WriteStream's `close(callback)` doesn't add one)
                stream.on?.('error', () => { });
                //the callback runs once the stream is closed, also when it was already closed or its open/close failed
                stream.close(() => resolve());
            } catch (e) {
                this.logger.warn('Error closing stream', e);
                resolve();
            }
        });
    }

    private downloadToBuffer(requestParams: any): Promise<Buffer> {
        return new Promise<Buffer>((resolve, reject) => {
            const chunks: Buffer[] = [];
            request.getStream(requestParams)
                .on('error', (err) => {
                    reject(err);
                })
                .on('response', (response) => {
                    if (response.statusCode !== 200) {
                        return reject(new Error('Invalid response code: ' + response.statusCode));
                    }
                })
                .on('data', (chunk: Buffer) => {
                    chunks.push(chunk);
                })
                .on('end', () => {
                    resolve(Buffer.concat(chunks));
                });
        });
    }

    /**
     * Resolve the effective RCE token for a device config: the config's own rceToken when present,
     * otherwise the constructor-supplied default rceToken.
     */
    private getRceToken(deviceConfig: RceDeviceConfig): string | undefined {
        return deviceConfig.rceToken ?? this.options.rceToken;
    }

    /**
     * Build the headers that authenticate a request to the RCE instance api's service mesh. The bearer
     * token rides the `X-Authorization` header so the standard `Authorization` header stays free for
     * whatever the proxied device endpoint itself requires (the installer's HTTP Digest, for example).
     */
    private buildRceAuthHeaders(rceToken: string): Record<string, string> {
        return { 'X-Authorization': `Bearer ${rceToken}` };
    }

    /**
     * Resolve (and memoize) the live instance API URL for an RCE device config. Resolutions are
     * cached by the device's identifying fields so repeated calls for the same logical device -
     * even across separately-resolved `DeviceConfig` objects - reuse the memoized instance url.
     */
    private getRceInstanceUrl(deviceConfig: RceDeviceConfig): Promise<string> {
        const cacheKey = this.getRceInstanceUrlCacheKey(deviceConfig);
        let instanceUrlPromise = this.rceInstanceUrlsByCacheKey.get(cacheKey);
        if (instanceUrlPromise === undefined) {
            instanceUrlPromise = this.resolveRceInstanceUrl(deviceConfig);
            this.rceInstanceUrlsByCacheKey.set(cacheKey, instanceUrlPromise);
            //only successful resolutions stay cached; a failure must not poison every later request
            instanceUrlPromise.catch(() => this.rceInstanceUrlsByCacheKey.delete(cacheKey));
        }
        return instanceUrlPromise;
    }

    /**
     * Resolve the live instance API URL for an RCE device config: an instanceUrl-addressed config is
     * used directly, an id- or esn-addressed config is resolved through the RCE management api using
     * the effective token.
     */
    private async resolveRceInstanceUrl(deviceConfig: RceDeviceConfig): Promise<string> {
        if (isRceDeviceConfigByUrl(deviceConfig)) {
            return deviceConfig.instanceUrl.replace(/\/+$/, '');
        }
        const rceToken = this.getRceToken(deviceConfig);
        if (!rceToken) {
            throw new Error('An rceToken is required to resolve an RCE device by id or esn');
        }
        return this.createRceManagementClient(rceToken).getInstanceUrl({ device: deviceConfig });
    }

    /**
     * Create the management client used to resolve an id- or esn-addressed RCE device to its running
     * instance URL. Split out so tests can supply a fake.
     */
    private createRceManagementClient(rceToken: string): RceManagementClient {
        return new RceManagementClient({ token: rceToken });
    }

    /**
     * Build a stable cache key for an RCE device config from its identifying field (whichever of
     * `instanceUrl`, `id`, or `esn` is present) plus its effective token, so a differently-tokened
     * config for the same identifier does not reuse another config's cached instance url.
     */
    private getRceInstanceUrlCacheKey(deviceConfig: RceDeviceConfig): string {
        const token = this.getRceToken(deviceConfig) ?? '';
        if (isRceDeviceConfigByUrl(deviceConfig)) {
            return `instanceUrl:${deviceConfig.instanceUrl}:${token}`;
        }
        if (isRceDeviceConfigById(deviceConfig)) {
            return `id:${deviceConfig.id}:${token}`;
        }
        return `esn:${deviceConfig.esn}:${token}`;
    }

    /**
     * Run an operation that reaches a device through its (possibly cached) RCE instance url,
     * retrying once when the cache turns out to be stale. The retry only triggers when the url the
     * operation used came from the cache AND the failure is a mesh-generated 404 (see
     * isRceInstanceGoneError); then the cache entry is evicted and re-resolved through the
     * management api, and the operation is rerun only when that fresh url is actually different
     * (the instance moved). A network-level failure (see isRceInstanceUnreachableError) busts the
     * cached url so the next call re-resolves, but is rethrown without a retry - it does not prove
     * the instance moved. Everything else - application-level failures, a failure against a
     * freshly-resolved url, a local device - is rethrown unchanged, so a request is never
     * double-sent to a live instance.
     */
    private async withRceInstanceUrlRetry<T>(deviceConfig: DeviceConfig, run: () => Promise<T>): Promise<T> {
        if (!isRceDeviceConfig(deviceConfig)) {
            return run();
        }
        const cacheKey = this.getRceInstanceUrlCacheKey(deviceConfig);
        const cachedPromise = this.rceInstanceUrlsByCacheKey.get(cacheKey);
        try {
            return await run();
        } catch (error) {
            const instanceGone = this.isRceInstanceGoneError(error);
            //only an instance-not-there failure against a cached url touches the cache; a cache
            //miss means run() already used a freshly-resolved url
            if (cachedPromise === undefined || (!instanceGone && !this.isRceInstanceUnreachableError(error))) {
                throw error;
            }
            //bust the cached url, but only if our entry is still the current one (a concurrent
            //caller may have refreshed it already)
            if (this.rceInstanceUrlsByCacheKey.get(cacheKey) === cachedPromise) {
                this.rceInstanceUrlsByCacheKey.delete(cacheKey);
            }
            //a network-level failure busts the cache for the next call but is not retried here
            if (!instanceGone) {
                throw error;
            }
            const staleUrl = await cachedPromise.catch(() => undefined);
            const freshUrl = await this.getRceInstanceUrl(deviceConfig);
            //the instance did not move, so the original failure stands
            if (freshUrl === staleUrl) {
                throw error;
            }
            //run() re-reads through getRceInstanceUrl, so it picks up the fresh url
            return run();
        }
    }

    /**
     * Whether an error says the request never reached a live endpoint at all (either the raw
     * network error, or one of roku-deploy's wrapper errors carrying it as its cause). These bust
     * the cached instance url so the next call re-resolves, but do not prove the instance moved,
     * so they never trigger an in-call retry.
     */
    private isRceInstanceUnreachableError(error: unknown): boolean {
        for (const candidate of [error, (error as RokuDeployError)?.cause]) {
            const networkErrorCode = (candidate as NodeJS.ErrnoException)?.code;
            if (typeof networkErrorCode === 'string' && RokuDeploy.rceInstanceUnreachableNetworkErrorCodes.has(networkErrorCode)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Whether a response from an instance url says the instance itself is not there. The mesh
     * answers a dead instance path with a bare 404 it generated itself, distinguishable from a 404
     * a live instance produced (an unknown ECP route, for example) by the absence of the
     * `x-envoy-upstream-service-time` header the mesh stamps on every response it actually
     * forwarded to an instance.
     */
    private isRceInstanceGoneResponse(statusCode: number | undefined, headers: Record<string, unknown> | undefined): boolean {
        return statusCode === 404 && headers?.['x-envoy-upstream-service-time'] === undefined;
    }

    /**
     * Whether an error thrown while talking to an RCE instance url explicitly indicates the
     * instance itself is not there, as opposed to an application-level failure (bad credentials, a
     * rejected route) that a live instance produced.
     */
    private isRceInstanceGoneError(error: unknown): boolean {
        if (error instanceof DeviceError) {
            const response = error.details?.httpDetails?.response;
            return this.isRceInstanceGoneResponse(response?.statusCode, response?.headers);
        }
        return false;
    }

    /**
     * Parse an ECP XML response body into a plain object (xml2js, `explicitArray: false`). An empty
     * or non-XML body (commands like keypress return none; a proxy error page is not XML) yields
     * undefined so the caller can inspect the status and raw body instead; a body that looks like
     * XML but cannot be parsed throws.
     */
    private async parseEcpXml(result: EcpResult): Promise<Record<string, any> | undefined> {
        const body = result.body;
        if (typeof body !== 'string' || !body.trim().startsWith('<')) {
            return undefined;
        }
        try {
            const parsedContent = await xml2js.parseStringPromise(body, {
                explicitArray: false
            });
            // clone the data onto an object because xml2js somehow makes this object not an object???
            return { ...parsedContent };
        } catch (e) {
            throw new UnparsableDeviceResponseError('Could not parse ECP response', {
                httpDetails: this.buildEcpHttpDetails(result)
            }, e instanceof Error ? e : undefined);
        }
    }

    /**
     * Send a single key event (keypress/keydown/keyup) to a device.
     *
     * For an RCE device the instance-api key-input route (`/api/v0/input/<action>/<key>`) is tried
     * first: unlike the raw ECP port proxy the generic sendEcpRequest() transport uses, it keeps working when
     * the device is in limited ECP mode (which 403s every raw-proxy key press). Any failure - a
     * non-2xx response (verify throws), or a future rename of that path - falls through to the
     * normal sendEcpRequest() transport below, so RCE devices in normal mode and LAN devices are unaffected.
     */
    private async sendKeyEvent(options: SendKeyEventOptions) {
        options = { ...this.options, ...options };
        this.logger.info('Sending key event:', options.key);
        this.checkRequiredOptions(options, ['device', 'key'], RokuDeploy.prototype.sendKeyEvent.name);

        const deviceConfig = this.resolveDevice(options.device);
        if (isRceDeviceConfig(deviceConfig)) {
            try {
                const rceToken = this.getRceToken(deviceConfig);
                if (!rceToken) {
                    throw new Error('An rceToken is required to reach ECP on an RCE device');
                }
                const canonicalKey = this.toCanonicalRemoteKey(options.key);
                const response = await this.withRceInstanceUrlRetry(deviceConfig, async () => {
                    const instanceUrl = await this.getRceInstanceUrl(deviceConfig);
                    const url = `${instanceUrl}/api/v0/input/${options.action}/${encodeURIComponent(canonicalKey)}`;
                    return this.doPostRequest({ url: url, timeout: options.timeout ?? RokuDeploy.timeouts.quick, headers: this.buildRceAuthHeaders(rceToken) }, true);
                });
                return {
                    status: response?.statusCode,
                    body: response?.body
                } as EcpResult;
            } catch (e) {
                this.logger.warn('RCE instance-api key route failed; falling back to the ECP port proxy', (e as Error)?.message ?? '');
            }
        }

        return this.sendEcpRequest({
            device: options.device,
            route: `${options.action}/${encodeURIComponent(options.key)}`,
            method: 'POST',
            ecpPort: options.ecpPort,
            timeout: options.timeout ?? RokuDeploy.timeouts.quick
        });
    }

    /**
     * Normalize a key name to its canonical `RemoteKey` casing for the RCE instance-api key-input
     * route, which rejects a wrong-case key with a 422 (the raw ECP proxy and LAN ECP accept any
     * case). A key that matches a `RemoteKey` value case-insensitively is returned in that canonical
     * casing; a literal-text key (`lit_<char>`) becomes `Lit_<char>`; anything else is passed
     * through unchanged (there is no enforced key list, so an unknown key is sent as-is and simply
     * falls back to the raw proxy if the route rejects it).
     */
    private toCanonicalRemoteKey(key: string): string {
        if (/^lit_/i.test(key)) {
            return `Lit_${key.slice(4)}`;
        }
        return Object.values(RemoteKey).find((candidate) => candidate.toLowerCase() === key.toLowerCase()) ?? key;
    }

    /**
     * Build the deep-link query string (contentId, mediaType, and any additional params) for a local `launch/{appId}` request.
     * @param options
     */
    private buildLaunchQueryString(options: LaunchAppOptions): string {
        const queryParams: Record<string, string> = { ...options.params };
        if (options.contentId !== undefined) {
            queryParams.contentId = options.contentId;
        }
        if (options.mediaType !== undefined) {
            queryParams.mediaType = options.mediaType;
        }
        const queryEntries = Object.entries(queryParams);
        if (queryEntries.length === 0) {
            return '';
        }
        const serializedParams = queryEntries.map(([paramName, paramValue]) => `${encodeURIComponent(paramName)}=${encodeURIComponent(paramValue)}`).join('&');
        return `?${serializedParams}`;
    }

    /**
     * Throw for a non-2xx ECP response, carrying any plain-text device explanation in the message
     * (for example `ECP command not allowed in Limited mode.`). Used by ECP wrappers whose success
     * responses have no `<status>` envelope to inspect instead.
     */
    private assertEcpStatusOk(result: EcpResult): void {
        if (result.status !== undefined && result.status >= 200 && result.status < 300) {
            return;
        }
        const bodyText = typeof result.body === 'string' ? result.body.trim() : '';
        throw new InvalidDeviceResponseCodeError(`Invalid response code: ${result.status ?? 'unknown'}${bodyText ? `: ${bodyText}` : ''}`, {
            httpDetails: this.buildEcpHttpDetails(result)
        });
    }

    /**
     * Build the HttpDetails carried by ECP wrapper errors from what `sendEcpRequest()` retains:
     * the status code and body.
     */
    private buildEcpHttpDetails(result: EcpResult): HttpDetails {
        return {
            response: {
                statusCode: result.status,
                body: result.body
            }
        };
    }

    /**
     * Parse a single `<app>` element from a `query/apps` or `query/active-app` response. With
     * `explicitArray: false`, an app node with attributes and a title is `{ _: 'Title', $: { id, type, subtype, version } }`;
     * an attribute-less app node (for example the home screen) collapses to a plain string.
     * @param appElement
     */
    private parseEcpAppElement(appElement: any): RokuActiveApp {
        if (appElement === undefined || appElement === null) {
            return {};
        }
        if (typeof appElement === 'string') {
            return { title: appElement };
        }
        const attributes = appElement.$ ?? {};
        return {
            id: attributes.id,
            title: appElement._,
            type: attributes.type,
            subtype: attributes.subtype,
            version: attributes.version
        };
    }

    /**
     * Unwrap a standard ECP response envelope: return the root element of the parsed body. Throws
     * FailedDeviceResponseError on a non-OK `<status>` (which ECP reports with a 202 rather than an
     * error status code) and UnparsableDeviceResponseError when the root element is missing.
     */
    private async getEcpEnvelope(result: EcpResult, rootKey: string, failureMessage: string): Promise<Record<string, any>> {
        const root = (await this.parseEcpXml(result))?.[rootKey];
        if (!root) {
            //a non-xml ECP response is usually the device explaining itself in plain text (for
            //example `ECP command not allowed in Limited mode.`), so carry that text in the error
            const bodyText = typeof result.body === 'string' ? result.body.trim() : '';
            throw new UnparsableDeviceResponseError(bodyText ? `${failureMessage}: ${bodyText}` : failureMessage, {
                httpDetails: this.buildEcpHttpDetails(result)
            });
        }
        if (typeof root.status === 'string' && root.status.toLowerCase() !== 'ok') {
            throw new FailedDeviceResponseError(`${failureMessage}: ${root.error ?? 'Unknown error'}`, {
                httpDetails: this.buildEcpHttpDetails(result)
            });
        }
        return root;
    }

    /**
     * Normalize an xml2js `explicitArray: false` node that may be a single element, an array of
     * elements, or absent, into an array.
     */
    private toArray(node: any): any[] {
        if (node === undefined || node === null) {
            return [];
        }
        return Array.isArray(node) ? node : [node];
    }

    /**
     * Does the response look like a compile error
     */
    private isCompileError(responseHtml: string) {
        return !!/install\sfailure:\scompilation\sfailed/i.exec(responseHtml);
    }

    /**
     * Does the text look like the device's "corrupt/invalid zip" install failure? The Roku firmware
     * returns this when a sideloaded zip can't be unzipped - most commonly because the zip is below the
     * minimum installable size (see MINIMUM_INSTALLABLE_ZIP_SIZE).
     */
    private isCorruptZipError(text: string) {
        //device text (firmware 15.x): "Install Failure: Unzip failed. Invalid or corrupt zip archive.  Unloading."
        return !!/invalid\s+or\s+corrupt\s+zip/i.exec(text);
    }

    /**
     * When a sideload fails with a "corrupt zip" error, check whether the zip is simply too small for the
     * firmware to accept. If so, return a helpful hint to append to the error; otherwise return ''.
     */
    private getUndersizedZipHint(zipFilePath: string) {
        let size: number;
        try {
            size = fsExtra.statSync(zipFilePath).size;
        } catch {
            return '';
        }
        if (size < RokuDeploy.MINIMUM_INSTALLABLE_ZIP_SIZE) {
            return ` The supplied zip is ${size} bytes, and zips smaller than ${RokuDeploy.MINIMUM_INSTALLABLE_ZIP_SIZE} bytes often cause this.`;
        }
        return '';
    }

    /**
     * Does the response look like a compile error
     */
    private isUpdateCheckRequiredResponse(responseHtml: string) {
        return !!/["']\s*Failed\s*to\s*check\s*for\s*software\s*update\s*["']/i.exec(responseHtml);
    }

    /**
     * Checks to see if the exception is due to the device needing to check for updates
     */
    private isUpdateRequiredError(e: any): boolean {
        // Check for 577 status code in the new error format (details.httpDetails.response.statusCode)
        const statusCode = e.details?.httpDetails?.response?.statusCode;
        const body = e.details?.httpDetails?.response?.body;
        return statusCode === 577 || (typeof body === 'string' && this.isUpdateCheckRequiredResponse(body));
    }

    private getRokuMessagesFromResponseBody(body: string): RokuMessages {
        const result = {
            errors: [] as string[],
            infos: [] as string[],
            successes: [] as string[]
        };
        let errorRegex = /Shell\.create\('Roku\.Message'\)\.trigger\('[\w\s]+',\s+'(\w+)'\)\.trigger\('[\w\s]+',\s+'(.*?)'\)/igm;
        let match: RegExpExecArray;

        while ((match = errorRegex.exec(body))) {
            let [, messageType, message] = match;
            switch (messageType.toLowerCase()) {
                case RokuMessageType.error:
                    if (!result.errors.includes(message)) {
                        result.errors.push(message);
                    }
                    break;

                case RokuMessageType.info:
                    if (!result.infos.includes(message)) {
                        result.infos.push(message);
                    }
                    break;

                case RokuMessageType.success:
                    if (!result.successes.includes(message)) {
                        result.successes.push(message);
                    }
                    break;

                default:
                    break;
            }
        }

        let jsonParseRegex = /JSON\.parse\(('.+')\);/igm;
        let jsonMatch: RegExpExecArray;

        while ((jsonMatch = jsonParseRegex.exec(body))) {
            let [, jsonString] = jsonMatch;
            let jsonObject = parseJsonc(jsonString);
            if (typeof jsonObject === 'object' && !Array.isArray(jsonObject) && jsonObject !== null) {
                let messages = jsonObject.messages;

                if (!Array.isArray(messages)) {
                    continue;
                }

                for (let messageObject of messages) {
                    // Try to duck type the object to make sure it is some form of message to be displayed
                    if (typeof messageObject.type === 'string' && messageObject.text_type === 'text' && typeof messageObject.text === 'string') {
                        const messageType: string = messageObject.type;
                        const text: string = messageObject.text;
                        switch (messageType.toLowerCase()) {
                            case RokuMessageType.error:
                                if (!result.errors.includes(text)) {
                                    result.errors.push(text);
                                }
                                break;

                            case RokuMessageType.info:
                                if (!result.infos.includes(text)) {
                                    result.infos.push(text);
                                }
                                break;

                            case RokuMessageType.success:
                                if (!result.successes.includes(text)) {
                                    result.successes.push(text);
                                }

                                break;

                            default:
                                break;
                        }
                    }
                }
            }

        }

        return result;
    }

    /**
     * Parse out the list of packages that are currently installed on the device by looking for the JSON in the response body
     * @param body
     * @returns
     */
    private getPackagesFromResponseBody(body: string): RokuPlugin[] {
        let jsonParseRegex = /JSON\.parse\(('.+')\);/igm;
        let jsonMatch: RegExpExecArray;

        while ((jsonMatch = jsonParseRegex.exec(body))) {
            let [, jsonString] = jsonMatch;
            let jsonObject = parseJsonc(jsonString);
            if (typeof jsonObject === 'object' && !Array.isArray(jsonObject) && jsonObject !== null) {
                let packages = jsonObject.packages;

                if (!Array.isArray(packages)) {
                    continue;
                }
                return packages;
            }
        }
        return [];
    }

    /**
     * Resolve a DeviceOption to a concrete DeviceConfig: validate the inline config and return it.
     */
    private resolveDevice(device: DeviceOption): DeviceConfig {
        validateDeviceConfig(device);
        return device;
    }

    /**
     * Get the host from a resolved DeviceConfig. Throws if it's an RCE device.
     */
    private getHost(deviceConfig: DeviceConfig): string {
        if (isRceDeviceConfig(deviceConfig)) {
            throw new Error('RCE devices are not yet supported');
        }
        return deviceConfig.host;
    }

    /**
     * Validate that a port number is a valid integer between 1 and 65535
     */
    private validatePort(value: unknown, name: string): void {
        if (value === undefined) {
            return; // Optional ports use defaults
        }
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
            throw new InvalidOptionError(
                `Invalid ${name}: must be an integer between 1 and 65535, received '${value}'`,
                { optionName: name, providedValue: value }
            );
        }
    }

    /**
     * Validate that a timeout is a positive integer
     */
    private validateTimeout(value: unknown): void {
        if (value === undefined) {
            return; // Optional timeout uses default
        }
        if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
            throw new InvalidOptionError(
                `Invalid timeout: must be a positive integer in milliseconds, received '${value}'`,
                { optionName: 'timeout', providedValue: value }
            );
        }
    }

    /**
     * Validate that a value is one of the allowed enum values
     */
    private validateEnum<T>(value: unknown, name: string, allowedValues: readonly T[]): void {
        if (value === undefined || value === null) {
            return; // Optional enums are allowed, null means "don't include"
        }
        if (!allowedValues.includes(value as T)) {
            throw new InvalidOptionError(
                `Invalid ${name}: must be one of ${allowedValues.map(v => `'${v}'`).join(', ')}, received '${value}'`,
                { optionName: name, providedValue: value }
            );
        }
    }

    /**
     * Normalize a deviceInfo field value. This includes things like converting boolean strings to booleans, number strings to numbers,
     * decoding HtmlEntities, etc.
     * @param deviceInfo
     */
    private normalizeDeviceInfoFieldValue(value: any) {
        if (typeof value !== 'string') {
            return value;
        }
        let num: number;
        if (value === 'true') {
            return true;
        } else if (value === 'false') {
            return false;
        } else if (value.trim() !== '' && !isNaN(num = Number(value))) {
            return num;
        } else {
            return util.decodeHtmlEntities(value);
        }
    }

    /**
     * Rewrite a manifest's build_version to a fresh yymmddHHMM timestamp, matching the legacy
     * incrementBuildNumber behavior, and return the updated manifest text.
     */
    private setManifestBuildNumber(manifestContents: string): string {
        const timestamp = formatTimestampForPackage();
        if (/^[ \t]*build_version[ \t]*=.*$/m.test(manifestContents)) {
            return manifestContents.replace(/^([ \t]*build_version[ \t]*=).*$/m, `$1${timestamp}`);
        }
        return `${manifestContents.replace(/\s*$/, '')}\nbuild_version=${timestamp}\n`;
    }

    /**
     * Read the staged manifest, bump its build_version, and write it back in place.
     */
    private async incrementManifestBuildNumber(manifestPath: string): Promise<void> {
        const contents = await fsExtra.readFile(manifestPath, 'utf-8');
        await fsExtra.writeFile(manifestPath, this.setManifestBuildNumber(contents));
    }

    private async parseManifest(manifestPath: string): Promise<ManifestData> {
        if (!await fsExtra.pathExists(manifestPath)) {
            throw new Error(manifestPath + ' does not exist');
        }

        let manifestContents = await fsExtra.readFile(manifestPath, 'utf-8');
        return this.parseManifestFromString(manifestContents);
    }

    private parseManifestFromString(manifestContents: string): ManifestData {
        let manifestLines = manifestContents.split('\n');
        let manifestData: ManifestData = {};
        manifestData.keyIndexes = {};
        manifestData.lineCount = manifestLines.length;
        manifestLines.forEach((line, index) => {
            //anchored to match how Roku reads the manifest: `#` lines are comments, and the key must start the line (Roku doesn't trim leading whitespace)
            //`\r?` so CRLF manifests still parse (`.` never matches `\r`)
            let match = /^(\w+)=(.*?)\r?$/.exec(line);
            if (match) {
                let key = match[1];
                manifestData[key] = match[2];
                manifestData.keyIndexes[key] = index;
            }
        });

        return manifestData;
    }
}

/**
 * @internal
 */
export interface ManifestData {
    [key: string]: any;
    keyIndexes?: Record<string, number>;
    lineCount?: number;
}

/**
 * @public
 */
export interface StandardizedFileEntry {
    /**
     * The full path to the source file
     */
    src: string;
    /**
     * The path relative to the root of the pkg to where the file should be placed
     */
    dest: string;
}

/**
 * @public
 */
export interface RokuMessages {
    errors: string[];
    infos: string[];
    successes: string[];
}

/**
 * @public
 */
export interface RokuPlugin {
    appType: 'channel' | 'dcl';
    archiveFileName: string;
    fileType: string;
    id: number;
    location: string;
    md5: string;
    pkgPath: string;
    size: string;
}
/**
 * @public
 */
export type ListSideloadedPluginsOptions = BaseRequestOptions;

enum RokuMessageType {
    success = 'success',
    info = 'info',
    error = 'error'
}

/**
 * @public
 */
export const DefaultFiles = [
    'source/**/*.*',
    'components/**/*.*',
    'images/**/*.*',
    'locale/**/*',
    'fonts/**/*',
    'manifest',
    '!node_modules',
    '!**/*.{md,DS_Store,db}'
];


/**
 * @public
 */
export interface CaptureScreenshotOptions extends BaseRequestOptions {
    /**
     * When provided, saves the screenshot to disk in addition to returning the buffer.
     * - If a string path, saves to that exact location
     * - If `true`, saves to the default location (screenshotDir or OS temp directory)
     */
    out?: string | true;

    /**
     * The current working directory to use for relative paths
     */
    cwd?: string;

    /**
     * The directory where screenshots should be saved when `out` is `true`.
     * Defaults to `<os temp>/roku-deploy/screenshots`, or `~/.roku-deploy/screenshots` if that isn't writable.
     */
    screenshotDir?: string;

    /**
     * When false (default), the filename is used exactly as provided by the user.
     * When true, the extension is automatically handled:
     *   - If the user's filename ends with the device's extension, use it as-is
     *   - If the user's filename ends with .png or .jpg but doesn't match the device's format, swap the extension
     *   - Otherwise, append the device's extension to the filename
     * @default false
     */
    autoExtension?: boolean;
}

/**
 * @public
 */
export interface CaptureScreenshotResult {
    /**
     * The screenshot image data
     */
    buffer: Buffer;
    /**
     * The image format of the buffer, as reported by the device
     */
    format: 'jpg' | 'png';
    /**
     * The file path where the screenshot was saved (only present when `out` option was provided)
     */
    filePath?: string;
}

/**
 * @public
 */
export interface GetDeviceInfoOptions extends BaseEcpOptions {
    /**
     * Should the device-info be enhanced by camel-casing the property names and converting boolean strings to booleans and number strings to numbers?
     * @default false
     */
    enhance?: boolean;
}

/**
 * @public
 */
export type GetAppsOptions = BaseEcpOptions;

/**
 * @public
 */
export type GetActiveAppOptions = BaseEcpOptions;

/**
 * @public
 */
export interface ValidateDeveloperPasswordOptions {
    /** The target device as an inline device config. */
    device: DeviceOption;


    /** The developer password to check */
    password: string;

    /** Defaults to `'rokudev'` */
    username?: string;

    /** Defaults to `80` (the developer web-server port) */
    port?: number;

    /** Defaults to `3000` (milliseconds per HTTP round-trip) */
    timeout?: number;
}

/**
 * The remote-control keys a Roku understands, in the canonical casing the device expects. Not an
 * enforced list — key options also accept raw strings (e.g. a `Lit_<char>` literal).
 * @public
 */
export enum RemoteKey {
    Back = 'Back',
    Backspace = 'Backspace',
    ChannelDown = 'ChannelDown',
    ChannelUp = 'ChannelUp',
    Down = 'Down',
    Enter = 'Enter',
    FindRemote = 'FindRemote',
    Fwd = 'Fwd',
    Guide = 'Guide',
    Home = 'Home',
    Info = 'Info',
    InputAV1 = 'InputAV1',
    InputHDMI1 = 'InputHDMI1',
    InputHDMI2 = 'InputHDMI2',
    InputHDMI3 = 'InputHDMI3',
    InputHDMI4 = 'InputHDMI4',
    InputTuner = 'InputTuner',
    InstantReplay = 'InstantReplay',
    Left = 'Left',
    Play = 'Play',
    Power = 'Power',
    PowerOff = 'PowerOff',
    PowerOn = 'PowerOn',
    Rev = 'Rev',
    Right = 'Right',
    Search = 'Search',
    Select = 'Select',
    Up = 'Up',
    VolumeDown = 'VolumeDown',
    VolumeMute = 'VolumeMute',
    VolumeUp = 'VolumeUp'
}

/**
 * @public
 */
export type RemoteKeyText = keyof typeof RemoteKey;

/**
 * @internal
 */
export interface SendKeyEventOptions extends BaseEcpOptions {
    action?: 'keydown' | 'keypress' | 'keyup';
    //internal transport type: the public key methods enforce RemoteKeyText, but sendText feeds
    //`lit_<char>` literals through here and callers pass canonical keys, so this stays permissive
    // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
    key: RemoteKeyText | string;
}

/**
 * @public
 */
export interface KeyUpOptions extends BaseEcpOptions {
    // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
    key: RemoteKeyText | string;
}

/**
 * @public
 */
export interface KeyDownOptions extends BaseEcpOptions {
    // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
    key: RemoteKeyText | string;
}

/**
 * @public
 */
export interface KeyPressOptions extends BaseEcpOptions {
    // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
    key: RemoteKeyText | string;
}

/**
 * @public
 */
export interface SendTextOptions extends BaseEcpOptions {
    text: string;
}

/**
 * @public
 */
export interface SendKeySequenceOptions extends BaseEcpOptions {
    /** The remote keys to press, in order. */
    keys: RemoteKeyText[];
    /**
     * The pause between consecutive key presses, in milliseconds, so on-screen navigation keeps up
     * with the input. Defaults to 250.
     */
    keyDelay?: number;
}

/**
 * @public
 */
export type CloseChannelOptions = BaseEcpOptions;

/**
 * @public
 */
export interface LaunchAppOptions extends BaseEcpOptions {
    /** The channel id to launch (for example 'dev' for the sideloaded dev channel). */
    appId: string;
    /** An optional deep-link content id, forwarded as the `contentId` query param on the local ECP request. */
    contentId?: string;
    /** An optional deep-link media type, forwarded as the `mediaType` query param on the local ECP request. */
    mediaType?: string;
    /** Additional deep-link params, forwarded as-is as query params on the local ECP request. */
    params?: Record<string, string>;
}

/**
 * @public
 */
export interface ExitAppOptions extends BaseEcpOptions {
    /** The channel id to exit (for example 'dev' for the sideloaded dev channel). */
    appId: string;
    /**
     * When true, appends `/true` to the local ECP request, matching `exit-app/{appId}/true`.
     * Has no effect on RCE devices, since the ECP2 'exit-app' verb has no force concept.
     */
    force?: boolean;
}

/**
 * @public
 */
export interface ResolveFilesArrayOptions {
    files: FileEntry[];
    rootDir: string;
}

/**
 * @public
 */
export interface StageOptions {
    rootDir?: string;
    files?: FileEntry[];
    /**
     * The output directory where staged files will be placed
     */
    out?: string;
    /** When true, rewrite the staged manifest's build_version to a yymmddHHMM timestamp */
    incrementBuildNumber?: boolean;
    cwd?: string;
}

/**
 * @public
 */
export interface ZipOptions {
    /**
     * The directory containing the files to be zipped
     */
    dir: string;
    /**
     * An optional array of file patterns to include in the zip.
     * If not provided, defaults to all files (`**\/*`).
     */
    files?: FileEntry[];
    /**
     * The output zip file path (e.g., './out/roku-deploy.zip')
     */
    out?: string;
    /** When true, rewrite the zipped manifest's build_version to a yymmddHHMM timestamp (the source file is left untouched) */
    incrementBuildNumber?: boolean;
    cwd?: string;
}

/** @public */
export type BaseSideloadOptions = BaseRequestOptions & BaseEcpOptions & {
    appType?: 'channel' | 'dcl';
    close?: boolean;
    remoteDebug?: boolean;
    remoteDebugConnectEarly?: boolean;
    failOnCompileError?: boolean;
    deleteDevChannel?: boolean;
    /** When sideloading a channel, set to false to stop the device from auto-launching it after install */
    autoLaunch?: boolean;
    /** When true, rewrite the manifest's build_version to a yymmddHHMM timestamp before zipping */
    incrementBuildNumber?: boolean;
    cwd?: string;
    packageUploadOverrides?: PackageUploadOverridesOptions;
};

/**
 * @public
 */
export type SideloadOptions = BaseSideloadOptions & (
    | { zip: string; dir?: never }
    | { dir: string; zip?: never }
);

/**
 * @public
 */
export interface PackageUploadOverridesOptions {
    route?: string;
    formData?: Record<string, any>;
}

/**
 * @public
 */
export interface BaseRequestOptions {
    device: DeviceOption;
    username?: string;
    password: string;
    packagePort?: number;
    timeout?: number;
}

/**
 * @public
 */
export interface BaseEcpOptions {
    device: DeviceOption;
    ecpPort?: number;
    /** Request timeout in milliseconds. Defaults to 10000ms (10 seconds) */
    timeout?: number;
}

/**
 * @public
 */
export interface CreateSocketOptions {
    /** The target device as an inline device config. Falls back to the constructor's `device`. */
    device?: DeviceOption;
    /** The device console port to connect to (for example 8085 for the BrightScript console) */
    port: number;
}

/**
 * @public
 */
export interface SendEcpRequestOptions extends BaseEcpOptions {
    /** The ECP route without a leading slash (for example `query/device-info`, `keypress/Home`) */
    route: string;
    /** The http method for the route; queries are GETs (the default), commands like keypress and launch are POSTs */
    method?: 'GET' | 'POST';
    /** Raw POST body (string or Buffer), sent verbatim with no multipart framing. Ignored for GET requests. */
    body?: string | Buffer;
    /** Extra request headers to merge onto the request. */
    headers?: Record<string, string>;
    /**
     * Run the standard response verification (throw on non-200 statuses and error bodies).
     * Defaults to false so raw ECP status bodies (a 202 `FAILED` registry response, for example)
     * come back to the caller instead of throwing.
     */
    verify?: boolean;
}

/**
 * @public
 */
export interface CreateEcpSocketOptions extends BaseEcpOptions {
    /** The ECP route without a leading slash (for example `perfetto-session`) */
    route: string;
}

/**
 * @public
 */
export interface EcpResult {
    /** The http status code of the response, or undefined when the transport produced no response */
    status: number | undefined;
    /** The raw response body (usually XML, empty for command routes like keypress) */
    body: string;
    /**
     * The response headers (lowercased names), so callers can pick a parser from the content-type. Empty when the transport produced no response
     * @see {@link https://nodejs.org/api/http.html#messageheaders | message.headers docs}
     */
    headers: Record<string, string | string[]>;
}

/**
 * @public
 */
export interface GetRegistryOptions extends BaseEcpOptions {
    /** The app whose registry to query (for example `dev` for the sideloaded app) */
    appId: string;
}

/**
 * @public
 */
export interface RokuRegistry {
    /** The developer id the device is keyed with */
    devId?: string;
    /** The app ids sharing this registry */
    plugins?: string[];
    /** Remaining registry space, in bytes (as reported by the device) */
    spaceAvailable?: string;
    /** Registry entries, keyed by section name then item key */
    sections: Record<string, Record<string, string>>;
}

/**
 * @public
 */
export interface GetAppStateOptions extends BaseEcpOptions {
    /** The app whose state to query (for example `dev` for the sideloaded app) */
    appId: string;
}

/**
 * @public
 */
export type RokuAppStateValue = 'active' | 'background' | 'inactive' | 'unknown';

/**
 * @public
 */
export interface RokuAppState {
    appId?: string;
    appDevId?: string;
    appTitle?: string;
    appVersion?: string;
    state: RokuAppStateValue;
}

/**
 * @public
 */
export type GetRendezvousTrackingOptions = BaseEcpOptions;

/**
 * @public
 */
export interface RokuRendezvous {
    trackingEnabled: boolean;
    /** Rendezvous events recorded since the last query */
    items: RokuRendezvousItem[];
}

/**
 * @public
 */
export interface RokuRendezvousItem {
    id: string;
    /** Event start time, in seconds (as reported by the device) */
    startTime: string;
    /** Event end time, in seconds (as reported by the device) */
    endTime: string;
    lineNumber: string;
    file: string;
}

/**
 * @public
 */
export interface SetRendezvousTrackingOptions extends BaseEcpOptions {
    enabled: boolean;
}

/**
 * @public
 */
export interface EnablePerfettoTracingOptions extends BaseEcpOptions {
    /** The channel to enable perfetto tracing for (for example `dev` for the sideloaded app) */
    appId: string;
}

/**
 * @public
 */
export interface RokuPerfettoTracing {
    /** The channels perfetto tracing is enabled for */
    enabledChannels: string[];
    /** Whether the channel was already running when tracing was enabled */
    applicationAlreadyStarted: boolean;
    /** When the device started processing the request, in epoch milliseconds */
    timestamp?: number;
    /** When the device finished processing the request, in epoch milliseconds */
    timestampEnd?: number;
}

/**
 * @public
 */
export type StartPerfettoSessionOptions = BaseEcpOptions;

/**
 * @public
 */
export interface TriggerHeapSnapshotOptions extends BaseEcpOptions {
    /** The channel to capture a heap snapshot for (for example `dev` for the sideloaded app) */
    appId: string;
}

/**
 * @public
 */
export interface RokuHeapSnapshotTrigger {
    /** When the device started processing the request, in epoch milliseconds */
    timestamp?: number;
    /** When the device finished processing the request, in epoch milliseconds */
    timestampEnd?: number;
}

/**
 * @public
 */
export type ConvertToSquashfsOptions = BaseRequestOptions;

/**
 * @public
 */
export interface RekeyDeviceOptions extends BaseRequestOptions {
    pkg: string;
    signingPassword: string;
    /**
     * If specified, rekeying will fail if the resulting devId is different than this value
     */
    devId?: string;
    cwd?: string;
}

/**
 * @public
 */
export interface CreateSignedPackageOptions extends BaseRequestOptions {
    signingPassword: string;
    appTitle?: string;
    appVersion?: string;
    manifestPath?: string;
    /**
     * The output pkg file path (e.g., './out/roku-deploy.pkg')
     */
    out?: string;
    /**
     * If specified, signing will fail if the device's devId is different than this value
     */
    devId?: string;
    cwd?: string;
}

/**
 * @public
 */
export type DeleteDevChannelOptions = BaseRequestOptions;

/**
 * @public
 */
export interface RebootDeviceOptions extends BaseRequestOptions {
    /**
     * Wait for the device to finish rebooting before resolving. Defaults to `true`.
     */
    wait?: boolean;
    /**
     * How long to wait for the device to reboot and come back, in milliseconds. Defaults to 120000 (2 minutes).
     * Only used when `wait` is on.
     */
    waitTimeout?: number;
    /**
     * The ECP port used to check that the device is back. Defaults to 8060.
     */
    ecpPort?: number;
}

/**
 * @public
 */
export type CheckForUpdateOptions = BaseRequestOptions;

/**
 * @public
 */
export type GetDevIdOptions = BaseEcpOptions;

/**
 * @public
 */
export interface DeleteComponentLibraryOptions extends BaseRequestOptions {
    /**
     * The filename of the component library to delete
     */
    fileName: string;
}

/**
 * @public
 */
export type DeleteAllComponentLibrariesOptions = BaseRequestOptions;

/**
 * @public
 */
export interface LoadConfigFileOptions {
    /**
     * The current working directory to use for relative paths
     */
    cwd?: string;
    /**
     * Path to the config file. Defaults to `rokudeploy.json` in the cwd.
     */
    configPath?: string;
}

/**
 * @public
 */
export interface ZipResult {
    /**
     * The path to the created zip file
     */
    zipPath: string;
}

/**
 * @public
 */
export interface CreateSignedPackageResult {
    /**
     * The path to the created signed package file
     */
    pkgPath: string;
}

/**
 * @public
 */
export interface StageResult {
    /**
     * The path to the staging directory
     */
    stagingDir: string;
}

/**
 * @public
 */
export interface GetDevIdResult {
    /**
     * The developer ID from the device
     */
    devId: string;
}

/**
 * @public
 */
export interface SideloadResult {
    /**
     * Human-readable summary of the sideload outcome
     */
    message: string;
    /**
     * Any messages the device reported in its response
     */
    rokuMessages: RokuMessages;
}

/**
 * @public
 */
export interface ConvertToSquashfsResult {
    /**
     * Any messages the device reported in its response
     */
    rokuMessages: RokuMessages;
}

/**
 * @public
 */
export interface RebootDeviceResult {
    /**
     * Any messages the device reported in its response
     */
    rokuMessages: RokuMessages;
}

/**
 * @public
 */
export interface CheckForUpdateResult {
    /**
     * Any messages the device reported in its response
     */
    rokuMessages: RokuMessages;
}

/**
 * @public
 */
export interface DeleteDevChannelResult {
    /**
     * Any messages the device reported in its response
     */
    rokuMessages: RokuMessages;
}

/**
 * @public
 */
export interface DeleteAllSideloadedPluginsResult {
    /**
     * Any messages the device reported in its response
     */
    rokuMessages: RokuMessages;
}

//create a new static instance of RokuDeploy, and export those functions for backwards compatibility
/**
 * @public
 */
export const rokuDeploy = new RokuDeploy();
/**
 * @public
 */
export type EcpNetworkAccessMode = 'enabled' | 'disabled' | 'limited' | 'permissive';

/**
 * @public
 */
export interface RokuAppDescriptor {
    /** The channel id, for example 'dev' for the sideloaded dev channel. */
    id: string;
    /** The channel's display title. */
    title: string;
    /** The channel type, for example 'appl' for a sideloaded channel. */
    type?: string;
    /** The channel subtype, for example 'sdka' or 'rsga'. */
    subtype?: string;
    /** The channel version. */
    version?: string;
}

/**
 * @public
 */
export interface RokuActiveApp {
    /**
     * The active channel's id. Undefined when the active "app" is the Roku home screen or a screensaver,
     * which have no id.
     */
    id?: string;
    /** The active channel's display title, or the home screen / screensaver's title text. */
    title?: string;
    /** The active channel's type, for example 'appl' for a sideloaded channel. */
    type?: string;
    /** The active channel's subtype, for example 'sdka' or 'rsga'. */
    subtype?: string;
    /** The active channel's version. */
    version?: string;
}
