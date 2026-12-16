import * as path from 'path';
import * as os from 'os';
import * as _fsExtra from 'fs-extra';
import { request } from './request';
import type { RequestOptions } from './request';
import * as JSZip from 'jszip';
import * as errors from './Errors';
import * as isGlob from 'is-glob';
import * as picomatch from 'picomatch';
import * as xml2js from 'xml2js';
import type { ParseError } from 'jsonc-parser';
import { parse as parseJsonc, printParseErrorCode } from 'jsonc-parser';
import { util } from './util';
import type { RokuDeployOptions, FileEntry } from './RokuDeployOptions';
import type { Logger } from '@rokucommunity/logger';
import { createLogger, LogLevelNumeric } from '@rokucommunity/logger';
import type { DeviceInfo, DeviceInfoRaw } from './DeviceInfo';
import * as semver from 'semver';
import { fetchWithDigest } from './fetch';
import { formatTimestampForPackage, formatTimestampForScreenshot } from './dateUtils';

export class RokuDeploy {

    constructor() {
        this.logger = createLogger('[roku-deploy]');
    }

    private logger: Logger;

    /**
     * The minimum zip size (in bytes) the Roku firmware will sideload. A zip smaller than this is rejected
     * with "Install Failure: Unzip failed. Invalid or corrupt zip archive." (observed on firmware 15.x for
     * both channels and component libraries).
     */
    public static readonly MINIMUM_INSTALLABLE_ZIP_SIZE = 512;

    //store the import on the class to make testing easier
    public fsExtra = _fsExtra;

    public screenshotDir = path.join(util.tempDir, '/roku-deploy/screenshots/');

    /**
     * Copies all of the referenced files to the staging folder
     * @param options
     */
    public async prepublishToStaging(options: RokuDeployOptions & { resolveFilesArray?: boolean }) {
        options = this.getOptions(options) as any;
        options.resolveFilesArray ??= true;

        if (!options.rootDir) {
            throw new Error('rootDir is required');
        }
        if (!await this.fsExtra.pathExists(options.rootDir)) {
            throw new Error(`rootDir does not exist at "${options.rootDir}"`);
        }

        //clean the staging directory
        await this.fsExtra.emptyDir(options.stagingDir);

        let fileObjects: StandardizedFileEntry[];
        //if we are supposed to resolve the files array, do it
        if (options.resolveFilesArray) {
            fileObjects = await this.getFilePaths(options.files, options.rootDir);

            //do not resolve the files array. (user likely build the list themselves earlier and wants to skip re-globbing the whole list)
        } else {
            this.ensureFilesArrayIsResolved(options.files);
            fileObjects = options.files as StandardizedFileEntry[];
        }

        await this.copyToStaging(fileObjects, options.stagingDir);
        return options.stagingDir;
    }

    /**
     * Ensures that all entries in the files array are in the form of {src:string, dest:string}.
     *
     * Assumes all src and dest entries are absolute paths, but may add additional checks or relax this in the future.
     *
     * Will throw an exception on the first occurance that was not in the correct format
     * @param files
     */
    private ensureFilesArrayIsResolved(files: FileEntry[]) {
        //ensure the is no glob magic in any of the patterns
        for (let fileEntry of files as StandardizedFileEntry[]) {
            if (!fileEntry || typeof fileEntry.src !== 'string' || !path.isAbsolute(fileEntry.src) || typeof fileEntry.dest !== 'string' || !path.isAbsolute(fileEntry.dest)) {
                throw new Error('When resolveFilesArray is false, all src and dest entries in the files array must be absolute paths');
            }
        }
        return true;
    }

    /**
     * Given an array of `FilesType`, normalize them each into a `StandardizedFileEntry`.
     * Each entry in the array or inner `src` array will be extracted out into its own object.
     * This makes it easier to reason about later on in the process.
     * @param files
     */
    public normalizeFilesArray(files: FileEntry[]) {
        const result: Array<StandardizedFileEntry | string> = [];

        for (let i = 0; i < files.length; i++) {
            let entry = files[i];
            //skip falsey and blank entries
            if (!entry) {
                continue;

                //string entries
            } else if (typeof entry === 'string') {
                result.push(this.standardizeSrcPattern(entry));

                //objects with src: (string | string[])
            } else if ('src' in entry) {
                //validate dest
                if (entry.dest !== undefined && entry.dest !== null && typeof entry.dest !== 'string') {
                    throw new Error(`Invalid type for "dest" at index ${i} of files array`);
                }

                //objects with src: string
                if (typeof entry.src === 'string') {
                    result.push({
                        src: this.standardizeSrcPattern(entry.src),
                        dest: util.standardizePath(entry.dest)
                    });

                    //objects with src:string[]
                } else if ('src' in entry && Array.isArray(entry.src)) {
                    //create a distinct entry for each item in the src array
                    for (let srcEntry of entry.src) {
                        result.push({
                            src: this.standardizeSrcPattern(srcEntry),
                            dest: util.standardizePath(entry.dest)
                        });
                    }
                } else {
                    throw new Error(`Invalid type for "src" at index ${i} of files array`);
                }
            } else {
                throw new Error(`Invalid entry at index ${i} in files array`);
            }
        }

        return result;
    }

    /**
     * Standardize a glob `src` pattern from the `files` array. Mirrors
     * `util.standardizePath` (slash + parent-dir normalization) but preserves a
     * leading `!` glob-negation prefix that `path.normalize` would otherwise
     * consume — it treats `!..` as a regular path segment, and a subsequent
     * `..` then resolves through it, dropping both the `!` and one `..`
     * (e.g. `!../../X` -> `X`).
     */
    private standardizeSrcPattern(pattern: string) {
        const isNegated = pattern.startsWith('!');
        const stripped = isNegated ? pattern.slice(1) : pattern;
        const normalized = util.standardizePath(stripped);
        return isNegated ? '!' + normalized : normalized;
    }

    /**
     * Given an already-populated staging folder, create a zip archive of it and copy it to the output folder
     * @param options
     */
    public async zipPackage(options: RokuDeployOptions) {
        options = this.getOptions(options);

        //make sure the output folder exists
        await this.fsExtra.ensureDir(options.outDir);

        let zipFilePath = this.getOutputZipFilePath(options);

        //ensure the manifest file exists in the staging folder
        if (!await util.fileExistsCaseInsensitive(`${options.stagingDir}/manifest`)) {
            throw new Error(`Cannot zip package: missing manifest file in "${options.stagingDir}"`);
        }

        //create a zip of the staging folder
        await this.zipFolder(options.stagingDir, zipFilePath);

        //delete the staging folder unless told to retain it.
        if (options.retainStagingDir !== true) {
            await this.fsExtra.remove(options.stagingDir);
        }
    }

    /**
     * Create a zip folder containing all of the specified roku project files.
     * @param options
     */
    public async createPackage(options: RokuDeployOptions, beforeZipCallback?: (info: BeforeZipCallbackInfo) => Promise<void> | void) {
        options = this.getOptions(options);

        await this.prepublishToStaging(options);

        let manifestPath = util.standardizePath(`${options.stagingDir}/manifest`);
        let parsedManifest = await this.parseManifest(manifestPath);

        if (options.incrementBuildNumber) {
            let timestamp = formatTimestampForPackage();
            parsedManifest.build_version = timestamp; //eslint-disable-line camelcase
            await this.fsExtra.outputFile(manifestPath, this.stringifyManifest(parsedManifest));
        }

        if (beforeZipCallback) {
            let info: BeforeZipCallbackInfo = {
                manifestData: parsedManifest,
                stagingFolderPath: options.stagingDir,
                stagingDir: options.stagingDir
            };

            await Promise.resolve(beforeZipCallback(info));
        }
        await this.zipPackage(options);
    }

    /**
     * Given a root directory, normalize it to a full path.
     * Fall back to cwd if not specified
     * @param rootDir
     */
    public normalizeRootDir(rootDir: string) {
        if (!rootDir || (typeof rootDir === 'string' && rootDir.trim().length === 0)) {
            return process.cwd();
        } else {
            return path.resolve(rootDir);
        }
    }

    /**
    * Get all file paths for the specified options
    * @param files
    * @param rootFolderPath - the absolute path to the root dir where relative files entries are relative to
    * @param asAbsolute - if true, all returned file paths will be absolute. If false, all returned dest paths will be relative (default: false)
    * @param stagingDir - the absolute path to the staging dir, used for computing absolute dest paths if `asAbsolute` is true
    */
    public async getFilePaths(files: FileEntry[], rootDir: string, asAbsolute = false, stagingDir?: string): Promise<StandardizedFileEntry[]> {
        const options = this.getOptions({
            rootDir: rootDir,
            stagingDir: stagingDir
        });
        //if the rootDir isn't absolute, convert it to absolute using the standard options flow
        if (path.isAbsolute(rootDir) === false) {
            rootDir = options.rootDir;
        }
        stagingDir = options.stagingDir;

        const entries = this.normalizeFilesArray(files);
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

                    let dest = this.computeFileDestPath(srcPath, entry, rootDir);

                    //the last file with this `dest` will win, so just replace any existing entry with this one.
                    result.set(dest, {
                        src: srcPath,
                        dest: asAbsolute
                            ? util.standardizePath(path.resolve(stagingDir, dest))
                            : dest
                    });
                }
            }
        }
        return [...result.values()];
    }

    /**
     * Given a full path to a file, determine its dest path
     * @param srcPath the absolute path to the file. This MUST be a file path, and it is not verified to exist on the filesystem
     * @param files the files array
     * @param rootDir the absolute path to the root dir
     * @param skipMatch - skip running the minimatch process (i.e. assume the file is a match
     * @returns the RELATIVE path to the dest location for the file.
     */
    public getDestPath(srcPathAbsolute: string, files: FileEntry[], rootDir: string, skipMatch = false) {
        srcPathAbsolute = util.standardizePath(srcPathAbsolute);
        rootDir = rootDir.replace(/\\+/g, '/');
        const entries = this.normalizeFilesArray(files);

        function makeGlobAbsolute(pattern: string) {
            return path.resolve(
                rootDir,
                //remove leading exclamation point if pattern is negated
                pattern
                //coerce all slashes to forward
            ).replace(/\\+/g, '/');
        }

        let result: string;

        //add the file into every matching cache bucket
        for (let entry of entries) {
            const pattern = (typeof entry === 'string' ? entry : entry.src);
            //filter previous paths
            if (pattern.startsWith('!')) {
                const keepFile = picomatch('!' + makeGlobAbsolute(pattern.replace(/^!/, '')));
                if (!keepFile(srcPathAbsolute)) {
                    result = undefined;
                }
            } else {
                const keepFile = picomatch(makeGlobAbsolute(pattern));
                if (keepFile(srcPathAbsolute)) {
                    try {
                        result = this.computeFileDestPath(
                            srcPathAbsolute,
                            entry,
                            util.standardizePath(rootDir)
                        );
                    } catch {
                        //ignore errors...the file just has no dest path
                    }
                }
            }
        }
        return result;
    }

    /**
     * Compute the `dest` path. This accounts for magic globstars in the pattern,
     * as well as relative paths based on the dest. This is only used internally.
     * @param src an absolute, normalized path for a file
     * @param dest the `dest` entry for this file. If omitted, files will derive their paths relative to rootDir.
     * @param pattern the glob pattern originally used to find this file
     * @param rootDir absolute normalized path to the rootDir
     */
    private computeFileDestPath(srcPath: string, entry: StandardizedFileEntry | string, rootDir: string) {
        let result: string;
        let globstarIdx: number;
        //files under rootDir with no specified dest
        if (typeof entry === 'string') {
            if (util.isParentOfPath(rootDir, srcPath, false)) {
                //files that are actually relative to rootDir
                result = util.stringReplaceInsensitive(srcPath, rootDir, '');
            } else {
                // result = util.stringReplaceInsensitive(srcPath, rootDir, '');
                throw new Error('Cannot reference a file outside of rootDir when using a top-level string. Please use a src;des; object instead');
            }

            //non-glob-pattern explicit file reference
        } else if (!isGlob(entry.src.replace(/\\/g, '/'), { strict: false })) {
            let isEntrySrcAbsolute = path.isAbsolute(entry.src);
            let entrySrcPathAbsolute = isEntrySrcAbsolute ? entry.src : util.standardizePath(`${rootDir}/${entry.src}`);

            let isSrcChildOfRootDir = util.isParentOfPath(rootDir, entrySrcPathAbsolute, false);

            let fileNameAndExtension = path.basename(entrySrcPathAbsolute);

            //no dest
            if (entry.dest === null || entry.dest === undefined) {
                //no dest, absolute path or file outside of rootDir
                if (isEntrySrcAbsolute || isSrcChildOfRootDir === false) {
                    //copy file to root of staging folder
                    result = fileNameAndExtension;

                    //no dest, relative path, lives INSIDE rootDir
                } else {
                    //copy relative file structure to root of staging folder
                    let srcPathRelative = util.stringReplaceInsensitive(entrySrcPathAbsolute, rootDir, '');
                    result = srcPathRelative;
                }

                //assume entry.dest is the relative path to the folder AND file if applicable
            } else if (entry.dest === '') {
                result = fileNameAndExtension;
            } else {
                result = entry.dest;
            }
            //has a globstar
        } else if ((globstarIdx = entry.src.indexOf('**')) > -1) {
            const rootGlobstarPath = path.resolve(rootDir, entry.src.substring(0, globstarIdx)) + path.sep;
            const srcPathRelative = util.stringReplaceInsensitive(srcPath, rootGlobstarPath, '');
            if (entry.dest) {
                result = `${entry.dest}/${srcPathRelative}`;
            } else {
                result = srcPathRelative;
            }

            //`pattern` is some other glob magic
        } else {
            const fileNameAndExtension = path.basename(srcPath);
            result = util.standardizePath(`${entry.dest ?? ''}/${fileNameAndExtension}`);
        }

        result = util.standardizePath(
            //remove leading slashes
            result.replace(/^[\/\\]+/, '')
        );
        return result;
    }

    /**
     * Copy all of the files to the staging directory
     * @param fileGlobs
     * @param stagingPath
     */
    private async copyToStaging(files: StandardizedFileEntry[], stagingDir: string) {
        if (!stagingDir) {
            throw new Error('stagingPath is required');
        }

        //copy all of the files
        await Promise.all(files.map(async (fileObject) => {
            let destFilePath = util.standardizePath(
                path.resolve(stagingDir, fileObject.dest ?? '')
            );

            //make sure the containing folder exists
            await this.fsExtra.ensureDir(path.dirname(destFilePath));

            //sometimes the copyfile action fails due to race conditions (normally to poorly constructed src;dest; objects with duplicate files in them
            await util.tryRepeatAsync(async () => {
                //copy the src item using the filesystem
                await this.fsExtra.copy(fileObject.src, destFilePath, {
                    //copy the actual files that symlinks point to, not the symlinks themselves
                    dereference: true
                });
            }, 10);
        }));
    }

    private generateBaseRequestOptions<T>(requestPath: string, options: RokuDeployOptions, formData = {} as T): RequestOptions {
        options = this.getOptions(options);
        let url = `http://${options.host}:${options.packagePort}/${requestPath}`;
        let baseRequestOptions = {
            url: url,
            timeout: options.timeout,
            auth: {
                user: options.username,
                pass: options.password,
                sendImmediately: false
            },
            formData: formData,
            agentOptions: { 'keepAlive': false }
        };
        return baseRequestOptions;
    }

    /**
     * Simulate pressing the home button on the remote for this roku.
     * This makes the roku return to the home screen
     * @param host - the host
     * @param port - the port that should be used for the request. defaults to 8060
     * @param timeout - request timeout duration in milliseconds. defaults to 150000
     */
    public async pressHomeButton(host, port?: number, timeout?: number) {
        let options = this.getOptions();
        port = port ? port : options.remotePort;
        timeout = timeout ? timeout : options.timeout;
        // press the home button to return to the main screen
        return this.doPostRequest({
            url: `http://${host}:${port}/keypress/Home`,
            timeout: timeout
        }, false);
    }

    /**
     * Publish a pre-existing packaged zip file to a remote Roku.
     * @param options
     */
    public async publish(options: RokuDeployOptions): Promise<{ message: string; results: any }> {
        options = this.getOptions(options);
        if (!options.host) {
            throw new errors.MissingRequiredOptionError('must specify the host for the Roku device');
        }
        //make sure the outDir exists
        await this.fsExtra.ensureDir(options.outDir);

        let zipFilePath = this.getOutputZipFilePath(options);
        let readStream: _fsExtra.ReadStream;
        try {
            if ((await this.fsExtra.pathExists(zipFilePath)) === false) {
                throw new Error(`Cannot publish because file does not exist at '${zipFilePath}'`);
            }
            readStream = this.fsExtra.createReadStream(zipFilePath);
            //wait for the stream to open (no harm in doing this, and it helps solve an issue in the tests)
            await new Promise((resolve) => {
                readStream.on('open', resolve);
            });

            const route = options.packageUploadOverrides?.route ?? 'plugin_install';

            let requestOptions = this.generateBaseRequestOptions(route, options, {
                mysubmit: 'Replace',
                archive: readStream,
                ...(options.appType ? { 'app_type': options.appType } : {})
            });

            //attach the remotedebug flag if configured
            if (options.remoteDebug) {
                requestOptions.formData.remotedebug = '1';
            }

            //attach the remotedebug_connect_early if present
            if (options.remoteDebugConnectEarly) {
                // eslint-disable-next-line camelcase
                requestOptions.formData.remotedebug_connect_early = '1';
            }

            //disable auto-launching the channel after install if explicitly opted out
            if (options.autoLaunch === false) {
                // eslint-disable-next-line camelcase
                requestOptions.formData.dev_autolaunch = '0';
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
            let response: HttpResponse;
            try {
                try {
                    response = await this.doPostRequest(requestOptions);
                } catch (replaceError: any) {
                    //fail if this is a compile error
                    if (this.isCompileError(replaceError.message) && options.failOnCompileError) {
                        throw new errors.CompileError('Compile error', replaceError, replaceError.results);
                    } else if (this.isUpdateRequiredError(replaceError)) {
                        throw replaceError;
                    } else {
                        requestOptions.formData.mysubmit = 'Install';
                        response = await this.doPostRequest(requestOptions);
                    }
                }
            } catch (e: any) {
                //if this is a 577 error, we have high confidence that the device needs to do an update check
                if (this.isUpdateRequiredError(e)) {
                    throw new errors.UpdateCheckRequiredError(response, requestOptions, e);

                    //a reset connection could be cause by several things, but most likely it's due to the device needing to check for updates
                } else if (e.code === 'ECONNRESET') {
                    throw new errors.ConnectionResetError(e, requestOptions);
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
                throw new errors.UpdateCheckRequiredError(response, requestOptions);
            }

            //a "corrupt zip" failure can also come back in a non-error response body; add the size hint if so
            if (this.isCorruptZipError(response.body)) {
                const hint = this.getUndersizedZipHint(zipFilePath);
                if (hint) {
                    throw new Error(`Failed to publish: ${response.body}${hint}`);
                }
            }

            if (options.failOnCompileError) {
                if (this.isCompileError(response.body)) {
                    throw new errors.CompileError('Compile error', response, this.getRokuMessagesFromResponseBody(response.body));
                }
            }

            if (response.body.indexOf('Identical to previous version -- not replacing.') > -1) {
                return { message: 'Identical to previous version -- not replacing', results: response };
            }
            return { message: 'Successful deploy', results: response };
        } finally {
            //delete the zip file only if configured to do so
            if (options.retainDeploymentArchive === false) {
                await this.fsExtra.remove(zipFilePath);
            }
            //try to close the read stream to prevent files becoming locked
            try {
                readStream?.close();
            } catch (e) {
                this.logger.info('Error closing read stream', e);
            }
        }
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
            size = this.fsExtra.statSync(zipFilePath).size;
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
        return e.results?.response?.statusCode === 577 || (typeof e.results?.body === 'string' && this.isUpdateCheckRequiredResponse(e.results.body));
    }

    /**
     * Converts existing loaded package to squashfs for faster loading packages
     * @param options
     */
    public async convertToSquashfs(options: RokuDeployOptions) {
        options = this.getOptions(options);
        if (!options.host) {
            throw new errors.MissingRequiredOptionError('must specify the host for the Roku device');
        }
        let requestOptions = this.generateBaseRequestOptions('plugin_install', options, {
            archive: '',
            mysubmit: 'Convert to squashfs'
        });
        let results;
        try {
            results = await this.doPostRequest(requestOptions);
        } catch (error) {
            //Occasionally this error is seen if the zip size and file name length at the
            //wrong combination. The device fails to respond to our request with a valid response.
            //The device successfully converted the zip, so ping the device and and check the response
            //for "fileType": "squashfs" then return a happy response, otherwise throw the original error
            if ((error as any).code === 'HPE_INVALID_CONSTANT') {
                try {
                    results = await this.doPostRequest(requestOptions, false);
                    if (/"fileType"\s*:\s*"squashfs"/.test(results.body)) {
                        return results;
                    }
                } catch (e) {
                    throw error;
                }
            } else {
                throw error;
            }
        }
        if (results.body.indexOf('Conversion succeeded') === -1) {
            throw new errors.ConvertError('Squashfs conversion failed');
        }
    }

    /**
     * resign Roku Device with supplied pkg and
     * @param options
     */
    public async rekeyDevice(options: RokuDeployOptions) {
        options = this.getOptions(options);
        if (!options.rekeySignedPackage) {
            throw new errors.MissingRequiredOptionError('Must supply rekeySignedPackage');
        }

        if (!options.signingPassword) {
            throw new errors.MissingRequiredOptionError('Must supply signingPassword');
        }

        let rekeySignedPackagePath = options.rekeySignedPackage;
        if (!path.isAbsolute(options.rekeySignedPackage)) {
            rekeySignedPackagePath = path.join(options.rootDir, options.rekeySignedPackage);
        }
        let requestOptions = this.generateBaseRequestOptions('plugin_inspect', options, {
            mysubmit: 'Rekey',
            passwd: options.signingPassword,
            archive: null as _fsExtra.ReadStream
        });

        let results: HttpResponse;
        try {
            requestOptions.formData.archive = this.fsExtra.createReadStream(rekeySignedPackagePath);
            results = await this.doPostRequest(requestOptions);
        } finally {
            //ensure the stream is closed
            try {
                requestOptions.formData.archive?.close();
            } catch { }
        }

        let resultTextSearch = /<font color="red">([^<]+)<\/font>/.exec(results.body);
        if (!resultTextSearch) {
            throw new errors.UnparsableDeviceResponseError('Unknown Rekey Failure');
        }

        if (resultTextSearch[1] !== 'Success.') {
            throw new errors.FailedDeviceResponseError('Rekey Failure: ' + resultTextSearch[1]);
        }

        if (options.devId) {
            let devId = await this.getDevId(options);

            if (devId !== options.devId) {
                throw new errors.UnknownDeviceResponseError('Rekey was successful but resulting Dev ID "' + devId + '" did not match expected value of "' + options.devId + '"');
            }
        }
    }

    /**
     * Sign a pre-existing package using Roku and return path to retrieve it
     * @param options
     */
    public async signExistingPackage(options: RokuDeployOptions): Promise<string> {
        options = this.getOptions(options);
        if (!options.signingPassword) {
            throw new errors.MissingRequiredOptionError('Must supply signingPassword');
        }
        let manifestPath = path.join(options.stagingDir, 'manifest');
        let parsedManifest = await this.parseManifest(manifestPath);
        let appName = parsedManifest.title + '/' + parsedManifest.major_version + '.' + parsedManifest.minor_version;

        let requestOptions = this.generateBaseRequestOptions('plugin_package', options, {
            mysubmit: 'Package',
            pkg_time: (new Date()).getTime(), //eslint-disable-line camelcase
            passwd: options.signingPassword,
            app_name: appName //eslint-disable-line camelcase
        });

        let results = await this.doPostRequest(requestOptions);

        let failedSearchMatches = /<font.*>Failed: (.*)/.exec(results.body);
        if (failedSearchMatches) {
            throw new errors.FailedDeviceResponseError(failedSearchMatches[1], results);
        }

        //grab the package url from the JSON on the page if it exists (https://regex101.com/r/1HUXgk/1)
        let pkgSearchMatches = /"pkgPath"\s*:\s*"(.*?)"/.exec(results.body);
        if (pkgSearchMatches) {
            return pkgSearchMatches[1];
        }
        //for some reason we couldn't find the pkgPath from json, look in the <a> tag
        pkgSearchMatches = /<a href="(pkgs\/[^\.]+\.pkg)">/.exec(results.body);
        if (pkgSearchMatches) {
            return pkgSearchMatches[1];
        }

        throw new errors.UnknownDeviceResponseError('Unknown error signing package', results);
    }

    /**
     * Sign a pre-existing package using Roku and return path to retrieve it
     * @param pkgPath
     * @param options
     */
    public async retrieveSignedPackage(pkgPath: string, options: RokuDeployOptions): Promise<string> {
        options = this.getOptions(options);
        let requestOptions = this.generateBaseRequestOptions(pkgPath, options);

        let pkgFilePath = this.getOutputPkgFilePath(options);
        return this.getToFile(requestOptions, pkgFilePath);
    }

    /**
     * Set the `User-Agent` header (in place) if missing from the request params, ensuring it's included
     * in all requests made by roku-deploy. Mutates `params.headers` because callers pass the same object
     * straight on to `request.post`/`request.get`.
     * @param params
     */
    private setUserAgentIfMissing(params: RequestOptions) {
        params.headers ??= {};
        params.headers['User-Agent'] ??= this.getUserAgent();
    }

    /**
     * Get the user-agent string used for HTTP requests sent by this package
     * @returns
     */
    private getUserAgent() {
        try {
            if (this._packageVersion === undefined) {
                this._packageVersion = _fsExtra.readJsonSync(`${__dirname}/../package.json`).version;
            }
        } catch (e) {
            this._packageVersion = null;
        }
        return `roku-deploy/${this._packageVersion ?? 'unknown'}`;
    }

    private _packageVersion: string;

    /**
     * Centralized function for handling POST http requests
     * @param params
     */
    private async doPostRequest(params: RequestOptions, verify = true) {
        let results: { response: any; body: any } = await new Promise((resolve, reject) => {

            this.setUserAgentIfMissing(params);

            request.post(params, (err, resp, body) => {
                if (err) {
                    return reject(err);
                }
                return resolve({ response: resp, body: body });
            });
        });
        if (verify) {
            this.checkRequest(results);
        }
        return results as HttpResponse;
    }

    /**
     * Centralized function for handling GET http requests
     * @param params
     */
    private async doGetRequest(params: RequestOptions) {
        let results: { response: any; body: any } = await new Promise((resolve, reject) => {

            this.setUserAgentIfMissing(params);

            request.get(params, (err, resp, body) => {
                if (err) {
                    return reject(err);
                }
                return resolve({ response: resp, body: body });
            });
        });
        this.checkRequest(results);
        return results as HttpResponse;
    }

    private checkRequest(results) {
        if (!results || !results.response || typeof results.body !== 'string') {
            throw new errors.UnparsableDeviceResponseError('Invalid response', results);
        }

        if (results.response.statusCode === 401) {
            const host = results.response.request?.host?.toString?.();
            throw new errors.UnauthorizedDeviceResponseError(`Unauthorized. Please verify credentials for host '${host}'`, results);
        }

        let rokuMessages = this.getRokuMessagesFromResponseBody(results.body);

        if (rokuMessages.errors.length > 0) {
            throw new errors.FailedDeviceResponseError(rokuMessages.errors[0], rokuMessages);
        }

        if (results.response.statusCode !== 200) {
            throw new errors.InvalidDeviceResponseCodeError('Invalid response code: ' + results.response.statusCode, results);
        }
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
     * Create a zip of the project, and then publish to the target Roku device
     * @param options
     */
    public async deploy(options?: RokuDeployOptions, beforeZipCallback?: (info: BeforeZipCallbackInfo) => void) {
        options = this.getOptions(options);
        await this.createPackage(options, beforeZipCallback);
        if (options.deleteInstalledChannel) {
            try {
                await this.deleteInstalledChannel(options);
            } catch (e) {
                // note we don't report the error; as we don't actually care that we could not deploy - it's just useless noise to log it.
            }
        }
        let result = await this.publish(options);
        return result;
    }

    /**
     * Deletes any installed dev channel on the target Roku device
     * @param options
     */
    public async deleteInstalledChannel(options?: RokuDeployOptions) {
        options = this.getOptions(options);

        let deleteOptions = this.generateBaseRequestOptions('plugin_install', options);
        deleteOptions.formData = {
            mysubmit: 'Delete',
            archive: ''
        };
        return this.doPostRequest(deleteOptions);
    }

    /**
     * Deletes any installed dev channel, and any installed component libraries on the target Roku device
     * @param options
     */
    public async deleteAllSideloadedPlugins(options?: RokuDeployOptions) {
        options = this.getOptions(options);

        let deleteOptions = this.generateBaseRequestOptions('plugin_install', options);
        deleteOptions.formData = {
            mysubmit: 'DeleteAll',
            archive: ''
        };
        return this.doPostRequest(deleteOptions);
    }

    /**
     * Delete the component library with the specified filename from the device
     */
    public async deleteComponentLibrary(options?: { host: string; password: string; fileName: string; username?: string }) {
        options = this.getOptions(options) as any;

        let deleteOptions = this.generateBaseRequestOptions('plugin_install', options);
        deleteOptions.formData = {
            mysubmit: 'Delete',
            'app_type': 'dcl',
            fileName: options.fileName
        };
        deleteOptions.qs ??= {};
        // eslint-disable-next-line camelcase
        deleteOptions.qs.dcl_enabled = '1';
        await this.doPostRequest(deleteOptions);
    }

    /**
     * Delete all component libraries from the device
     */
    public async deleteAllComponentLibraries(options: ListSideloadedPluginsOptions) {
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
     * Fetch the full list of installed packages from the device. Useful for finding the file names of installed component libraries or the dev channel.
     */
    public async listSideloadedPlugins(options: ListSideloadedPluginsOptions): Promise<RokuPlugin[]> {
        options = this.getOptions(options) as any;
        let deleteOptions = this.generateBaseRequestOptions('plugin_install', options);
        deleteOptions.qs ??= {};
        // eslint-disable-next-line camelcase
        deleteOptions.qs.dcl_enabled = '1';
        const result = await this.doGetRequest(deleteOptions);
        const packages = this.getPackagesFromResponseBody(result.body);
        return packages;
    }

    /**
     * Gets a screenshot from the device. A side-loaded channel must be running or an error will be thrown.
     */
    public async takeScreenshot(options: TakeScreenshotOptions) {
        options.outDir ??= await this.getWritableScreenshotDir();
        options.outFile ??= `screenshot-${formatTimestampForScreenshot()}`;
        let saveFilePath: string;

        // Ask for the device to make an image
        let createScreenshotResult = await this.doPostRequest({
            ...this.generateBaseRequestOptions('plugin_inspect', options),
            formData: {
                mysubmit: 'Screenshot',
                archive: ''
            }
        });

        // Pull the image url out of the response body
        const [_, imageUrlOnDevice, imageExt] = /["'](pkgs\/dev(\.jpg|\.png)\?.+?)['"]/gi.exec(createScreenshotResult.body) ?? [];

        if (imageUrlOnDevice) {
            saveFilePath = util.standardizePath(path.join(options.outDir, options.outFile + imageExt));
            await this.getToFile(
                this.generateBaseRequestOptions(imageUrlOnDevice, options),
                saveFilePath
            );
        } else {
            throw new Error('No screen shot url returned from device');
        }
        return saveFilePath;
    }

    /**
     * Folders to try for screenshots when the caller doesn't supply `outDir`, in priority order.
     * The shared `<tmp>/roku-deploy` folder can be owned by a different OS user (e.g. CI runners that
     * each run as their own user), so we fall back to a per-user temp folder and then the home folder.
     */
    public getScreenshotDirCandidates(): string[] {
        let username: string;
        try {
            username = os.userInfo().username;
        } catch {
            //os.userInfo() throws when the uid has no passwd entry (common in containers)
            username = 'user';
        }
        username = username.replace(/[^a-z0-9_.-]/gi, '_');
        return [
            this.screenshotDir,
            path.join(util.tempDir, `roku-deploy-${username}`, 'screenshots'),
            path.join(os.homedir(), '.roku-deploy', 'screenshots')
        ];
    }

    /**
     * Return the first candidate folder that we can actually create a file in. We probe with a real write
     * rather than `fs.access(W_OK)`, which isn't reliable for Windows ACLs or some mounted filesystems.
     */
    public async getWritableScreenshotDir(candidates = this.getScreenshotDirCandidates()): Promise<string> {
        const failures: string[] = [];
        for (const dir of candidates) {
            const probeFile = path.join(dir, `.roku-deploy-write-test-${process.pid}-${Date.now()}`);
            try {
                await this.fsExtra.ensureDir(dir);
                await this.fsExtra.writeFile(probeFile, '');
                await this.fsExtra.remove(probeFile);
                return dir;
            } catch (e) {
                this.logger.warn(`Screenshot folder "${dir}" is not writable, trying the next one:`, `${e}`);
                failures.push(`"${dir}": ${e}`);
            }
        }
        throw new Error(`Unable to find a writable folder for screenshots. Pass \`outDir\` explicitly. Tried:\n${failures.join('\n')}`);
    }

    private async getToFile(requestParams: any, filePath: string) {
        let writeStream: _fsExtra.WriteStream;
        await this.fsExtra.ensureFile(filePath);
        return new Promise<string>((resolve, reject) => {
            writeStream = this.fsExtra.createWriteStream(filePath, {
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

            request.get(requestParams).on('error', (err) => {
                reject(err);
            }).on('response', (response) => {
                if (response.statusCode !== 200) {
                    return reject(new Error('Invalid response code: ' + response.statusCode));
                }
            }).pipe(writeStream);

        }).finally(() => {
            try {
                writeStream.close();
            } catch { }
        });
    }

    /**
     * executes sames steps as deploy and signs the package and stores it in the out folder
     * @param options
     */
    public async deployAndSignPackage(options?: RokuDeployOptions, beforeZipCallback?: (info: BeforeZipCallbackInfo) => void): Promise<string> {
        options = this.getOptions(options);
        let retainStagingDirInitialValue = options.retainStagingDir;
        options.retainStagingDir = true;
        await this.deploy(options, beforeZipCallback);

        if (options.convertToSquashfs) {
            await this.convertToSquashfs(options);
        }

        let remotePkgPath = await this.signExistingPackage(options);
        let localPkgFilePath = await this.retrieveSignedPackage(remotePkgPath, options);
        if (retainStagingDirInitialValue !== true) {
            await this.fsExtra.remove(options.stagingDir);
        }
        return localPkgFilePath;
    }

    /**
     * Get an options with all overridden vaues, and then defaults for missing values
     * @param options
     */
    public getOptions(options: RokuDeployOptions = {}) {
        let fileOptions: RokuDeployOptions = {};
        const fileNames = ['rokudeploy.json', 'bsconfig.json'];
        if (options.project) {
            fileNames.unshift(options.project);
        }

        for (const fileName of fileNames) {
            if (this.fsExtra.existsSync(fileName)) {
                let configFileText = this.fsExtra.readFileSync(fileName).toString();
                let parseErrors = [] as ParseError[];
                fileOptions = parseJsonc(configFileText, parseErrors, {
                    allowEmptyContent: true,
                    allowTrailingComma: true,
                    disallowComments: false
                });
                if (parseErrors.length > 0) {
                    throw new Error(`Error parsing "${path.resolve(fileName)}": ` + JSON.stringify(
                        parseErrors.map(x => {
                            return {
                                message: printParseErrorCode(x.error),
                                offset: x.offset,
                                length: x.length
                            };
                        })
                    ));
                }
                break;
            }
        }

        let defaultOptions = <RokuDeployOptions>{
            outDir: './out',
            outFile: 'roku-deploy',
            retainDeploymentArchive: true,
            incrementBuildNumber: false,
            failOnCompileError: true,
            deleteInstalledChannel: true,
            packagePort: 80,
            remotePort: 8060,
            timeout: 150000,
            rootDir: './',
            files: [...DefaultFiles],
            username: 'rokudev',
            logLevel: LogLevelNumeric.log
        };

        //override the defaults with any found or provided options
        let finalOptions = { ...defaultOptions, ...fileOptions, ...options };
        this.logger.logLevel = finalOptions.logLevel;

        //fully resolve the folder paths
        finalOptions.rootDir = path.resolve(process.cwd(), finalOptions.rootDir);
        finalOptions.outDir = path.resolve(process.cwd(), finalOptions.outDir);
        finalOptions.retainStagingDir = (finalOptions.retainStagingDir !== undefined) ? finalOptions.retainStagingDir : finalOptions.retainStagingFolder;
        //sync the new option with the old one (for back-compat)
        finalOptions.retainStagingFolder = finalOptions.retainStagingDir;

        let stagingDir = finalOptions.stagingDir || finalOptions.stagingFolderPath;

        //stagingDir
        if (stagingDir) {
            finalOptions.stagingDir = path.resolve(process.cwd(), stagingDir);
        } else {
            finalOptions.stagingDir = path.resolve(
                process.cwd(),
                util.standardizePath(`${finalOptions.outDir}/.roku-deploy-staging`)
            );
        }
        //sync the new option with the old one (for back-compat)
        finalOptions.stagingFolderPath = finalOptions.stagingDir;

        return finalOptions;
    }

    /**
     * Centralizes getting output zip file path based on passed in options
     * @param options
     */
    public getOutputZipFilePath(options: RokuDeployOptions) {
        options = this.getOptions(options);

        let zipFileName = options.outFile;
        if (!zipFileName.toLowerCase().endsWith('.zip') && !zipFileName.toLowerCase().endsWith('.squashfs')) {
            zipFileName += '.zip';
        }
        let outFolderPath = path.resolve(options.outDir);

        let outZipFilePath = path.join(outFolderPath, zipFileName);
        return outZipFilePath;
    }

    /**
     * Centralizes getting output pkg file path based on passed in options
     * @param options
     */
    public getOutputPkgFilePath(options?: RokuDeployOptions) {
        options = this.getOptions(options);

        let pkgFileName = options.outFile;
        if (pkgFileName.toLowerCase().endsWith('.zip')) {
            pkgFileName = pkgFileName.replace('.zip', '.pkg');
        } else {
            pkgFileName += '.pkg';
        }
        let outFolderPath = path.resolve(options.outDir);

        let outPkgFilePath = path.join(outFolderPath, pkgFileName);
        return outPkgFilePath;
    }

    /**
     * Check whether the given developer password is accepted by a Roku device.
     * Resolves `true` if the device accepts the credentials, `false` if it rejects them.
     * Throws `DeviceUnreachableError` for network failures and `InvalidDeviceResponseCodeError` for unexpected statuses.
     */
    public async validateDeveloperPassword(options: ValidateDeveloperPasswordOptions): Promise<boolean> {
        const username = options.username ?? 'rokudev';
        const port = options.port ?? 80;
        const timeout = options.timeout ?? 3000;
        const url = `http://${options.host}:${port}/plugin_install`;

        let response: Response;
        try {
            response = await fetchWithDigest(url, {
                method: 'HEAD',
                username: username,
                password: options.password,
                timeout: timeout
            });
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            throw new errors.DeviceUnreachableError(`Device ${options.host} was unreachable: ${message}`, err);
        }

        if (response.status === 200) {
            return true;
        }
        if (response.status === 401) {
            return false;
        }
        throw new errors.InvalidDeviceResponseCodeError(`Unexpected status ${response.status} from device at ${options.host}`, response);
    }

    /**
     * Get the `device-info` response from a Roku device
     * @param host the host or IP address of the Roku
     * @param port the port to use for the ECP request (defaults to 8060)
     */
    public async getDeviceInfo(options?: GetDeviceInfoOptions & { enhance: true }): Promise<DeviceInfo>;
    public async getDeviceInfo(options?: GetDeviceInfoOptions): Promise<DeviceInfoRaw>;
    public async getDeviceInfo(options: GetDeviceInfoOptions) {
        options = this.getOptions(options) as any;

        //if the host is a DNS name, look up the IP address
        try {
            options.host = await util.dnsLookup(options.host);
        } catch (e) {
            //try using the host as-is (it'll probably fail...)
        }

        const url = `http://${options.host}:${options.remotePort}/query/device-info`;

        let response;
        try {
            response = await this.doGetRequest({
                url: url,
                timeout: options.timeout
            });
        } catch (e) {
            if ((e as any)?.results?.response?.headers?.server?.includes('Roku')) {
                throw new errors.EcpNetworkAccessModeDisabledError(`Unable to access device-info because ecp-setting-mode is 'disabled'`, response);
            }
            throw e;
        }
        try {
            const parsedContent = await xml2js.parseStringPromise(response.body, {
                explicitArray: false
            });
            // clone the data onto an object because xml2js somehow makes this object not an object???
            let deviceInfo = {
                ...parsedContent['device-info']
            } as Record<string, any>;

            if (options.enhance) {
                return this.enhanceDeviceInfo(deviceInfo);
            }
            return deviceInfo;
        } catch (e) {
            throw new errors.UnparsableDeviceResponseError('Could not retrieve device info', response);
        }
    }

    /**
     * Get the External Control Protocol (ECP) setting mode of the device. This determines whether
     * the device accepts remote control commands via the ECP API.
     *
     * @param options - Configuration options including host, remotePort, timeout, etc.
     * @returns The ECP setting mode:
     *   - 'enabled': fully enabled and accepting commands
     *   - 'disabled': ECP is disabled (device may still be reachable but ECP commands won't work)
     *   - 'limited': Restricted functionality, text and movement commands only
     *   - 'permissive': Full access for internal networks
     */
    public async getEcpNetworkAccessMode(options: GetDeviceInfoOptions): Promise<EcpNetworkAccessMode> {
        try {
            const deviceInfo = await this.getDeviceInfo(options);
            return deviceInfo.ecpSettingMode;
        } catch (e) {
            if ((e as any)?.results?.response?.headers?.server?.includes('Roku')) {
                return 'disabled';
            }
            throw new errors.UnknownDeviceResponseError('Could not retrieve device ECP setting');
        }

    }

    /**
     * Enhance a raw device-info object into its normalized form. This camel-cases the property names and
     * normalizes each value to its native format (boolean strings to booleans, number strings to numbers,
     * decoding HtmlEntities, etc.). This is the same enhancement `getDeviceInfo` applies when called with
     * `{ enhance: true }`, exposed separately so callers that already have a raw device-info object can
     * enhance it without making another request to the device.
     * @param deviceInfo the raw device-info object to enhance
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
     * Normalize a deviceInfo field value. This includes things like converting boolean strings to booleans, number strings to numbers,
     * decoding HtmlEntities, etc.
     * @param deviceInfo
     */
    public normalizeDeviceInfoFieldValue(value: any) {
        // non-string values have nothing to normalize; return them unchanged
        if (typeof value !== 'string') {
            return value;
        }
        let num: number;
        // convert 'true' and 'false' string values to boolean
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

    public async getDevId(options?: RokuDeployOptions) {
        const deviceInfo = await this.getDeviceInfo(options as any);
        return deviceInfo['keyed-developer-id'];
    }

    public async parseManifest(manifestPath: string): Promise<ManifestData> {
        if (!await this.fsExtra.pathExists(manifestPath)) {
            throw new Error(manifestPath + ' does not exist');
        }

        let manifestContents = await this.fsExtra.readFile(manifestPath, 'utf-8');
        return this.parseManifestFromString(manifestContents);
    }

    public parseManifestFromString(manifestContents: string): ManifestData {
        let manifestLines = manifestContents.split('\n');
        let manifestData: ManifestData = {};
        manifestData.keyIndexes = {};
        manifestData.lineCount = manifestLines.length;
        manifestLines.forEach((line, index) => {
            //anchored to match how Roku reads the manifest: `#` lines are comments, and the key must start the line (Roku doesn't trim leading whitespace)
            let match = /^(\w+)=(.*)$/.exec(line);
            if (match) {
                let key = match[1];
                manifestData[key] = match[2];
                manifestData.keyIndexes[key] = index;
            }
        });

        return manifestData;
    }

    public stringifyManifest(manifestData: ManifestData): string {
        let output = [];

        if (manifestData.keyIndexes && manifestData.lineCount) {
            output.fill('', 0, manifestData.lineCount);

            let key;
            for (key in manifestData) {
                if (key === 'lineCount' || key === 'keyIndexes') {
                    continue;
                }

                let index = manifestData.keyIndexes[key];
                output[index] = `${key}=${manifestData[key]}`;
            }
        } else {
            output = Object.keys(manifestData).map((key) => {
                return `${key}=${manifestData[key]}`;
            });
        }

        return output.join('\n');
    }

    /**
     * Given a path to a folder, zip up that folder and all of its contents
     * @param srcFolder the folder that should be zipped
     * @param zipFilePath the path to the zip that will be created
     * @param preZipCallback a function to call right before every file gets added to the zip
     * @param files a files array used to filter the files from `srcFolder`
     */
    public async zipFolder(srcFolder: string, zipFilePath: string, preFileZipCallback?: (file: StandardizedFileEntry, data: Buffer) => Buffer, files: FileEntry[] = ['**/*']) {
        const filePaths = await this.getFilePaths(files, srcFolder);

        const zip = new JSZip();
        // Allows us to wait until all are done before we build the zip
        const promises = [];
        for (const file of filePaths) {
            const promise = this.fsExtra.readFile(file.src).then((data) => {
                if (preFileZipCallback) {
                    data = preFileZipCallback(file, data);
                }

                const ext = path.extname(file.dest).toLowerCase();
                let compression = 'DEFLATE';

                if (ext === '.jpg' || ext === '.png' || ext === '.jpeg') {
                    compression = 'STORE';
                }
                zip.file(path.relative(srcFolder, path.resolve(srcFolder, file.dest)).replace(/[\\/]/g, '/'), data as any, {
                    compression: compression
                });
            });
            promises.push(promise);
        }
        await Promise.all(promises);
        // level 2 compression seems to be the best balance between speed and file size. Speed matters more since most will be calling squashfs afterwards.
        const content = await zip.generateAsync({ type: 'nodebuffer', compressionOptions: { level: 2 } });
        return this.fsExtra.outputFile(zipFilePath, content);
    }

    public async rebootDevice(options: RokuDeployOptions) {
        options = this.getOptions(options);

        // Get device info to check software version
        const deviceInfo = await this.getDeviceInfo(options as any);
        const softwareVersion = deviceInfo['software-version'];

        // Check if device version is at least 15.0.4
        if (!softwareVersion || semver.lt(semver.coerce(softwareVersion), '15.0.4')) {
            throw new errors.UnsupportedFirmwareVersionError(`Device software version ${softwareVersion} is below the minimum required version 15.0.4 for reboot operation`);
        }

        return this.doPostRequest({
            ...this.generateBaseRequestOptions('plugin_swup', options),
            formData: {
                mysubmit: 'Reboot',
                archive: ''
            }
        });
    }

    public async checkForUpdate(options: RokuDeployOptions) {
        options = this.getOptions(options);

        // Get device info to check software version
        const deviceInfo = await this.getDeviceInfo(options as any);
        const softwareVersion = deviceInfo['software-version'];

        // Check if device version is at least 15.0.4
        if (!softwareVersion || semver.lt(semver.coerce(softwareVersion), '15.0.4')) {
            throw new errors.UnsupportedFirmwareVersionError(`Device software version ${softwareVersion} is below the minimum required version 15.0.4 for check update operation`);
        }

        return this.doPostRequest({
            ...this.generateBaseRequestOptions('plugin_swup', options),
            formData: {
                mysubmit: 'CheckUpdate',
                archive: ''
            }
        });
    }
}

export interface ManifestData {
    [key: string]: any;
    keyIndexes?: Record<string, number>;
    lineCount?: number;
}

export interface BeforeZipCallbackInfo {

    /**
     * Contains an associative array of the parsed values in the manifest
     */
    manifestData: ManifestData;

    /**
     * @deprecated since 3.9.0. use `stagingDir` instead
     */
    stagingFolderPath: string;

    /**
     * The directory where the files were staged
     */
    stagingDir: string;
}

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

export interface RokuMessages {
    errors: string[];
    infos: string[];
    successes: string[];
}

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
export type RokuPackage = RokuPlugin;
export interface ListSideloadedPluginsOptions {

    /**
     * The IP address or hostname of the target Roku device.
     * @example '192.168.1.21'
     */
    host: string;

    /**
     * The password for logging in to the developer portal on the target Roku device
     */
    password: string;

    /**
     * The username for logging in to the developer portal on the target Roku device. Defaults to `'rokudev'`
     */
    username?: string;

    /**
     * The number of milliseconds at which point this request should timeout and return a rejected promise
     */
    timeout?: number;
}

enum RokuMessageType {
    success = 'success',
    info = 'info',
    error = 'error'
}

export const DefaultFiles = [
    'source/**/*.*',
    'components/**/*.*',
    'images/**/*.*',
    'locale/**/*',
    'manifest'
];

export interface HttpResponse {
    response: any;
    body: any;
}

export interface TakeScreenshotOptions {

    /**
     * The IP address or hostname of the target Roku device.
     * @example '192.168.1.21'
     */
    host: string;

    /**
     * The password for logging in to the developer portal on the target Roku device
     */
    password: string;

    /**
     * A full path to the folder where the screenshots should be saved.
     * Will use the OS temp directory by default
     */
    outDir?: string;

    /**
     * The base filename the image file should be given (excluding the extension)
     * The default format looks something like this: screenshot-YYYY-MM-DD-HH.mm.ss.SSS.<jpg|png>
     */
    outFile?: string;
}

export interface ValidateDeveloperPasswordOptions {

    /** The hostname or IP of the Roku device */
    host: string;

    /** The developer password to check */
    password: string;

    /** Defaults to `'rokudev'` */
    username?: string;

    /** Defaults to `80` (the developer web-server port) */
    port?: number;

    /** Milliseconds to wait for each HTTP round-trip. Defaults to `3000`. */
    timeout?: number;
}

export interface GetDeviceInfoOptions {

    /**
     * The hostname or IP address to use for the device-info URL
     */
    host: string;

    /**
     * The port to use to send the device-info request (defaults to the standard 8060 ECP port)
     */
    remotePort?: number;

    /**
     * The number of milliseconds at which point this request should timeout and return a rejected promise
     */
    timeout?: number;

    /**
     * Should the device-info be enhanced by camel-casing the property names and converting boolean strings to booleans and number strings to numbers?
     * @default false
     */
    enhance?: boolean;
}

export type EcpNetworkAccessMode = 'disabled' | 'enabled' | 'limited' | 'permissive';
