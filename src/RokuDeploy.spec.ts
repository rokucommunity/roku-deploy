import * as assert from 'assert';
import { expect } from 'chai';
import * as fsExtra from 'fs-extra';
import type { WriteStream, PathLike } from 'fs-extra';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as JSZip from 'jszip';
import * as child_process from 'child_process';
import * as glob from 'glob';
import type { BeforeZipCallbackInfo } from './RokuDeploy';
import { DefaultFiles, RokuDeploy } from './RokuDeploy';
import { buildDigestAuthorization, httpClient, parseDigestChallenge } from './fetch';
import * as errors from './Errors';
import type { Deferred } from './util';
import { defer, util, standardizePath as s } from './util';
import type { FileEntry, RokuDeployOptions } from './RokuDeployOptions';
import { cwd, expectPathExists, expectPathNotExists, expectThrowsAsync, outDir, rootDir, stagingDir, tempDir, writeFiles } from './testUtils.spec';
import { createSandbox } from 'sinon';
import * as needle from 'needle';
import { request } from './request';
import { PassThrough } from 'stream';

const sinon = createSandbox();

describe('RokuDeploy', () => {
    let rokuDeploy: RokuDeploy;
    let options: RokuDeployOptions;

    let writeStreamPromise: Promise<WriteStream>;
    let writeStreamDeferred: Deferred<WriteStream>;
    let createWriteStreamStub: sinon.SinonStub;

    beforeEach(() => {
        rokuDeploy = new RokuDeploy();
        options = rokuDeploy.getOptions({
            rootDir: rootDir,
            outDir: outDir,
            devId: 'abcde',
            stagingDir: stagingDir,
            signingPassword: '12345',
            host: 'localhost',
            rekeySignedPackage: `${tempDir}/testSignedPackage.pkg`
        });
        options.rootDir = rootDir;
        fsExtra.emptyDirSync(tempDir);
        fsExtra.ensureDirSync(rootDir);
        fsExtra.ensureDirSync(outDir);
        fsExtra.ensureDirSync(stagingDir);
        //most tests depend on a manifest file existing, so write an empty one
        fsExtra.outputFileSync(`${rootDir}/manifest`, '');
        //create the default rekeySignedPackage so createReadStream doesn't leave an open stream to a missing file
        fsExtra.outputFileSync(`${tempDir}/testSignedPackage.pkg`, '');

        writeStreamDeferred = defer<WriteStream>();
        writeStreamPromise = writeStreamDeferred.promise;

        //fake out the write stream function
        createWriteStreamStub = sinon.stub(rokuDeploy.fsExtra, 'createWriteStream').callsFake((filePath: PathLike) => {
            const writeStream = fs.createWriteStream(filePath);
            writeStreamDeferred.tryResolve(writeStream);
            return writeStream;
        });
    });

    afterEach(() => {
        try {
            if (createWriteStreamStub.called && !writeStreamDeferred.isCompleted) {
                writeStreamDeferred.reject('Deferred was never resolved...so rejecting in the afterEach');
            }

            sinon.restore();
            //restore the original working directory
            process.chdir(cwd);
            //delete all temp files
            fsExtra.emptyDirSync(tempDir);
        } catch (e) {
            //not sure why this test fails sometimes in github actions, but hopefully this will mitigate the issue.
            console.error('Error in afterEach:', e);
        }
    });

    after(() => {
        fsExtra.removeSync(tempDir);
    });

    describe('getOutputPkgFilePath', () => {
        it('should return correct path if given basename', () => {
            options.outFile = 'roku-deploy';
            let outputPath = rokuDeploy.getOutputPkgFilePath(options);
            expect(outputPath).to.equal(path.join(path.resolve(options.outDir), options.outFile + '.pkg'));
        });

        it('should return correct path if given outFile option ending in .zip', () => {
            options.outFile = 'roku-deploy.zip';
            let outputPath = rokuDeploy.getOutputPkgFilePath(options);
            expect(outputPath).to.equal(path.join(path.resolve(options.outDir), 'roku-deploy.pkg'));
        });
    });

    describe('getOutputZipFilePath', () => {
        it('should return correct path if given basename', () => {
            options.outFile = 'roku-deploy';
            let outputPath = rokuDeploy.getOutputZipFilePath(options);
            expect(outputPath).to.equal(path.join(path.resolve(options.outDir), options.outFile + '.zip'));
        });

        it('should return correct path if given outFile option ending in .zip', () => {
            options.outFile = 'roku-deploy.zip';
            let outputPath = rokuDeploy.getOutputZipFilePath(options);
            expect(outputPath).to.equal(path.join(path.resolve(options.outDir), 'roku-deploy.zip'));
        });
    });

    describe('doPostRequest', () => {
        it('should not throw an error for a successful request', async () => {
            let body = 'responseBody';
            sinon.stub(request, 'post').callsFake((_, callback) => {
                process.nextTick(callback, undefined, { statusCode: 200 }, body);
                return {} as any;
            });

            let results = await rokuDeploy['doPostRequest']({} as any, true);
            expect(results.body).to.equal(body);
        });

        it('should throw an error for a network error', async () => {
            let error = new Error('Network Error');
            sinon.stub(request, 'post').callsFake((_, callback) => {
                process.nextTick(callback, error);
                return {} as any;
            });

            try {
                await rokuDeploy['doPostRequest']({} as any, true);
            } catch (e) {
                expect(e).to.equal(error);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should throw an error for a wrong response code if verify is true', async () => {
            let body = 'responseBody';
            sinon.stub(request, 'post').callsFake((_, callback) => {
                process.nextTick(callback, undefined, { statusCode: 500 }, body);
                return {} as any;
            });

            try {
                await rokuDeploy['doPostRequest']({} as any, true);
            } catch (e) {
                expect(e).to.be.instanceof(errors.InvalidDeviceResponseCodeError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should not throw an error for a response code if verify is false', async () => {
            let body = 'responseBody';
            sinon.stub(request, 'post').callsFake((_, callback) => {
                process.nextTick(callback, undefined, { statusCode: 500 }, body);
                return {} as any;
            });

            let results = await rokuDeploy['doPostRequest']({} as any, false);
            expect(results.body).to.equal(body);
        });
    });

    describe('doGetRequest', () => {
        it('should not throw an error for a successful request', async () => {
            let body = 'responseBody';
            sinon.stub(request, 'get').callsFake((_, callback) => {
                process.nextTick(callback, undefined, { statusCode: 200 }, body);
                return {} as any;
            });

            let results = await rokuDeploy['doGetRequest']({} as any);
            expect(results.body).to.equal(body);
        });

        it('should throw an error for a network error', async () => {
            let error = new Error('Network Error');
            sinon.stub(request, 'get').callsFake((_, callback) => {
                process.nextTick(callback, error);
                return {} as any;
            });

            try {
                await rokuDeploy['doGetRequest']({} as any);
            } catch (e) {
                expect(e).to.equal(error);
                return;
            }
            assert.fail('Exception should have been thrown');
        });
    });

    describe('error results structure (postman-request compatibility)', () => {
        //These tests drive RokuDeploy through the REAL needle shim (by stubbing the low-level
        //`needle`), then assert the exact shape of the `results`/`response` object attached to
        //each thrown error. roku-deploy historically exposed a `request`/`postman-request`-shaped
        //object here, and consumers read specific paths off it (`results.response.statusCode`,
        //`results.response.headers.server`, `results.response.request.host`, string `results.body`).
        //Getting any of these wrong is a BREAKING API change, so they're pinned down explicitly.

        /** Stub needle.post to deliver the given needle-style response + body */
        function stubNeedlePost(response: any, body: any, error: any = null) {
            return sinon.stub(needle, 'post').callsFake(((url: string, data: any, opts: any, callback: any) => {
                process.nextTick(callback, error, response, body);
                return {} as any;
            }) as any);
        }

        /** Stub needle.get (callback form) to deliver the given needle-style response + body */
        function stubNeedleGet(response: any, body: any, error: any = null) {
            return sinon.stub(needle, 'get').callsFake(((url: string, opts: any, callback: any) => {
                if (callback) {
                    process.nextTick(callback, error, response, body);
                }
                return new PassThrough() as any;
            }) as any);
        }

        describe('UnauthorizedDeviceResponseError (401)', () => {
            it('attaches results with response.statusCode, request.host, and a string body', async () => {
                stubNeedlePost({ statusCode: 401, headers: {} }, Buffer.alloc(0));
                let caught: any;
                try {
                    await rokuDeploy.deleteInstalledChannel({ host: '1.2.3.4', password: 'aaaa' } as any);
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceof(errors.UnauthorizedDeviceResponseError);
                //message embeds the host pulled off results.response.request.host
                expect(caught.message).to.equal(`Unauthorized. Please verify credentials for host '1.2.3.4'`);
                //the postman-style results object
                expect(caught.results).to.be.an('object');
                expect(caught.results.response.statusCode).to.equal(401);
                expect(caught.results.response.request.host).to.equal('1.2.3.4');
                expect(caught.results.response.headers).to.be.an('object');
                expect(caught.results.body).to.be.a('string');
            });

            it('attaches the guaranteed results structure (verified against postman-request 3.17.6)', async () => {
                //The parity harness confirmed the old postman-request build attached `{ response, body }`
                //where `response` is the underlying http.IncomingMessage. The shim reproduces that (it
                //returns needle's IncomingMessage), so we assert the GUARANTEED fields a consumer reads
                //rather than deep-equaling the full IncomingMessage surface (which we intentionally keep).
                const headers = { 'content-length': '0', 'www-authenticate': 'Digest realm="rokudev"' };
                stubNeedlePost({ statusCode: 401, headers: headers }, Buffer.alloc(0));
                let caught: any;
                try {
                    await rokuDeploy.deleteInstalledChannel({ host: '1.2.3.4', password: 'aaaa' } as any);
                } catch (e) {
                    caught = e;
                }
                expect(caught.results.body).to.equal('');
                expect(caught.results.response.statusCode).to.equal(401);
                expect(caught.results.response.headers).to.eql({ 'content-length': '0', 'www-authenticate': 'Digest realm="rokudev"' });
                expect(caught.results.response.body).to.equal('');
                expect(caught.results.response.request.host).to.equal('1.2.3.4');
                expect(caught.results.response.request.href).to.equal('http://1.2.3.4:80/plugin_install');
            });
        });

        describe('InvalidDeviceResponseCodeError (non-200)', () => {
            it('attaches results with the offending statusCode and message', async () => {
                stubNeedlePost({ statusCode: 500, headers: {} }, 'oops');
                let caught: any;
                try {
                    await rokuDeploy.deleteInstalledChannel({ host: '1.2.3.4', password: 'aaaa' } as any);
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceof(errors.InvalidDeviceResponseCodeError);
                expect(caught.message).to.equal('Invalid response code: 500');
                expect(caught.results.response.statusCode).to.equal(500);
                expect(caught.results.body).to.equal('oops');
            });
        });

        describe('UnparsableDeviceResponseError', () => {
            it('is thrown (with results) when the response object is missing', async () => {
                //needle delivers no response object and no body
                stubNeedlePost(undefined, undefined);
                let caught: any;
                try {
                    await rokuDeploy.deleteInstalledChannel({ host: '1.2.3.4', password: 'aaaa' } as any);
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceof(errors.UnparsableDeviceResponseError);
            });
        });

        describe('FailedDeviceResponseError (roku message in body)', () => {
            it('attaches the parsed rokuMessages object (errors/infos/successes)', async () => {
                const body = getFakeResponseBody(`
                    Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);
                `);
                stubNeedlePost({ statusCode: 200, headers: {} }, body);
                let caught: any;
                try {
                    await rokuDeploy.deleteInstalledChannel({ host: '1.2.3.4', password: 'aaaa' } as any);
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceof(errors.FailedDeviceResponseError);
                expect(caught.message).to.equal('Failure: Form Error: "archive" Field Not Found');
                //for this error, `results` is the rokuMessages object, not the http results
                expect(caught.results).to.eql({
                    errors: ['Failure: Form Error: "archive" Field Not Found'],
                    infos: [],
                    successes: []
                });
            });
        });

        describe('getDeviceInfo -> EcpNetworkAccessModeDisabledError', () => {
            it('detects a Roku server header on the error results', async () => {
                //device-info is a GET; a Roku server header on a failing response means ECP is disabled
                stubNeedleGet({ statusCode: 403, headers: { server: 'Roku/12.0' } }, 'forbidden');
                let caught: any;
                try {
                    await rokuDeploy.getDeviceInfo({ host: '1.2.3.4' });
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceof(errors.EcpNetworkAccessModeDisabledError);
            });

            it('does NOT treat a non-Roku server header as ECP-disabled', async () => {
                stubNeedleGet({ statusCode: 500, headers: { server: 'Apache' } }, 'err');
                let caught: any;
                try {
                    await rokuDeploy.getDeviceInfo({ host: '1.2.3.4' });
                } catch (e) {
                    caught = e;
                }
                //the original (InvalidDeviceResponseCodeError from checkRequest) bubbles up, with results intact
                expect(caught).to.be.instanceof(errors.InvalidDeviceResponseCodeError);
                expect(caught.results.response.headers.server).to.equal('Apache');
            });
        });

        describe('publish error mapping', () => {
            beforeEach(() => {
                options.host = '1.2.3.4';
                options.failOnCompileError = true;
                options.retainDeploymentArchive = true;
                //make a dummy zip so publish gets past the file-exists check
                fsExtra.outputFileSync(rokuDeploy.getOutputZipFilePath(options), 'fake-zip-content');
            });

            it('maps a 577 response to UpdateCheckRequiredError', async () => {
                stubNeedlePost({ statusCode: 577, headers: {} }, '');
                let caught: any;
                try {
                    await rokuDeploy.publish(options);
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceof(errors.UpdateCheckRequiredError);
            });

            it('maps an ECONNRESET to ConnectionResetError', async () => {
                const resetError: any = new Error('socket hang up');
                resetError.code = 'ECONNRESET';
                stubNeedlePost(undefined, undefined, resetError);
                let caught: any;
                try {
                    await rokuDeploy.publish(options);
                } catch (e) {
                    caught = e;
                }
                expect(caught).to.be.instanceof(errors.ConnectionResetError);
            });
        });
    });

    describe('getRokuMessagesFromResponseBody', () => {
        it('exits on unknown message type', () => {
            const result = rokuDeploy['getRokuMessagesFromResponseBody'](`
                Shell.create('Roku.Message').trigger('Set message type', 'unknown').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);
            `);
            expect(result).to.eql({
                errors: [],
                infos: [],
                successes: []
            });
        });

        it('pull errors from the response body', () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);
            `);

            let results = rokuDeploy['getRokuMessagesFromResponseBody'](body);
            expect(results).to.eql({
                errors: ['Failure: Form Error: "archive" Field Not Found'],
                infos: [],
                successes: []
            });
        });

        it('pull successes from the response body', () => {
            let body = getFakeResponseBody(`
            Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);
            `);

            let results = rokuDeploy['getRokuMessagesFromResponseBody'](body);
            expect(results).to.eql({
                errors: [],
                infos: [],
                successes: ['Screenshot ok']
            });
        });

        it('pull many messages from the response body', () => {
            let body = getFakeResponseBody(`
            Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'info').trigger('Set message content', 'Some random info message').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);
            `);

            let results = rokuDeploy['getRokuMessagesFromResponseBody'](body);
            expect(results).to.eql({
                errors: ['Failure: Form Error: "archive" Field Not Found'],
                infos: ['Some random info message'],
                successes: ['Screenshot ok']
            });
        });

        it('pull many messages from the response body including json messages', () => {
            let body = getFakeResponseBody(`
            Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'info').trigger('Set message content', 'Some random info message').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);

            var params = JSON.parse('{"messages":[{"text":"Application Received: 2500809 bytes stored.","text_type":"text","type":"success"},{"text":"Install Failure: Error parsing XML component SupportedFeaturesView.xml","text_type":"text","type":"error"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Screenshot ok","text_type":"text","type":"success"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            `);

            let results = rokuDeploy['getRokuMessagesFromResponseBody'](body);
            expect(results).to.eql({
                errors: ['Failure: Form Error: "archive" Field Not Found', 'Install Failure: Error parsing XML component SupportedFeaturesView.xml'],
                infos: ['Some random info message'],
                successes: ['Screenshot ok', 'Application Received: 2500809 bytes stored.']
            });
        });

        it('pull many messages from the response body including json messages and dedupe them', () => {
            let bodyOne = getFakeResponseBody(`
            Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'info').trigger('Set message content', 'Some random info message').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'info').trigger('Set message content', 'Some random info message').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);
            Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Failure: Form Error: "archive" Field Not Found').trigger('Render', node);

            var params = JSON.parse('{"messages":[{"text":"Application Received: 2500809 bytes stored.","text_type":"text","type":"success"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Application Received: 2500809 bytes stored.","text_type":"text","type":"success"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Install Failure: Error parsing XML component SupportedFeaturesView.xml","text_type":"text","type":"error"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Install Failure: Error parsing XML component SupportedFeaturesView.xml","text_type":"text","type":"error"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Some random info message","text_type":"text","type":"info"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Some random info message","text_type":"text","type":"info"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"wont be added","text_type":"text","type":"unknown"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"doesn't look like a roku message","text_type":"text"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"doesn't look like a roku message","type":"info"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"type":"info"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('[]');
            `);

            let resultsOne = rokuDeploy['getRokuMessagesFromResponseBody'](bodyOne);
            expect(resultsOne).to.eql({
                errors: ['Failure: Form Error: "archive" Field Not Found', 'Install Failure: Error parsing XML component SupportedFeaturesView.xml'],
                infos: ['Some random info message'],
                successes: ['Screenshot ok', 'Application Received: 2500809 bytes stored.']
            });

            let bodyTwo = getFakeResponseBody(`
            var params = JSON.parse('{"messages":[{"text":"Application Received: 2500809 bytes stored.","text_type":"text","type":"success"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Application Received: 2500809 bytes stored.","text_type":"text","type":"success"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Install Failure: Error parsing XML component SupportedFeaturesView.xml","text_type":"text","type":"error"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Install Failure: Error parsing XML component SupportedFeaturesView.xml","text_type":"text","type":"error"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Some random info message","text_type":"text","type":"info"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"messages":[{"text":"Some random info message","text_type":"text","type":"info"}],"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            var params = JSON.parse('{"metadata":{"dev_id":"123456789","dev_key":true,"voice_sdk":false},"packages":[]}');
            `);

            let resultsTwo = rokuDeploy['getRokuMessagesFromResponseBody'](bodyTwo);
            expect(resultsTwo).to.eql({
                errors: ['Install Failure: Error parsing XML component SupportedFeaturesView.xml'],
                infos: ['Some random info message'],
                successes: ['Application Received: 2500809 bytes stored.']
            });
        });
    });

    describe('getDeviceInfo', () => {
        const body = `<device-info>
            <udn>29380007-0800-1025-80a4-d83154332d7e</udn>
            <serial-number>123</serial-number>
            <device-id>456</device-id>
            <advertising-id>2cv488ca-d6ec-5222-9304-1925e72d0122</advertising-id>
            <vendor-name>Roku</vendor-name>
            <model-name>Roku Ultra</model-name>
            <model-number>4660X</model-number>
            <model-region>US</model-region>
            <is-tv>false</is-tv>
            <is-stick>false</is-stick>
            <supports-ethernet>true</supports-ethernet>
            <wifi-mac>d8:31:34:33:6d:6e</wifi-mac>
            <wifi-driver>realtek</wifi-driver>
            <has-wifi-extender>false</has-wifi-extender>
            <has-wifi-5G-support>true</has-wifi-5G-support>
            <can-use-wifi-extender>true</can-use-wifi-extender>
            <ethernet-mac>e8:31:34:36:2d:2e</ethernet-mac>
            <network-type>ethernet</network-type>
            <friendly-device-name>Brian's Roku Ultra</friendly-device-name>
            <friendly-model-name>Roku Ultra</friendly-model-name>
            <default-device-name>Roku Ultra - YB0072009656</default-device-name>
            <user-device-name>Brian's Roku Ultra</user-device-name>
            <user-device-location>Hot Tub</user-device-location>
            <build-number>469.30E04170A</build-number>
            <software-version>9.3.0</software-version>
            <software-build>4170</software-build>
            <secure-device>true</secure-device>
            <language>en</language>
            <country>US</country>
            <locale>en_US</locale>
            <time-zone-auto>true</time-zone-auto>
            <time-zone>US/Eastern</time-zone>
            <time-zone-name>United States/Eastern</time-zone-name>
            <time-zone-tz>America/New_York</time-zone-tz>
            <time-zone-offset>-240</time-zone-offset>
            <clock-format>12-hour</clock-format>
            <uptime>19799</uptime>
            <power-mode>PowerOn</power-mode>
            <supports-suspend>false</supports-suspend>
            <supports-find-remote>true</supports-find-remote>
            <find-remote-is-possible>true</find-remote-is-possible>
            <supports-audio-guide>true</supports-audio-guide>
            <supports-rva>true</supports-rva>
            <developer-enabled>true</developer-enabled>
            <keyed-developer-id>789</keyed-developer-id>
            <search-enabled>true</search-enabled>
            <search-channels-enabled>true</search-channels-enabled>
            <voice-search-enabled>true</voice-search-enabled>
            <notifications-enabled>true</notifications-enabled>
            <notifications-first-use>false</notifications-first-use>
            <supports-private-listening>true</supports-private-listening>
            <headphones-connected>false</headphones-connected>
            <supports-ecs-textedit>true</supports-ecs-textedit>
            <supports-ecs-microphone>true</supports-ecs-microphone>
            <supports-wake-on-wlan>false</supports-wake-on-wlan>
            <has-play-on-roku>true</has-play-on-roku>
            <has-mobile-screensaver>true</has-mobile-screensaver>
            <support-url>roku.com/support</support-url>
            <grandcentral-version>3.1.39</grandcentral-version>
            <trc-version>3.0</trc-version>
            <trc-channel-version>2.9.42</trc-channel-version>
            <av-sync-calibration-enabled>3.0</av-sync-calibration-enabled>
            <davinci-version>2.8.20</davinci-version>
            <brightscript-debugger-version>3.2.0</brightscript-debugger-version>
            <has-hands-free-voice-remote>false</has-hands-free-voice-remote>
            <mobile-has-live-tv>true</mobile-has-live-tv>
            <network-name>Plumb-5G</network-name>
            <supports-airplay>true</supports-airplay>
            <supports-audio-settings>false</supports-audio-settings>
            <ui-resolution>1080p</ui-resolution>
        </device-info>`;

        it('should return device info matching what was returned by ECP', async () => {
            mockDoGetRequest(body);
            const deviceInfo = await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
            expect(deviceInfo['serial-number']).to.equal('123');
            expect(deviceInfo['device-id']).to.equal('456');
            expect(deviceInfo['keyed-developer-id']).to.equal('789');
        });

        it('should default to port 8060 if not provided', async () => {
            const stub = mockDoGetRequest(body);
            await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
            expect(stub.getCall(0).args[0].url).to.eql('http://1.1.1.1:8060/query/device-info');
        });

        it('should use given port if provided', async () => {
            const stub = mockDoGetRequest(body);
            await rokuDeploy.getDeviceInfo({ host: '1.1.1.1', remotePort: 9999 });
            expect(stub.getCall(0).args[0].url).to.eql('http://1.1.1.1:9999/query/device-info');
        });


        it('does not crash when sanitizing fields that are not defined', async () => {
            mockDoGetRequest(`
                <device-info>
                    <udn>29380007-0800-1025-80a4-d83154332d7e</udn>
                </device-info>
                `);
            const result = await rokuDeploy.getDeviceInfo({ host: '192.168.1.10', remotePort: 8060, enhance: true });
            expect(result.isStick).not.to.exist;
        });

        it('returns kebab-case by default', async () => {
            mockDoGetRequest(`
                <device-info>
                    <has-mobile-screensaver>true</has-mobile-screensaver>
                </device-info>
                `);
            const result = await rokuDeploy.getDeviceInfo({ host: '192.168.1.10' });
            expect(result['has-mobile-screensaver']).to.eql('true');
        });

        it('should sanitize additional data when the host+param+format signature is triggered', async () => {
            mockDoGetRequest(body);
            const result = await rokuDeploy.getDeviceInfo({ host: '192.168.1.10', remotePort: 8060, enhance: true });
            expect(result).to.include({
                // make sure the number fields are turned into numbers
                softwareBuild: 4170,
                uptime: 19799,
                trcVersion: 3.0,
                timeZoneOffset: -240,

                // string booleans should be turned into booleans
                isTv: false,
                isStick: false,
                supportsEthernet: true,
                hasWifiExtender: false,
                hasWifi5GSupport: true,
                secureDevice: true,
                timeZoneAuto: true,
                supportsSuspend: false,
                supportsFindRemote: true,
                findRemoteIsPossible: true,
                supportsAudioGuide: true,
                supportsRva: true,
                developerEnabled: true,
                searchEnabled: true,
                searchChannelsEnabled: true,
                voiceSearchEnabled: true,
                notificationsEnabled: true,
                notificationsFirstUse: false,
                supportsPrivateListening: true,
                headphonesConnected: false,
                supportsEcsTextedit: true,
                supportsEcsMicrophone: true,
                supportsWakeOnWlan: false,
                hasPlayOnRoku: true,
                hasMobileScreensaver: true
            });
        });

        it('converts keys to camel case when enabled', async () => {
            mockDoGetRequest(body);
            const result = await rokuDeploy.getDeviceInfo({ host: '192.168.1.10', remotePort: 8060, enhance: true });
            const props = [
                'udn',
                'serialNumber',
                'deviceId',
                'advertisingId',
                'vendorName',
                'modelName',
                'modelNumber',
                'modelRegion',
                'isTv',
                'isStick',
                'mobileHasLiveTv',
                'uiResolution',
                'supportsEthernet',
                'wifiMac',
                'wifiDriver',
                'hasWifiExtender',
                'hasWifi5GSupport',
                'canUseWifiExtender',
                'ethernetMac',
                'networkType',
                'networkName',
                'friendlyDeviceName',
                'friendlyModelName',
                'defaultDeviceName',
                'userDeviceName',
                'userDeviceLocation',
                'buildNumber',
                'softwareVersion',
                'softwareBuild',
                'secureDevice',
                'language',
                'country',
                'locale',
                'timeZoneAuto',
                'timeZone',
                'timeZoneName',
                'timeZoneTz',
                'timeZoneOffset',
                'clockFormat',
                'uptime',
                'powerMode',
                'supportsSuspend',
                'supportsFindRemote',
                'findRemoteIsPossible',
                'supportsAudioGuide',
                'supportsRva',
                'hasHandsFreeVoiceRemote',
                'developerEnabled',
                'keyedDeveloperId',
                'searchEnabled',
                'searchChannelsEnabled',
                'voiceSearchEnabled',
                'notificationsEnabled',
                'notificationsFirstUse',
                'supportsPrivateListening',
                'headphonesConnected',
                'supportsAudioSettings',
                'supportsEcsTextedit',
                'supportsEcsMicrophone',
                'supportsWakeOnWlan',
                'supportsAirplay',
                'hasPlayOnRoku',
                'hasMobileScreensaver',
                'supportUrl',
                'grandcentralVersion',
                'trcVersion',
                'trcChannelVersion',
                'davinciVersion',
                'avSyncCalibrationEnabled',
                'brightscriptDebuggerVersion'
            ];
            expect(
                Object.keys(result).sort()
            ).to.eql(
                props.sort()
            );
        });

        it('should throw our error on failure', async () => {
            mockDoGetRequest();
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
            } catch (e) {
                expect(e).to.be.instanceof(errors.UnparsableDeviceResponseError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('handles all error scenarios in catch block', async () => {
            const doGetRequestStub = sinon.stub(rokuDeploy as any, 'doGetRequest');

            doGetRequestStub.rejects({ results: { response: { headers: { server: 'Roku' } } } });
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect(e).to.be.instanceof(errors.EcpNetworkAccessModeDisabledError);
            }

            doGetRequestStub.rejects({ results: { response: { headers: { server: 'Apache' } } } });
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect((e as any).results.response.headers.server).to.equal('Apache');
            }

            doGetRequestStub.rejects({ results: { response: { headers: {} } } });
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect((e as any).results.response.headers.server).to.be.undefined;
            }

            doGetRequestStub.rejects({ results: { response: { headers: { server: null } } } });
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect((e as any).results.response.headers.server).to.be.null;
            }

            doGetRequestStub.rejects({ results: { response: {} } });
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect((e as any).results.response.headers).to.be.undefined;
            }

            doGetRequestStub.rejects({ results: {} });
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect((e as any).results.response).to.be.undefined;
            }

            doGetRequestStub.rejects({});
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect((e as any).results).to.be.undefined;
            }

            const err = new Error('Network error');
            doGetRequestStub.rejects(err);
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect(e).to.equal(err);
            }

            // eslint-disable-next-line prefer-promise-reject-errors
            doGetRequestStub.callsFake(() => Promise.reject(null));
            try {
                await rokuDeploy.getDeviceInfo({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect(e).to.be.null;
            }
        });
    });

    describe('getEcpNetworkAccessMode', () => {
        it('returns ecpSettingMode from device info', async () => {
            sinon.stub(rokuDeploy, 'getDeviceInfo').resolves({ ecpSettingMode: 'enabled' });
            const result = await rokuDeploy.getEcpNetworkAccessMode({ host: '1.1.1.1' });
            expect(result).to.equal('enabled');
        });

        it(`returns 'disabled' when response header had Roku in it`, async () => {
            const getDeviceInfoStub = sinon.stub(rokuDeploy, 'getDeviceInfo');
            getDeviceInfoStub.rejects({ results: { response: { headers: { server: 'Roku' } } } });
            expect(await rokuDeploy.getEcpNetworkAccessMode({ host: '1.1.1.1' })).to.equal('disabled');
        });

        it('handles all error scenarios in catch block', async () => {
            const getDeviceInfoStub = sinon.stub(rokuDeploy, 'getDeviceInfo');
            async function doTest(rejectionValue: any) {
                getDeviceInfoStub.rejects(rejectionValue);
                try {
                    await rokuDeploy.getEcpNetworkAccessMode({ host: '1.1.1.1' });
                    assert.fail('Exception should have been thrown');
                } catch (e) {
                    expect(e).to.be.instanceof(errors.UnknownDeviceResponseError);
                }
            }

            await doTest({ results: { response: { headers: { server: 'Apache' } } } });
            await doTest({ results: { response: { headers: {} } } });
            await doTest({ results: { response: { headers: { server: null } } } });
            await doTest({ results: { response: {} } });
            await doTest({ results: {} });
            await doTest({});
            await doTest(new Error('Network error'));
        });

        it('handles null error from rejected promise', async () => {
            const getDeviceInfoStub = sinon.stub(rokuDeploy, 'getDeviceInfo');
            getDeviceInfoStub.callsFake(() => Promise.reject(null));
            try {
                await rokuDeploy.getEcpNetworkAccessMode({ host: '1.1.1.1' });
                assert.fail('Exception should have been thrown');
            } catch (e) {
                expect(e).to.be.instanceof(errors.UnknownDeviceResponseError);
            }
        });
    });

    describe('enhanceDeviceInfo', () => {
        it('camel-cases keys and normalizes values', () => {
            const result = rokuDeploy.enhanceDeviceInfo({
                'serial-number': 'abc123',
                'software-build': '4170',
                'uptime': '19799',
                'is-tv': 'false',
                'supports-ethernet': 'true',
                'support-url': '3&amp;4'
            });
            expect(result).to.eql({
                serialNumber: 'abc123',
                softwareBuild: 4170,
                uptime: 19799,
                isTv: false,
                supportsEthernet: true,
                supportUrl: '3&4'
            });
        });

        it('produces the same result as getDeviceInfo with enhance enabled', async () => {
            const deviceInfoBody = `<device-info>
                <serial-number>abc123</serial-number>
                <software-build>4170</software-build>
                <is-tv>false</is-tv>
                <developer-enabled>true</developer-enabled>
                <support-url>3&amp;4</support-url>
            </device-info>`;

            mockDoGetRequest(deviceInfoBody);
            const enhanced = await rokuDeploy.getDeviceInfo({ host: '192.168.1.10', remotePort: 8060, enhance: true });
            const raw = await rokuDeploy.getDeviceInfo({ host: '192.168.1.10', remotePort: 8060 });

            expect(rokuDeploy.enhanceDeviceInfo(raw)).to.eql(enhanced);
        });

        it('returns an empty object for an empty input', () => {
            expect(rokuDeploy.enhanceDeviceInfo({})).to.eql({});
        });
    });

    describe('normalizeDeviceInfoFieldValue', () => {
        it('converts normal values', () => {
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('true')).to.eql(true);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('false')).to.eql(false);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('1')).to.eql(1);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('1.2')).to.eql(1.2);
            //it'll trim whitespace too
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(' 1.2')).to.eql(1.2);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(' 1.2 ')).to.eql(1.2);
        });

        it('leaves invalid numbers as strings', () => {
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('v1.2.3')).to.eql('v1.2.3');
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('1.2.3-alpha.1')).to.eql('1.2.3-alpha.1');
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('123Four')).to.eql('123Four');
        });

        it('decodes HTML entities', () => {
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('3&4')).to.eql('3&4');
            expect(rokuDeploy.normalizeDeviceInfoFieldValue('3&amp;4')).to.eql('3&4');
        });

        it('returns non-string values unchanged', () => {
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(42)).to.eql(42);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(0)).to.eql(0);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(true)).to.eql(true);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(false)).to.eql(false);
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(null)).to.be.null;
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(undefined)).to.be.undefined;
            const obj = { name: 'roku' };
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(obj)).to.equal(obj);
            const arr = [1, 2, 3];
            expect(rokuDeploy.normalizeDeviceInfoFieldValue(arr)).to.equal(arr);
        });
    });


    describe('getDevId', () => {
        it('should return the current Dev ID if successful', async () => {
            const expectedDevId = 'expectedDevId';
            const body = `<device-info>
                <keyed-developer-id>${expectedDevId}</keyed-developer-id>
            </device-info>`;
            mockDoGetRequest(body);
            options.devId = expectedDevId;
            let devId = await rokuDeploy.getDevId(options);
            expect(devId).to.equal(expectedDevId);
        });
    });

    describe('copyToStaging', () => {
        it('throws exceptions on missing stagingPath', async () => {
            await expectThrowsAsync(
                rokuDeploy['copyToStaging']([], undefined)
            );
        });

        it('computes absolute path for all operations', async () => {
            const ensureDirPaths = [];
            sinon.stub(rokuDeploy.fsExtra, 'ensureDir').callsFake((p) => {
                ensureDirPaths.push(p);
                return Promise.resolve;
            });
            const copyPaths = [] as Array<{ src: string; dest: string }>;
            sinon.stub(rokuDeploy.fsExtra as any, 'copy').callsFake((src, dest) => {
                copyPaths.push({ src: src as string, dest: dest as string });
                return Promise.resolve();
            });

            await rokuDeploy['copyToStaging']([
                {
                    src: s`${rootDir}/source/main.brs`,
                    dest: 'source/main.brs'
                }, {
                    src: s`${rootDir}/components/a/b/c/comp1.xml`,
                    dest: 'components/a/b/c/comp1.xml'
                }
            ], stagingDir);

            expect(ensureDirPaths).to.eql([
                s`${stagingDir}/source`,
                s`${stagingDir}/components/a/b/c`
            ]);

            expect(copyPaths).to.eql([
                {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`${stagingDir}/source/main.brs`
                }, {
                    src: s`${rootDir}/components/a/b/c/comp1.xml`,
                    dest: s`${stagingDir}/components/a/b/c/comp1.xml`
                }
            ]);
        });

        it('does not double-up the path when dest is absolute', async () => {
            const copyPaths = [] as Array<{ src: string; dest: string }>;
            sinon.stub(rokuDeploy.fsExtra, 'ensureDir').returns(Promise.resolve() as any);
            sinon.stub(rokuDeploy.fsExtra as any, 'copy').callsFake((src, dest) => {
                copyPaths.push({ src: src as string, dest: dest as string });
                return Promise.resolve();
            });

            const absoluteDest = s`${stagingDir}/source/main.brs`;
            await rokuDeploy['copyToStaging']([{
                src: s`${rootDir}/source/main.brs`,
                dest: absoluteDest
            }], stagingDir);

            // path.resolve(stagingDir, absoluteDest) returns absoluteDest unchanged,
            // whereas the old `${stagingDir}/${absoluteDest}` would produce a doubled path
            expect(copyPaths[0].dest).to.equal(absoluteDest);
        });

        it('copies to stagingDir root when dest is undefined', async () => {
            const copyPaths = [] as Array<{ src: string; dest: string }>;
            sinon.stub(rokuDeploy.fsExtra, 'ensureDir').returns(Promise.resolve() as any);
            sinon.stub(rokuDeploy.fsExtra as any, 'copy').callsFake((src, dest) => {
                copyPaths.push({ src: src as string, dest: dest as string });
                return Promise.resolve();
            });

            await rokuDeploy['copyToStaging']([{
                src: s`${rootDir}/source/main.brs`,
                dest: undefined
            }], stagingDir);

            expect(copyPaths[0].dest).to.equal(s`${stagingDir}`);
        });
    });

    describe('zipPackage', () => {
        it('should throw error when manifest is missing', async () => {
            let err;
            try {
                options.stagingDir = s`${tempDir}/path/to/nowhere`;
                fsExtra.ensureDirSync(options.stagingDir);
                await rokuDeploy.zipPackage(options);
            } catch (e) {
                err = (e as Error);
            }
            expect(err?.message.startsWith('Cannot zip'), `Unexpected error message: "${err.message}"`).to.be.true;
        });

        it('should throw error when manifest is missing and stagingDir does not exist', async () => {
            let err;
            try {
                options.stagingDir = s`${tempDir}/path/to/nowhere`;
                await rokuDeploy.zipPackage(options);
            } catch (e) {
                err = (e as Error);
            }
            expect(err).to.exist;
            expect(err.message.startsWith('Cannot zip'), `Unexpected error message: "${err.message}"`).to.be.true;
        });

    });

    describe('createPackage', () => {
        it('works with custom stagingDir', async () => {
            let opts = {
                ...options,
                files: [
                    'manifest'
                ],
                stagingDir: '.tmp/dist'
            };
            await rokuDeploy.createPackage(opts);
            expectPathExists(rokuDeploy.getOutputZipFilePath(opts));
        });

        it('should throw error when no files were found to copy', async () => {
            await assertThrowsAsync(async () => {
                options.files = [];
                await rokuDeploy.createPackage(options);
            });
        });

        it('should create package in proper directory', async () => {
            await rokuDeploy.createPackage({
                ...options,
                files: [
                    'manifest'
                ]
            });
            expectPathExists(rokuDeploy.getOutputZipFilePath(options));
        });

        it('should only include the specified files', async () => {
            const files = ['manifest'];
            options.files = files;
            await rokuDeploy.createPackage(options);
            const data = fsExtra.readFileSync(rokuDeploy.getOutputZipFilePath(options));
            const zip = await JSZip.loadAsync(data as any);

            for (const file of files) {
                const zipFileContents = await zip.file(file.toString()).async('string');
                const sourcePath = path.join(options.rootDir, file);
                const incomingContents = fsExtra.readFileSync(sourcePath, 'utf8');
                expect(zipFileContents).to.equal(incomingContents);
            }
        });

        it('generates full package with defaults', async () => {
            const filePaths = writeFiles(rootDir, [
                'components/components/Loader/Loader.brs',
                'images/splash_hd.jpg',
                'source/main.brs',
                'manifest'
            ]);
            await rokuDeploy.createPackage({
                ...options,
                //target a subset of the files to make the test faster
                files: filePaths
            });

            const data = fsExtra.readFileSync(rokuDeploy.getOutputZipFilePath(options));
            const zip = await JSZip.loadAsync(data as any);

            for (const file of filePaths) {
                const zipFileContents = await zip.file(file.toString())?.async('string');
                const sourcePath = path.join(options.rootDir, file);
                const incomingContents = fsExtra.readFileSync(sourcePath, 'utf8');
                expect(zipFileContents).to.equal(incomingContents);
            }
        });

        it('should retain the staging directory when told to', async () => {
            let stagingDirValue = await rokuDeploy.prepublishToStaging({
                ...options,
                files: [
                    'manifest'
                ]
            });
            expectPathExists(stagingDirValue);
            options.retainStagingDir = true;
            await rokuDeploy.zipPackage(options);
            expectPathExists(stagingDirValue);
        });

        it('should call our callback with correct information', async () => {
            fsExtra.outputFileSync(`${rootDir}/manifest`, 'major_version=1');

            let spy = sinon.spy((info: BeforeZipCallbackInfo) => {
                expectPathExists(info.stagingDir);
                expect(info.manifestData.major_version).to.equal('1');
            });

            await rokuDeploy.createPackage(options, spy);

            if (spy.notCalled) {
                assert.fail('Callback not called');
            }
        });

        it('should wait for promise returned by pre-zip callback', async () => {
            fsExtra.outputFileSync(`${rootDir}/manifest`, '');
            let count = 0;
            await rokuDeploy.createPackage({
                ...options,
                files: ['manifest']
            }, (info) => {
                return Promise.resolve().then(() => {
                    count++;
                }).then(() => {
                    count++;
                });
            });
            expect(count).to.equal(2);
        });

        it('should increment the build number if requested', async () => {
            fsExtra.outputFileSync(`${rootDir}/manifest`, `build_version=0`);
            options.incrementBuildNumber = true;
            //make the zipping immediately resolve
            sinon.stub(rokuDeploy, 'zipPackage').returns(Promise.resolve());
            let beforeZipInfo: BeforeZipCallbackInfo;
            await rokuDeploy.createPackage({
                ...options,
                files: ['manifest']
            }, (info) => {
                beforeZipInfo = info;
            });
            expect(beforeZipInfo.manifestData.build_version).to.not.equal('0');
        });

        it('should not increment the build number if not requested', async () => {
            fsExtra.outputFileSync(`${rootDir}/manifest`, `build_version=0`);
            options.incrementBuildNumber = false;
            await rokuDeploy.createPackage({
                ...options,
                files: [
                    'manifest'
                ]
            }, (info) => {
                expect(info.manifestData.build_version).to.equal('0');
            });
        });
    });

    it('runs via the command line using the rokudeploy.json file', function test() {
        this.timeout(60_000);
        //build the project
        child_process.execSync(`npm run build`, { stdio: 'inherit' });
        child_process.execSync(`node dist/index.js`, { stdio: 'inherit' });
    });

    describe('generateBaseRequestOptions', () => {
        it('uses default port', () => {
            expect(rokuDeploy['generateBaseRequestOptions']('a_b_c', { host: '1.2.3.4' }).url).to.equal('http://1.2.3.4:80/a_b_c');
        });

        it('uses overridden port', () => {
            expect(rokuDeploy['generateBaseRequestOptions']('a_b_c', { host: '1.2.3.4', packagePort: 999 }).url).to.equal('http://1.2.3.4:999/a_b_c');
        });
    });

    describe('pressHomeButton', () => {
        it('rejects promise on error', () => {
            //intercept the post requests
            sinon.stub(request, 'post').callsFake((_, callback) => {
                process.nextTick(callback, new Error());
                return {} as any;
            });
            return rokuDeploy.pressHomeButton({}).then(() => {
                assert.fail('Should have rejected the promise');
            }, () => {
                expect(true).to.be.true;
            });
        });

        it('uses default port', async () => {
            const promise = new Promise<void>((resolve) => {
                sinon.stub(<any>rokuDeploy, 'doPostRequest').callsFake((opts: any) => {
                    expect(opts.url).to.equal('http://1.2.3.4:8060/keypress/Home');
                    resolve();
                });
            });
            await rokuDeploy.pressHomeButton('1.2.3.4');
            await promise;
        });

        it('uses overridden port', async () => {
            const promise = new Promise<void>((resolve) => {
                sinon.stub(<any>rokuDeploy, 'doPostRequest').callsFake((opts: any) => {
                    expect(opts.url).to.equal('http://1.2.3.4:987/keypress/Home');
                    resolve();
                });
            });
            await rokuDeploy.pressHomeButton('1.2.3.4', 987);
            await promise;
        });

        it('uses default timeout', async () => {
            const promise = new Promise<void>((resolve) => {
                sinon.stub(<any>rokuDeploy, 'doPostRequest').callsFake((opts: any) => {
                    expect(opts.url).to.equal('http://1.2.3.4:8060/keypress/Home');
                    expect(opts.timeout).to.equal(150000);
                    resolve();
                });
            });
            await rokuDeploy.pressHomeButton('1.2.3.4');
            await promise;
        });

        it('uses overridden timeout', async () => {
            const promise = new Promise<void>((resolve) => {

                sinon.stub(<any>rokuDeploy, 'doPostRequest').callsFake((opts: any) => {
                    expect(opts.url).to.equal('http://1.2.3.4:987/keypress/Home');
                    expect(opts.timeout).to.equal(1000);
                    resolve();
                });
            });
            await rokuDeploy.pressHomeButton('1.2.3.4', 987, 1000);
            await promise;
        });
    });

    let fileCounter = 1;
    describe('publish', () => {
        beforeEach(() => {
            options.host = '0.0.0.0';

            //make a dummy output file...we don't care what's in it
            options.outFile = `temp${fileCounter++}.zip`;
            try {
                fsExtra.outputFileSync(`${options.outDir}/${options.outFile}`, 'asdf');
            } catch (e) { }
        });

        it('uses overridden route', async () => {
            const stub = mockDoPostRequest();
            await rokuDeploy.publish({
                ...options,
                packageUploadOverrides: {
                    route: 'alt_path'
                }
            });
            expect(stub.getCall(0).args[0].url).to.eql('http://0.0.0.0:80/alt_path');
        });

        it('overrides formData', async () => {
            const stub = mockDoPostRequest();
            await rokuDeploy.publish({
                ...options,
                remoteDebug: true,
                packageUploadOverrides: {
                    formData: {
                        remotedebug: null,
                        newfield: 'here'
                    }
                }
            });
            expect(stub.getCall(0).args[0].formData).to.include({
                newfield: 'here'
            }).and.to.not.haveOwnProperty('remotedebug');
        });

        it('does not delete the archive by default', async () => {
            let zipPath = `${options.outDir}/${options.outFile}`;

            mockDoPostRequest();

            //the file should exist
            expect(fsExtra.pathExistsSync(zipPath)).to.be.true;
            await rokuDeploy.publish(options);
            //the file should still exist
            expect(fsExtra.pathExistsSync(zipPath)).to.be.true;
        });

        it('deletes the archive when configured', async () => {
            let zipPath = `${options.outDir}/${options.outFile}`;

            mockDoPostRequest();

            //the file should exist
            expect(fsExtra.pathExistsSync(zipPath)).to.be.true;
            await rokuDeploy.publish({ ...options, retainDeploymentArchive: false });
            //the file should not exist
            expect(fsExtra.pathExistsSync(zipPath)).to.be.false;
            //the out folder should also be deleted since it's empty
        });

        it('failure to close read stream does not crash', async () => {
            const orig = rokuDeploy.fsExtra.createReadStream;
            //wrap the stream.close call so we can throw
            sinon.stub(rokuDeploy.fsExtra, 'createReadStream').callsFake((pathLike) => {
                const stream = orig.call(rokuDeploy.fsExtra, pathLike);
                const originalClose = stream.close;
                stream.close = () => {
                    originalClose.call(stream);
                    throw new Error('Crash!');
                };
                return stream;
            });

            let zipPath = `${options.outDir}/${options.outFile}`;

            mockDoPostRequest();

            //the file should exist
            expect(fsExtra.pathExistsSync(zipPath)).to.be.true;
            await rokuDeploy.publish({ ...options, retainDeploymentArchive: false });
            //the file should not exist
            expect(fsExtra.pathExistsSync(zipPath)).to.be.false;
            //the out folder should also be deleted since it's empty
        });

        it('fails when the zip file is missing', async () => {
            options.outFile = 'fileThatDoesNotExist.zip';
            await expectThrowsAsync(async () => {
                await rokuDeploy.publish(options);
            }, `Cannot publish because file does not exist at '${rokuDeploy.getOutputZipFilePath(options)}'`);
        });

        it('fails when no host is provided', () => {
            expectPathNotExists('rokudeploy.json');
            return rokuDeploy.publish({ host: undefined }).then(() => {
                assert.fail('Should not have succeeded');
            }, () => {
                expect(true).to.be.true;
            });
        });

        it('throws when package upload fails', async () => {
            //intercept the post requests
            sinon.stub(request, 'post').callsFake((data: any, callback: any) => {
                if (data.url === `http://${options.host}/plugin_install`) {
                    process.nextTick(() => {
                        callback(new Error('Failed to publish to server'));
                    });
                } else {
                    process.nextTick(callback);
                }
                return {} as any;
            });

            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                assert.ok('Exception was thrown as expected');
                return;
            }
            assert.fail('Should not have succeeded');
        });

        it('rejects as CompileError when initial replace fails', () => {
            options.failOnCompileError = true;
            mockDoPostRequest(`
                Install Failure: Compilation Failed.
                Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Install Failure: Compilation Failed').trigger('Render', node);
            `);

            return rokuDeploy.publish(options).then(() => {
                assert.fail('Should not have succeeded due to roku server compilation failure');
            }, (err) => {
                expect(err).to.be.instanceOf(errors.CompileError);
            });
        });

        it('rejects as CompileError when initial replace fails', () => {
            options.failOnCompileError = true;
            mockDoPostRequest(`
                Install Failure: Compilation Failed.
                Shell.create('Roku.Message').trigger('Set message type', 'error').trigger('Set message content', 'Install Failure: Compilation Failed').trigger('Render', node);
            `);

            return rokuDeploy.publish(options).then(() => {
                assert.fail('Should not have succeeded due to roku server compilation failure');
            }, (err) => {
                expect(err).to.be.instanceOf(errors.CompileError);
            });
        });

        it('rejects when response contains compile error wording', () => {
            options.failOnCompileError = true;
            let body = 'Install Failure: Compilation Failed.';
            mockDoPostRequest(body);

            return rokuDeploy.publish(options).then(() => {
                assert.fail('Should not have succeeded due to roku server compilation failure');
            }, (err) => {
                expect(err.message).to.equal('Compile error');
                expect(true).to.be.true;
            });
        });

        it('checkRequest handles edge case', () => {
            function doTest(results, hostValue = undefined) {
                let error: Error;
                try {
                    rokuDeploy['checkRequest'](results);
                } catch (e) {
                    error = e as any;
                }
                expect(error.message).to.eql(`Unauthorized. Please verify credentials for host '${hostValue}'`);
            }
            doTest({ body: 'something', response: { statusCode: 401, request: { host: '1.1.1.1' } } }, '1.1.1.1');
            doTest({ body: 'something', response: { statusCode: 401, request: { host: undefined } } });
            doTest({ body: 'something', response: { statusCode: 401, request: undefined } });
        });

        it('rejects when response contains invalid password status code', () => {
            options.failOnCompileError = true;
            mockDoPostRequest('', 401);

            return rokuDeploy.publish(options).then(() => {
                assert.fail('Should not have succeeded due to roku server compilation failure');
            }, (err) => {
                expect(err.message).to.be.a('string').and.satisfy(msg => msg.startsWith('Unauthorized. Please verify credentials for host'));
                expect(true).to.be.true;
            });
        });

        it('rejects when response contains update device messaging', async () => {
            options.failOnCompileError = true;
            mockDoPostRequest(`'Failed to check for software update'`, 200);

            try {
                await rokuDeploy.publish(options);
                assert.fail('Should not have succeeded due to roku server compilation failure');
            } catch (err) {
                expect((err as any).message).to.eql(
                    errors.UpdateCheckRequiredError.MESSAGE
                );
            }
        });

        it('appends an undersized-zip hint when the response body reports a corrupt zip', async () => {
            //the dummy zip written in beforeEach ('asdf') is well below the minimum installable size
            mockDoPostRequest('Install Failure: Unzip failed. Invalid or corrupt zip archive.');

            const zipSize = fsExtra.statSync(rokuDeploy.getOutputZipFilePath(options)).size;
            await expectThrowsAsync(
                rokuDeploy.publish(options),
                `Failed to publish: Install Failure: Unzip failed. Invalid or corrupt zip archive. ` +
                `The supplied zip is ${zipSize} bytes, and zips smaller than ${RokuDeploy.MINIMUM_INSTALLABLE_ZIP_SIZE} bytes often cause this.`
            );
        });

        it('appends an undersized-zip hint when the upload throws a corrupt-zip error', async () => {
            sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake(() => {
                return Promise.reject(new Error('Install Failure: Unzip failed. Invalid or corrupt zip archive.'));
            });

            const zipSize = fsExtra.statSync(rokuDeploy.getOutputZipFilePath(options)).size;
            let thrown: Error;
            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                thrown = e as Error;
            }
            expect(thrown?.message).to.contain('Invalid or corrupt zip archive');
            expect(thrown?.message).to.contain(`The supplied zip is ${zipSize} bytes`);
        });

        it('appends an undersized-zip hint when the thrown error carries the corrupt-zip text in results.body', async () => {
            sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake(() => {
                const err: any = new Error('some generic failure');
                err.results = { body: 'Install Failure: Unzip failed. Invalid or corrupt zip archive.' };
                return Promise.reject(err);
            });

            const zipSize = fsExtra.statSync(rokuDeploy.getOutputZipFilePath(options)).size;
            let thrown: Error;
            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                thrown = e as Error;
            }
            expect(thrown?.message).to.contain(`The supplied zip is ${zipSize} bytes`);
        });

        it('does NOT append a hint to a thrown corrupt-zip error when the zip is large enough', async () => {
            fsExtra.outputFileSync(rokuDeploy.getOutputZipFilePath(options), 'a'.repeat(RokuDeploy.MINIMUM_INSTALLABLE_ZIP_SIZE));
            sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake(() => {
                return Promise.reject(new Error('Install Failure: Unzip failed. Invalid or corrupt zip archive.'));
            });

            let thrown: Error;
            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                thrown = e as Error;
            }
            //error is rethrown unchanged (no size hint appended)
            expect(thrown?.message).to.equal('Install Failure: Unzip failed. Invalid or corrupt zip archive.');
        });

        it('rethrows a non-corrupt-zip upload error unchanged', async () => {
            sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake(() => {
                return Promise.reject(new Error('some unrelated failure'));
            });

            let thrown: Error;
            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                thrown = e as Error;
            }
            expect(thrown?.message).to.equal('some unrelated failure');
        });

        it('does NOT append a hint when a corrupt-zip response comes from a large-enough zip', async () => {
            //overwrite the dummy zip with one at/above the minimum installable size
            fsExtra.outputFileSync(rokuDeploy.getOutputZipFilePath(options), 'a'.repeat(RokuDeploy.MINIMUM_INSTALLABLE_ZIP_SIZE));
            mockDoPostRequest('Install Failure: Unzip failed. Invalid or corrupt zip archive.');

            //no hint => the corrupt-zip body is not turned into a thrown error, so publish resolves normally
            const result = await rokuDeploy.publish(options);
            expect(result.message).to.equal('Successful deploy');
        });

        it('getUndersizedZipHint returns empty string when the zip cannot be stat-ed', () => {
            expect(rokuDeploy['getUndersizedZipHint']('/does/not/exist.zip')).to.equal('');
        });

        it('rejects when response contains update device messaging and bad status code on first call', async () => {
            options.failOnCompileError = true;
            let spy = sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake((params: any) => {
                let results: any;
                if (params?.formData['mysubmit'] === 'Replace') {
                    results = { response: { statusCode: 500 }, body: `'Failed to check for software update'` };
                } else {
                    results = { response: { statusCode: 200 }, body: `` };
                }
                rokuDeploy['checkRequest'](results);
                return Promise.resolve(results);
            });

            try {
                await rokuDeploy.publish(options);
                assert.fail('Should not have succeeded due to roku server compilation failure');
            } catch (err) {
                expect(spy.callCount).to.eql(1);
                expect((err as any).message).to.eql(
                    errors.UpdateCheckRequiredError.MESSAGE
                );
            }
        });

        it('rejects when response contains update device messaging and bad status code on second call', async () => {
            options.failOnCompileError = true;
            let spy = sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake((params: any) => {
                let results: any;
                if (params?.formData['mysubmit'] === 'Replace') {
                    results = { response: { statusCode: 500 }, body: `` };
                } else {
                    results = { response: { statusCode: 500 }, body: `'Failed to check for software update'` };
                }
                rokuDeploy['checkRequest'](results);
                return Promise.resolve(results);
            });

            try {
                await rokuDeploy.publish(options);
                assert.fail('Should not have succeeded due to roku server compilation failure');
            } catch (err) {
                expect(spy.callCount).to.eql(2);
                expect((err as any).message).to.eql(
                    errors.UpdateCheckRequiredError.MESSAGE
                );
            }
        });

        it('handles successful deploy', () => {
            options.failOnCompileError = true;
            mockDoPostRequest();

            return rokuDeploy.publish(options).then((result) => {
                expect(result.message).to.equal('Successful deploy');
            }, () => {
                assert.fail('Should not have rejected the promise');
            });
        });

        it('handles successful deploy with remoteDebug', () => {
            options.failOnCompileError = true;
            options.remoteDebug = true;
            const stub = mockDoPostRequest();

            return rokuDeploy.publish(options).then((result) => {
                expect(result.message).to.equal('Successful deploy');
                expect(stub.getCall(0).args[0].formData.remotedebug).to.eql('1');
            }, () => {
                assert.fail('Should not have rejected the promise');
            });
        });

        it('handles successful deploy with remotedebug_connect_early', () => {
            options.failOnCompileError = true;
            options.remoteDebug = true;
            options.remoteDebugConnectEarly = true;
            const stub = mockDoPostRequest();

            return rokuDeploy.publish(options).then((result) => {
                expect(result.message).to.equal('Successful deploy');
                expect(stub.getCall(0).args[0].formData.remotedebug_connect_early).to.eql('1');
            }, () => {
                assert.fail('Should not have rejected the promise');
            });
        });

        it('sets dev_autolaunch to 0 when autoLaunch is false', async () => {
            options.autoLaunch = false;
            const stub = mockDoPostRequest();

            const result = await rokuDeploy.publish(options);
            expect(result.message).to.equal('Successful deploy');
            expect(stub.getCall(0).args[0].formData.dev_autolaunch).to.eql('0');
        });

        it('omits dev_autolaunch when autoLaunch is not false', async () => {
            const stub = mockDoPostRequest();

            delete options.autoLaunch;
            await rokuDeploy.publish(options);
            expect(stub.getCall(0).args[0].formData).to.not.haveOwnProperty('dev_autolaunch');

            options.autoLaunch = true;
            await rokuDeploy.publish(options);
            expect(stub.getCall(1).args[0].formData).to.not.haveOwnProperty('dev_autolaunch');
        });

        it('does not set appType if not explicitly defined', async () => {
            delete options.appType;
            const stub = mockDoPostRequest();

            const result = await rokuDeploy.publish(options);
            expect(result.message).to.equal('Successful deploy');
            expect(stub.getCall(0).args[0].formData.app_type).to.be.undefined;
        });

        it('does not set appType if not appType is set to null or undefined', async () => {
            options.appType = null;
            const stub = mockDoPostRequest();

            const result = await rokuDeploy.publish(options);
            expect(result.message).to.equal('Successful deploy');
            expect(stub.getCall(0).args[0].formData.app_type).to.be.undefined;
        });

        it('sets appType="channel" when defined', async () => {
            options.appType = 'channel';
            const stub = mockDoPostRequest();

            const result = await rokuDeploy.publish(options);
            expect(result.message).to.equal('Successful deploy');
            expect(stub.getCall(0).args[0].formData.app_type).to.eql('channel');
        });

        it('sets appType="channel" when defined', async () => {
            options.appType = 'dcl';
            const stub = mockDoPostRequest();

            const result = await rokuDeploy.publish(options);
            expect(result.message).to.equal('Successful deploy');
            expect(stub.getCall(0).args[0].formData.app_type).to.eql('dcl');
        });

        it('Does not reject when response contains compile error wording but config is set to ignore compile warnings', () => {
            options.failOnCompileError = false;

            let body = 'Identical to previous version -- not replacing.';
            mockDoPostRequest(body);

            return rokuDeploy.publish(options).then((result) => {
                expect(result.results.body).to.equal(body);
            }, () => {
                assert.fail('Should have resolved promise');
            });
        });

        it('rejects when response is unknown status code', async () => {
            options.failOnCompileError = true;
            let body = 'Identical to previous version -- not replacing.';
            mockDoPostRequest(body, 123);

            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.InvalidDeviceResponseCodeError);
                return;
            }
            assert.fail('Should not have succeeded');
        });

        it('rejects when user is unauthorized', async () => {
            options.failOnCompileError = true;
            mockDoPostRequest('', 401);

            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.UnauthorizedDeviceResponseError);
                return;
            }
            assert.fail('Should not have succeeded');
        });

        it('rejects when encountering an undefined response', async () => {
            options.failOnCompileError = true;
            mockDoPostRequest(null);

            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                assert.ok('Exception was thrown as expected');
                return;
            }
            assert.fail('Should not have succeeded');
        });

        it('Should throw an exception and call doPost once', async () => {
            options.failOnCompileError = true;
            let spy = mockDoPostRequest('', 577);

            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                expect(spy.callCount).to.eql(1);
                assert.ok('Exception was thrown as expected');
                expect(e).to.be.instanceof(errors.UpdateCheckRequiredError);
                return;
            }
            assert.fail('Should not have succeeded');
        });

        it('Should throw an exception and should call doPost twice', async () => {
            options.failOnCompileError = true;
            let spy = sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake((params: any) => {
                let results: any;
                if (params?.formData['mysubmit'] === 'Replace') {
                    results = { response: { statusCode: 500 }, body: `'not an update error'` };
                } else {
                    results = { response: { statusCode: 577 }, body: `` };
                }
                rokuDeploy['checkRequest'](results);
                return Promise.resolve(results);
            });

            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                expect(spy.callCount).to.eql(2);
                assert.ok('Exception was thrown as expected');
                expect(e).to.be.instanceof(errors.UpdateCheckRequiredError);
                return;
            }
            assert.fail('Should not have succeeded');
        });

        class ErrorWithConnectionResetCode extends Error {
            code;

            constructor(code = 'ECONNRESET') {
                super();
                this.code = code;
            }
        }

        it('Should throw an excpetion', async () => {
            options.failOnCompileError = true;
            sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake((params) => {
                throw new ErrorWithConnectionResetCode();
            });

            try {
                await rokuDeploy.publish(options);
            } catch (e) {
                assert.ok('Exception was thrown as expected');
                expect(e).to.be.instanceof(errors.ConnectionResetError);
                return;
            }
            assert.fail('Should not have succeeded');
        });
    });

    describe('convertToSquashfs', () => {
        it('should not return an error if successful', async () => {
            mockDoPostRequest('<font color="red">Conversion succeeded<p></p><code><br>Parallel mksquashfs: Using 1 processor');
            await rokuDeploy.convertToSquashfs(options);
        });

        it('should return MissingRequiredOptionError if host was not provided', async () => {
            mockDoPostRequest();
            try {
                options.host = undefined;
                await rokuDeploy.convertToSquashfs(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.MissingRequiredOptionError);
                return;
            }
            assert.fail('Should not have succeeded');
        });

        it('should return ConvertError if converting failed', async () => {
            mockDoPostRequest();
            try {
                await rokuDeploy.convertToSquashfs(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.ConvertError);
                return;
            }
            assert.fail('Should not have succeeded');
        });

        it('should throw with HPE_INVALID_CONSTANT and then succeed on retry', async () => {
            let doPostStub = sinon.stub(rokuDeploy as any, 'doPostRequest');
            doPostStub.onFirstCall().throws((params) => {
                throw new ErrorWithCode();
            });
            doPostStub.onSecondCall().returns({ body: '..."fileType":"squashfs"...' });
            try {
                await rokuDeploy.convertToSquashfs(options);
            } catch (e) {
                assert.fail('Should not have throw');
            }
        });

        it('should throw and not retry', async () => {
            let doPostStub = sinon.stub(rokuDeploy as any, 'doPostRequest');
            doPostStub.onFirstCall().throws((params) => {
                throw new ErrorWithCode('Something else');
            });
            try {
                await rokuDeploy.convertToSquashfs(options);
            } catch (e) {
                expect(e).to.be.instanceof(ErrorWithCode);
                expect(e['code']).to.be.eql('Something else');
                return;
            }
            assert.fail('Should not have throw');
        });

        it('should throw with HPE_INVALID_CONSTANT and then fail on retry', async () => {
            let doPostStub = sinon.stub(rokuDeploy as any, 'doPostRequest');
            doPostStub.onFirstCall().throws((params) => {
                throw new ErrorWithCode();
            });
            doPostStub.onSecondCall().returns({ body: '..."fileType":"zip"...' });
            try {
                await rokuDeploy.convertToSquashfs(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.ConvertError);
                return;
            }
            assert.fail('Should not have throw');
        });

        it('should fail with HPE_INVALID_CONSTANT and then throw on retry', async () => {
            let doPostStub = sinon.stub(rokuDeploy as any, 'doPostRequest');
            doPostStub.onFirstCall().throws((params) => {
                throw new ErrorWithCode();
            });
            doPostStub.onSecondCall().throws((params) => {
                throw new Error('Never seen');
            });
            try {
                await rokuDeploy.convertToSquashfs(options);
            } catch (e) {
                expect(e).to.be.instanceof(ErrorWithCode);
                return;
            }
            assert.fail('Should not have throw');
        });
    });

    class ErrorWithCode extends Error {
        code;

        constructor(code = 'HPE_INVALID_CONSTANT') {
            super();
            this.code = code;
        }
    }

    describe('rekeyDevice', () => {
        beforeEach(() => {
            const body = `<device-info>
                <keyed-developer-id>${options.devId}</keyed-developer-id>
            </device-info>`;
            mockDoGetRequest(body);
            fsExtra.outputFileSync(path.resolve(rootDir, options.rekeySignedPackage), '');
        });

        it('does not crash when archive is undefined', async () => {
            const expectedError = new Error('Custom error');
            sinon.stub(fsExtra, 'createReadStream').throws(expectedError);
            let actualError: Error;
            try {
                await rokuDeploy.rekeyDevice(options);
            } catch (e) {
                actualError = e as Error;
            }
            expect(actualError).to.equal(expectedError);
        });

        it('should work with relative path', async () => {
            let body = `  <div style="display:none">
                <font color="red">Success.</font>
            </div>`;
            mockDoPostRequest(body);

            //stub createReadStream so the test doesn't open a real fd against a temp file that the
            //afterEach hook then deletes (that lazily-opened fd racing the delete was flaky in CI).
            //Capturing the path here also lets us assert the relative path was resolved against rootDir.
            let readStreamPath: string;
            sinon.stub(fsExtra, 'createReadStream').callsFake((p) => {
                readStreamPath = p as string;
                return { close: () => { } } as any;
            });

            options.rekeySignedPackage = s`../notReal.pkg`;
            await rokuDeploy.rekeyDevice(options);

            //the relative path should have been resolved against rootDir
            expect(readStreamPath).to.eql(path.join(rootDir, '../notReal.pkg'));
        });

        it('should work with absolute path', async () => {
            let body = `  <div style="display:none">
                <font color="red">Success.</font>
            </div>`;
            mockDoPostRequest(body);

            options.rekeySignedPackage = s`${tempDir}/testSignedPackage.pkg`;
            await rokuDeploy.rekeyDevice(options);
        });

        it('should not return an error if dev ID is set and matches output', async () => {
            let body = `  <div style="display:none">
                <font color="red">Success.</font>
            </div>`;
            mockDoPostRequest(body);
            await rokuDeploy.rekeyDevice(options);
        });

        it('should not return an error if dev ID is not set', async () => {
            let body = `  <div style="display:none">
                <font color="red">Success.</font>
            </div>`;
            mockDoPostRequest(body);
            options.devId = undefined;
            await rokuDeploy.rekeyDevice(options);
        });

        it('should throw error if missing rekeySignedPackage option', async () => {
            try {
                options.rekeySignedPackage = null;
                await rokuDeploy.rekeyDevice(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.MissingRequiredOptionError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should throw error if missing signingPassword option', async () => {
            try {
                options.signingPassword = null;
                await rokuDeploy.rekeyDevice(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.MissingRequiredOptionError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should throw error if response is not parsable', async () => {
            try {
                mockDoPostRequest();
                await rokuDeploy.rekeyDevice(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.UnparsableDeviceResponseError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should throw error if we could not verify a successful call', async () => {
            try {
                let body = `  <div style="display:none">
                    <font color="red">Invalid public key.</font>
                </div>`;
                mockDoPostRequest(body);
                await rokuDeploy.rekeyDevice(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.FailedDeviceResponseError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should throw error if resulting Dev ID is not the one we are expecting', async () => {
            try {
                let body = `  <div style="display:none">
                    <font color="red">Success.</font>
                </div>`;
                mockDoPostRequest(body);

                options.devId = '45fdc2019903ac333ff624b0b2cddd2c733c3e74';
                await rokuDeploy.rekeyDevice(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.UnknownDeviceResponseError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });
    });

    describe('signExistingPackage', () => {
        beforeEach(() => {
            fsExtra.outputFileSync(`${stagingDir}/manifest`, ``);
        });

        it('should return our error if signingPassword is not supplied', async () => {
            options.signingPassword = undefined;
            await expectThrowsAsync(async () => {
                await rokuDeploy.signExistingPackage(options);
            }, 'Must supply signingPassword');
        });

        it('should return an error if there is a problem with the network request', async () => {
            let error = new Error('Network Error');
            try {
                //intercept the post requests
                sinon.stub(request, 'post').callsFake((_, callback) => {
                    process.nextTick(callback, error);
                    return {} as any;
                });
                await rokuDeploy.signExistingPackage(options);
            } catch (e) {
                expect(e).to.equal(error);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should return our error if it received invalid data', async () => {
            try {
                mockDoPostRequest(null);
                await rokuDeploy.signExistingPackage(options);
            } catch (e) {
                expect(e).to.be.instanceof(errors.UnparsableDeviceResponseError);
                return;
            }
            assert.fail('Exception should have been thrown');
        });

        it('should return an error if failure returned in response', async () => {
            let body = `<div style="display:none">
                            <font color="red">Failed: Invalid Password.
                        </font>
                        </div>`;
            mockDoPostRequest(body);

            await expectThrowsAsync(
                rokuDeploy.signExistingPackage(options),
                'Invalid Password.'
            );
        });

        it('should return created pkg on success', async () => {
            let body = `var pkgDiv = document.createElement('div');
                        pkgDiv.innerHTML = '<label>Currently Packaged Application:</label><div><font face="Courier"><a href="pkgs//P6953175d5df120c0069c53de12515b9a.pkg">P6953175d5df120c0069c53de12515b9a.pkg</a> <br> package file (7360 bytes)</font></div>';
                        node.appendChild(pkgDiv);`;
            mockDoPostRequest(body);

            let pkgPath = await rokuDeploy.signExistingPackage(options);
            expect(pkgPath).to.equal('pkgs//P6953175d5df120c0069c53de12515b9a.pkg');
        });

        it('should return created pkg from SD card on success', async () => {
            mockDoPostRequest(fakePluginPackageResponse);

            let pkgPath = await rokuDeploy.signExistingPackage(options);
            expect(pkgPath).to.equal('pkgs/sdcard0/Pae6cec1eab06a45ca1a7f5b69edd3a20.pkg');
        });

        it('should return our fallback error if neither error or package link was detected', async () => {
            mockDoPostRequest();
            await expectThrowsAsync(
                rokuDeploy.signExistingPackage(options),
                'Unknown error signing package'
            );
        });
    });

    describe('prepublishToStaging', () => {
        it('should use outDir for staging folder', async () => {
            await rokuDeploy.prepublishToStaging({
                files: [
                    'manifest'
                ]
            });
            expectPathExists(`${stagingDir}`);
        });

        it('should support overriding the staging folder', async () => {
            await rokuDeploy.prepublishToStaging({
                ...options,
                files: ['manifest'],
                stagingDir: `${tempDir}/custom-out-dir`
            });
            expectPathExists(`${tempDir}/custom-out-dir`);
        });

        it('handles old glob-style', async () => {
            writeFiles(rootDir, [
                'manifest',
                'source/main.brs'
            ]);
            options.files = [
                'manifest',
                'source/main.brs'
            ];
            await rokuDeploy.prepublishToStaging(options);
            expectPathExists(`${stagingDir}/manifest`);
            expectPathExists(`${stagingDir}/source/main.brs`);
        });

        it('handles copying a simple directory by name using src;dest;', async () => {
            writeFiles(rootDir, [
                'manifest',
                'source/main.brs'
            ]);
            options.files = [
                'manifest',
                {
                    src: 'source/**/*',
                    dest: 'source'
                }
            ];
            await rokuDeploy.prepublishToStaging(options);
            expectPathExists(`${stagingDir}/source/main.brs`);
        });

        it('handles new src;dest style', async () => {
            writeFiles(rootDir, [
                'manifest',
                'source/main.brs'
            ]);
            options.files = [
                {
                    src: 'manifest',
                    dest: ''
                },
                {
                    src: 'source/**/*',
                    dest: 'source/'
                },
                {
                    src: 'source/main.brs',
                    dest: 'source/main.brs'
                }
            ];
            await rokuDeploy.prepublishToStaging(options);
            expectPathExists(`${stagingDir}/manifest`);
            expectPathExists(`${stagingDir}/source/main.brs`);
        });

        it('handles renaming files', async () => {
            writeFiles(rootDir, [
                'manifest',
                'source/main.brs'
            ]);
            options.files = [
                {
                    src: 'manifest',
                    dest: ''
                },
                {
                    src: 'source/main.brs',
                    dest: 'source/renamed.brs'
                }
            ];
            await rokuDeploy.prepublishToStaging(options);
            expectPathExists(`${stagingDir}/source/renamed.brs`);
        });

        it('handles absolute src paths', async () => {
            writeFiles(rootDir, [
                'manifest'
            ]);
            options.files = [
                {
                    src: `${rootDir}/manifest`,
                    dest: ''
                },
                {
                    src: 'source/main.brs',
                    dest: 'source/renamed.brs'
                }
            ];
            await rokuDeploy.prepublishToStaging(options);
            expectPathExists(`${stagingDir}/manifest`);
        });

        it('handles excluded folders in glob pattern', async () => {
            writeFiles(rootDir, [
                'manifest',
                'components/loader/loader.brs',
                'components/scenes/home/home.brs'
            ]);
            options.files = [
                'manifest',
                'components/!(scenes)/**/*'
            ];
            options.retainStagingFolder = true;
            console.log('before');
            await rokuDeploy.prepublishToStaging(options);
            console.log('after');
            expectPathExists(s`${stagingDir}/components/loader/loader.brs`);
            expectPathNotExists(s`${stagingDir}/components/scenes/home/home.brs`);
        });

        it('handles multi-globs', async () => {
            writeFiles(rootDir, [
                'manifest',
                'components/Loader/Loader.brs',
                'components/scenes/Home/Home.brs'
            ]);
            options.retainStagingFolder = true;
            await rokuDeploy.prepublishToStaging({
                ...options, files: [
                    'manifest',
                    'source',
                    'components/**/*',
                    '!components/scenes/**/*'
                ]
            });
            expectPathExists(`${stagingDir}/components/Loader/Loader.brs`);
            expectPathNotExists(`${stagingDir}/components/scenes/Home/Home.brs`);
        });

        it('throws on invalid entries', async () => {
            options.files = [
                'manifest',
                <any>{}
            ];
            options.retainStagingFolder = true;
            try {
                await rokuDeploy.prepublishToStaging(options);
                expect(true).to.be.false;
            } catch (e) {
                expect(true).to.be.true;
            }
        });

        it('retains subfolder structure when referencing a folder', async () => {
            fsExtra.outputFileSync(`${rootDir}/flavors/shared/resources/images/fhd/image.jpg`, '');
            options.files = [
                'manifest',
                {
                    src: 'flavors/shared/resources/**/*',
                    dest: 'resources'
                }
            ];
            await rokuDeploy.prepublishToStaging(options);
            expectPathExists(`${stagingDir}/resources/images/fhd/image.jpg`);
        });

        it('handles multi-globs subfolder structure', async () => {
            writeFiles(rootDir, [
                'manifest',
                'flavors/shared/resources/images/fhd/image.jpg',
                'resources/image.jpg'
            ]);
            options.files = [
                'manifest',
                {
                    //the relative structure after /resources should be retained
                    src: 'flavors/shared/resources/**/*',
                    dest: 'resources'
                }
            ];
            await rokuDeploy.prepublishToStaging(options);
            expectPathExists(s`${stagingDir}/resources/images/fhd/image.jpg`);
            expectPathNotExists(s`${stagingDir}/resources/image.jpg`);
        });

        describe('symlinks', () => {
            let sourcePath = s`${tempDir}/test.md`;
            let symlinkPath = s`${rootDir}/renamed_test.md`;

            beforeEach(cleanUp);
            afterEach(cleanUp);

            function cleanUp() {
                try {
                    fsExtra.removeSync(sourcePath);
                } catch (e) { }
                //delete the symlink if it exists
                try {
                    fsExtra.removeSync(symlinkPath);
                } catch (e) { }
            }

            let _isSymlinkingPermitted: boolean;

            /**
             * Determine if we have permission to create symlinks
             */
            function getIsSymlinksPermitted() {
                if (_isSymlinkingPermitted === undefined) {
                    fsExtra.ensureDirSync(`${tempDir}/project`);
                    fsExtra.outputFileSync(`${tempDir}/a/alpha.txt`, 'alpha.txt');
                    fsExtra.outputFileSync(`${tempDir}/a/b/c/charlie.txt`, 'charlie.txt');

                    try {
                        //make a file symlink
                        fsExtra.symlinkSync(`${tempDir}/a/alpha.txt`, `${tempDir}/project/alpha.txt`);
                        //create a folder symlink that also includes subfolders
                        fsExtra.symlinkSync(`${tempDir}/a`, `${tempDir}/project/a`);
                        //use glob to scan the directory recursively
                        glob.sync('**/*', {
                            cwd: s`${tempDir}/project`,
                            absolute: true,
                            follow: true
                        });
                        _isSymlinkingPermitted = true;
                    } catch (e) {
                        _isSymlinkingPermitted = false;
                        return false;
                    }
                }
                return _isSymlinkingPermitted;
            }

            function symlinkIt(name, callback) {
                if (getIsSymlinksPermitted()) {
                    console.log(`symlinks are permitted for test "${name}"`);
                    it(name, callback);
                } else {
                    console.log(`symlinks are not permitted for test "${name}"`);
                    it.skip(name, callback);
                }
            }

            symlinkIt('direct symlinked files are dereferenced properly', async () => {
                //create the actual file
                fsExtra.outputFileSync(sourcePath, 'hello symlink');

                //the source file should exist
                expectPathExists(sourcePath);

                //create the symlink in testProject
                fsExtra.symlinkSync(sourcePath, symlinkPath);

                //the symlink file should exist
                expectPathExists(symlinkPath);
                let opts = {
                    ...options,
                    rootDir: rootDir,
                    files: [
                        'manifest',
                        'renamed_test.md'
                    ]
                };

                let stagingDirValue = rokuDeploy.getOptions(opts).stagingDir;
                //getFilePaths detects the file
                expect(await rokuDeploy.getFilePaths(['renamed_test.md'], opts.rootDir)).to.eql([{
                    src: s`${opts.rootDir}/renamed_test.md`,
                    dest: s`renamed_test.md`
                }]);

                await rokuDeploy.prepublishToStaging(opts);
                let stagedFilePath = s`${stagingDirValue}/renamed_test.md`;
                expectPathExists(stagedFilePath);
                let fileContents = await fsExtra.readFile(stagedFilePath);
                expect(fileContents.toString()).to.equal('hello symlink');
            });

            symlinkIt('copies files from subdirs of symlinked folders', async () => {
                fsExtra.ensureDirSync(s`${tempDir}/baseProject/source/lib/promise`);
                fsExtra.outputFileSync(s`${tempDir}/baseProject/source/lib/lib.brs`, `'lib.brs`);
                fsExtra.outputFileSync(s`${tempDir}/baseProject/source/lib/promise/promise.brs`, `'q.brs`);

                fsExtra.ensureDirSync(s`${tempDir}/mainProject/source`);
                fsExtra.outputFileSync(s`${tempDir}/mainProject/source/main.brs`, `'main.brs`);

                //symlink the baseProject lib folder into the mainProject
                fsExtra.symlinkSync(s`${tempDir}/baseProject/source/lib`, s`${tempDir}/mainProject/source/lib`);

                //the symlinked file should exist in the main project
                expect(fsExtra.pathExistsSync(s`${tempDir}/baseProject/source/lib/promise/promise.brs`)).to.be.true;

                let opts = {
                    ...options,
                    rootDir: s`${tempDir}/mainProject`,
                    files: [
                        'manifest',
                        'source/**/*'
                    ]
                };

                let stagingPath = rokuDeploy.getOptions(opts).stagingDir;
                //getFilePaths detects the file
                expect(
                    (await rokuDeploy.getFilePaths(opts.files, opts.rootDir)).sort((a, b) => a.src.localeCompare(b.src))
                ).to.eql([{
                    src: s`${tempDir}/mainProject/source/lib/lib.brs`,
                    dest: s`source/lib/lib.brs`
                }, {
                    src: s`${tempDir}/mainProject/source/lib/promise/promise.brs`,
                    dest: s`source/lib/promise/promise.brs`
                }, {
                    src: s`${tempDir}/mainProject/source/main.brs`,
                    dest: s`source/main.brs`
                }]);

                await rokuDeploy.prepublishToStaging(opts);
                expect(fsExtra.pathExistsSync(`${stagingPath}/source/lib/promise/promise.brs`));
            });
        });
    });

    describe('normalizeFilesArray', () => {
        it('catches invalid dest entries', () => {
            expect(() => {
                rokuDeploy['normalizeFilesArray']([{
                    src: 'some/path',
                    dest: <any>true
                }]);
            }).to.throw();

            expect(() => {
                rokuDeploy['normalizeFilesArray']([{
                    src: 'some/path',
                    dest: <any>false
                }]);
            }).to.throw();

            expect(() => {
                rokuDeploy['normalizeFilesArray']([{
                    src: 'some/path',
                    dest: <any>/asdf/gi
                }]);
            }).to.throw();

            expect(() => {
                rokuDeploy['normalizeFilesArray']([{
                    src: 'some/path',
                    dest: <any>{}
                }]);
            }).to.throw();

            expect(() => {
                rokuDeploy['normalizeFilesArray']([{
                    src: 'some/path',
                    dest: <any>[]
                }]);
            }).to.throw();
        });

        it('normalizes directory separators paths', () => {
            expect(rokuDeploy['normalizeFilesArray']([{
                src: `long/source/path`,
                dest: `long/dest/path`
            }])).to.eql([{
                src: s`long/source/path`,
                dest: s`long/dest/path`
            }]);
        });

        it('works for simple strings', () => {
            expect(rokuDeploy['normalizeFilesArray']([
                'manifest',
                'source/main.brs'
            ])).to.eql([
                'manifest',
                s`source/main.brs`
            ]);
        });

        it('works for negated strings', () => {
            expect(rokuDeploy['normalizeFilesArray']([
                '!.git'
            ])).to.eql([
                '!.git'
            ]);
        });

        it('skips falsey and bogus entries', () => {
            expect(rokuDeploy['normalizeFilesArray']([
                '',
                'manifest',
                <any>false,
                undefined,
                null
            ])).to.eql([
                'manifest'
            ]);
        });

        it('works for {src:string} objects', () => {
            expect(rokuDeploy['normalizeFilesArray']([
                {
                    src: 'manifest'
                }
            ])).to.eql([{
                src: 'manifest',
                dest: undefined
            }]);
        });

        it('works for {src:string[]} objects', () => {
            expect(rokuDeploy['normalizeFilesArray']([
                {
                    src: [
                        'manifest',
                        'source/main.brs'
                    ]
                }
            ])).to.eql([{
                src: 'manifest',
                dest: undefined
            }, {
                src: s`source/main.brs`,
                dest: undefined
            }]);
        });

        it('preserves negation prefix and parent-dir segments in {src:string[]} entries', () => {
            expect(rokuDeploy['normalizeFilesArray']([
                {
                    src: [
                        '../../external/**/*',
                        '!../../external/skip/**/*.brs'
                    ],
                    dest: '/'
                }
            ])).to.eql([{
                src: s`../../external/**/*`,
                dest: s`/`
            }, {
                src: `!${s`../../external/skip/**/*.brs`}`,
                dest: s`/`
            }]);
        });

        it('retains dest option', () => {
            expect(rokuDeploy['normalizeFilesArray']([
                {
                    src: 'source/config.dev.brs',
                    dest: 'source/config.brs'
                }
            ])).to.eql([{
                src: s`source/config.dev.brs`,
                dest: s`source/config.brs`
            }]);
        });

        it('throws when encountering invalid entries', () => {
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[true])).to.throw();
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[/asdf/])).to.throw();
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[new Date()])).to.throw();
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[1])).to.throw();
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[{ src: true }])).to.throw();
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[{ src: /asdf/ }])).to.throw();
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[{ src: new Date() }])).to.throw();
            expect(() => rokuDeploy['normalizeFilesArray'](<any>[{ src: 1 }])).to.throw();
        });
    });

    describe('deploy', () => {
        it('does the whole migration', async () => {
            mockDoPostRequest();

            writeFiles(rootDir, ['manifest']);

            let result = await rokuDeploy.deploy(options);
            expect(result).not.to.be.undefined;
        });

        it('continues with deploy if deleteInstalledChannel fails', async () => {
            sinon.stub(rokuDeploy, 'deleteInstalledChannel').returns(
                Promise.reject(
                    new Error('failed')
                )
            );
            mockDoPostRequest();
            let result = await rokuDeploy.deploy({
                ...options,
                //something in the previous test is locking the default output zip file. We should fix that at some point...
                outDir: s`${tempDir}/test1`
            });
            expect(result).not.to.be.undefined;
        });

        it('should delete installed channel if requested', async () => {
            const spy = sinon.spy(rokuDeploy, 'deleteInstalledChannel');
            options.deleteInstalledChannel = true;
            mockDoPostRequest();

            await rokuDeploy.deploy(options);

            expect(spy.called).to.equal(true);
        });

        it('should not delete installed channel if not requested', async () => {
            const spy = sinon.spy(rokuDeploy, 'deleteInstalledChannel');
            options.deleteInstalledChannel = false;
            mockDoPostRequest();

            await rokuDeploy.deploy(options);

            expect(spy.notCalled).to.equal(true);
        });
    });

    describe('plugin_swup', () => {
        function mockGetDeviceInfo(swVersion: string) {
            sinon.stub(rokuDeploy as any, 'getDeviceInfo').callsFake((params) => {
                return { 'software-version': swVersion };
            });
        }
        it('should send a request to the plugin_swup endpoint for a reboot', async () => {
            mockGetDeviceInfo('15.0.4');
            let stub = mockDoPostRequest();
            let result = await rokuDeploy.rebootDevice(options);
            expect(result).not.to.be.undefined;
            expect(stub.args[0][0].url).to.include(`/plugin_swup`);
            expect(stub.args[0][0].formData.mysubmit).to.include('Reboot');
        });

        it('should send a request to the plugin_swup endpoint to check for update', async () => {
            mockGetDeviceInfo('15.0.4');
            let stub = mockDoPostRequest();
            let result = await rokuDeploy.checkForUpdate(options);
            expect(result).not.to.be.undefined;
            expect(stub.args[0][0].url).to.include(`/plugin_swup`);
            expect(stub.args[0][0].formData.mysubmit).to.include('CheckUpdate');
        });

        it('should fail to reboot when sw version is just below minimum (15.0.3)', async () => {
            mockGetDeviceInfo('15.0.3');
            await assertThrowsAsync(async () => {
                await rokuDeploy.rebootDevice(options);
            });
        });

        it('should fail to reboot when software-version is null', async () => {
            mockGetDeviceInfo(null);
            await assertThrowsAsync(async () => {
                await rokuDeploy.rebootDevice(options);
            });
        });

        it('should fail to check for updates when sw version is just below minimum (15.0.3)', async () => {
            mockGetDeviceInfo('15.0.3');
            await assertThrowsAsync(async () => {
                await rokuDeploy.checkForUpdate(options);
            });
        });

        it('should fail to check for updates when software-version is null', async () => {
            mockGetDeviceInfo(null);
            await assertThrowsAsync(async () => {
                await rokuDeploy.checkForUpdate(options);
            });
        });
    });

    describe('deleteInstalledChannel', () => {
        it('attempts to delete any installed dev channel on the device', async () => {
            mockDoPostRequest();

            let result = await rokuDeploy.deleteInstalledChannel(options);
            expect(result).not.to.be.undefined;
        });
    });

    describe('deleteAllSideloadedPlugins', () => {
        it('attempts to delete the dev channel and all component libraries on the device', async () => {
            const stub = mockDoPostRequest();

            let result = await rokuDeploy.deleteAllSideloadedPlugins(options);
            expect(result).not.to.be.undefined;
            expect(stub.getCall(0).args[0].formData).to.include({
                mysubmit: 'DeleteAll'
            });
        });
    });

    describe('takeScreenshot', () => {
        let onHandler: any;
        let screenshotAddress: any;

        beforeEach(() => {

            //intercept the http request
            sinon.stub(request, 'get').callsFake(() => {
                let req: any = {
                    on: (event, callback) => {
                        process.nextTick(() => {
                            onHandler(event, callback);
                        });
                        return req;
                    },
                    pipe: async () => {
                        const writeStream = await writeStreamPromise;
                        writeStream.write(Buffer.from('test-content'));
                        writeStream.close();
                    }
                };
                return req;
            });
        });

        afterEach(() => {
            if (screenshotAddress) {
                fsExtra.removeSync(screenshotAddress);
            }
            onHandler = null;
            screenshotAddress = null;
        });

        it('throws when there is no image returned', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '';
                node.appendChild(screenshoot);
            `);

            mockDoPostRequest(body);
            await expectThrowsAsync(rokuDeploy.takeScreenshot({ host: options.host, password: options.password }));
        });

        it('throws when there is no response body', async () => {
            // missing body
            mockDoPostRequest(null);
            await expectThrowsAsync(rokuDeploy.takeScreenshot({ host: options.host, password: options.password }));
        });

        it('throws when there is an empty response body', async () => {
            // empty body
            mockDoPostRequest();
            await expectThrowsAsync(rokuDeploy.takeScreenshot({ host: options.host, password: options.password }));
        });

        it('throws when there is an error downloading the image from device', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.jpg?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 404
                    });
                }
            };

            mockDoPostRequest(body);
            await expectThrowsAsync(rokuDeploy.takeScreenshot({ host: options.host, password: options.password }));
        });

        it('handles the device returning a png', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.png?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password });
            expect(result).not.to.be.undefined;
            expect(path.extname(result)).to.equal('.png');
            expect(fsExtra.existsSync(result));
        });

        it('handles the device returning a jpg', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.jpg?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password });
            expect(result).not.to.be.undefined;
            expect(path.extname(result)).to.equal('.jpg');
            expect(fsExtra.existsSync(result));
        });

        it('take a screenshot from the device and saves to supplied dir', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.jpg?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password, outDir: `${tempDir}/myScreenShots` });
            expect(result).not.to.be.undefined;
            expect(util.standardizePath(`${tempDir}/myScreenShots`)).to.equal(path.dirname(result));
            expect(fsExtra.existsSync(result));
        });

        it('saves to specified file', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.png?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password, outDir: tempDir, outFile: 'my' });
            expect(result).not.to.be.undefined;
            expect(util.standardizePath(tempDir)).to.equal(path.dirname(result));
            expect(fsExtra.existsSync(path.join(tempDir, 'my.png')));
        });

        it('saves to specified file ignoring supplied file extension', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.png?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password, outDir: tempDir, outFile: 'my.jpg' });
            expect(result).not.to.be.undefined;
            expect(util.standardizePath(tempDir)).to.equal(path.dirname(result));
            expect(fsExtra.existsSync(path.join(tempDir, 'my.jpg.png')));
        });

        it('take a screenshot from the device and saves to temp', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.jpg?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password });
            expect(result).not.to.be.undefined;
            expect(fsExtra.existsSync(result));
        });

        it('take a screenshot from the device and saves to temp but with the supplied file name', async () => {
            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.jpg?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password, outFile: 'myFile' });
            expect(result).not.to.be.undefined;
            expect(path.basename(result)).to.equal('myFile.jpg');
            expect(fsExtra.existsSync(result));
        });

        it('falls back to the next screenshot folder when the default one is not writable', async () => {
            //a folder nested under a regular file can never be created, on any OS
            fsExtra.outputFileSync(s`${tempDir}/blocker`, '');
            const blockedDir = s`${tempDir}/blocker/screenshots`;
            const fallbackDir = s`${tempDir}/fallback-screenshots`;
            sinon.stub(rokuDeploy, 'getScreenshotDirCandidates').returns([blockedDir, fallbackDir]);

            let body = getFakeResponseBody(`
                Shell.create('Roku.Message').trigger('Set message type', 'success').trigger('Set message content', 'Screenshot ok').trigger('Render', node);

                var screenshoot = document.createElement('div');
                screenshoot.innerHTML = '<hr /><img src="pkgs/dev.jpg?time=1649939615">';
                node.appendChild(screenshoot);
            `);

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            mockDoPostRequest(body);
            let result = await rokuDeploy.takeScreenshot({ host: options.host, password: options.password });
            expect(path.dirname(result)).to.equal(fallbackDir);
            expectPathExists(result);
            //the write probe cleans up after itself
            expect(fsExtra.readdirSync(fallbackDir).filter(x => x.startsWith('.roku-deploy-write-test'))).to.eql([]);
        });
    });

    describe('getWritableScreenshotDir', () => {
        it('returns the first writable folder', async () => {
            expect(
                await rokuDeploy.getWritableScreenshotDir([s`${tempDir}/a`, s`${tempDir}/b`])
            ).to.equal(s`${tempDir}/a`);
        });

        it('throws listing every folder it tried when none are writable', async () => {
            fsExtra.outputFileSync(s`${tempDir}/blocker`, '');
            let error: Error;
            try {
                await rokuDeploy.getWritableScreenshotDir([s`${tempDir}/blocker/a`, s`${tempDir}/blocker/b`]);
            } catch (e) {
                error = e as Error;
            }
            expect(error?.message).to.include('Unable to find a writable folder for screenshots');
            expect(error.message).to.include(s`${tempDir}/blocker/a`);
            expect(error.message).to.include(s`${tempDir}/blocker/b`);
        });
    });

    describe('getScreenshotDirCandidates', () => {
        it('starts with screenshotDir, then a per-user temp folder, then the home folder', () => {
            const candidates = rokuDeploy.getScreenshotDirCandidates();
            expect(candidates[0]).to.equal(rokuDeploy.screenshotDir);
            expect(candidates[1].startsWith(util.tempDir)).to.be.true;
            expect(path.basename(path.dirname(candidates[1]))).to.match(/^roku-deploy-[a-z0-9_.-]+$/i);
            expect(candidates[2]).to.equal(path.join(os.homedir(), '.roku-deploy', 'screenshots'));
        });

        it('still builds a per-user folder when the OS user cannot be looked up', () => {
            sinon.stub(os, 'userInfo').throws(new Error('ENOENT: no such file or directory, uv_os_get_passwd'));
            const candidates = rokuDeploy.getScreenshotDirCandidates();
            expect(candidates[1]).to.equal(path.join(util.tempDir, 'roku-deploy-user', 'screenshots'));
        });

        it('sanitizes characters that are not safe in a folder name', () => {
            sinon.stub(os, 'userInfo').returns({ username: 'DOMAIN\\some user' } as any);
            const candidates = rokuDeploy.getScreenshotDirCandidates();
            expect(candidates[1]).to.equal(path.join(util.tempDir, 'roku-deploy-DOMAIN_some_user', 'screenshots'));
        });
    });

    describe('zipFolder', () => {
        //this is mainly done to hit 100% coverage, but why not ensure the errors are handled properly? :D
        it('rejects the promise when an error occurs', async () => {
            //zip path doesn't exist
            await assertThrowsAsync(async () => {
                sinon.stub(fsExtra, 'outputFile').callsFake(() => {
                    throw new Error();
                });
                await rokuDeploy.zipFolder('source', '.tmp/some/zip/path/that/does/not/exist');
            });
        });

        it('allows modification of file contents with callback', async () => {
            writeFiles(rootDir, [
                'components/components/Loader/Loader.brs',
                'images/splash_hd.jpg',
                'source/main.brs',
                'manifest'
            ]);
            const stageFolder = path.join(tempDir, 'testProject');
            fsExtra.ensureDirSync(stageFolder);
            const files = [
                'components/components/Loader/Loader.brs',
                'images/splash_hd.jpg',
                'source/main.brs',
                'manifest'
            ];
            for (const file of files) {
                fsExtra.copySync(path.join(options.rootDir, file), path.join(stageFolder, file));
            }

            const outputZipPath = path.join(tempDir, 'output.zip');
            const addedManifestLine = 'bs_libs_required=roku_ads_lib';
            await rokuDeploy.zipFolder(stageFolder, outputZipPath, (file, data) => {
                if (file.dest === 'manifest') {
                    let manifestContents = data.toString();
                    manifestContents += addedManifestLine;
                    data = Buffer.from(manifestContents, 'utf8');
                }
                return data;
            });

            const data = fsExtra.readFileSync(outputZipPath);
            const zip = await JSZip.loadAsync(data as any);
            for (const file of files) {
                const zipFileContents = await zip.file(file.toString()).async('string');
                const sourcePath = path.join(options.rootDir, file);
                const incomingContents = fsExtra.readFileSync(sourcePath, 'utf8');
                if (file === 'manifest') {
                    expect(zipFileContents).to.contain(addedManifestLine);
                } else {
                    expect(zipFileContents).to.equal(incomingContents);
                }
            }
        });

        it('filters the folders before making the zip', async () => {
            const files = [
                'components/MainScene.brs',
                'components/MainScene.brs.map',
                'images/splash_hd.jpg',
                'source/main.brs',
                'source/main.brs.map',
                'manifest'
            ];
            writeFiles(stagingDir, files);

            const outputZipPath = path.join(tempDir, 'output.zip');
            await rokuDeploy.zipFolder(stagingDir, outputZipPath, null, ['**/*', '!**/*.map']);

            const data = fsExtra.readFileSync(outputZipPath);
            const zip = await JSZip.loadAsync(data as any);
            //the .map files should be missing
            expect(
                Object.keys(zip.files).sort()
            ).to.eql(
                [
                    'source/',
                    'images/',
                    'components/',
                    ...files
                ].sort().filter(x => !x.endsWith('.map'))
            );
        });
    });

    describe('parseManifest', () => {
        it('correctly parses valid manifest', async () => {
            fsExtra.outputFileSync(`${rootDir}/manifest`, `title=AwesomeApp`);
            let parsedManifest = await rokuDeploy.parseManifest(`${rootDir}/manifest`);
            expect(parsedManifest.title).to.equal('AwesomeApp');
        });

        it('Throws our error message for a missing file', async () => {
            await expectThrowsAsync(
                rokuDeploy.parseManifest('invalid-path'),
                `invalid-path does not exist`
            );
        });
    });

    describe('parseManifestFromString', () => {
        it('correctly parses valid manifest', () => {
            let parsedManifest = rokuDeploy.parseManifestFromString([
                'title=RokuDeployTestChannel',
                'major_version=1',
                'minor_version=0',
                'build_version=0',
                'splash_screen_hd=pkg:/images/splash_hd.jpg',
                'ui_resolutions=hd',
                'bs_const=IS_DEV_BUILD=false',
                'splash_color=#000000'
            ].join('\n'));
            expect(parsedManifest.title).to.equal('RokuDeployTestChannel');
            expect(parsedManifest.major_version).to.equal('1');
            expect(parsedManifest.minor_version).to.equal('0');
            expect(parsedManifest.build_version).to.equal('0');
            expect(parsedManifest.splash_screen_hd).to.equal('pkg:/images/splash_hd.jpg');
            expect(parsedManifest.ui_resolutions).to.equal('hd');
            expect(parsedManifest.bs_const).to.equal('IS_DEV_BUILD=false');
            expect(parsedManifest.splash_color).to.equal('#000000');
        });

        //verified against a real device: Roku ignores these lines
        it('ignores commented-out and indented key=value lines', () => {
            let parsedManifest = rokuDeploy.parseManifestFromString([
                'title=My App',
                '# title=Old App',
                'bs_const=DEBUG=false',
                '#bs_const=DEBUG=true',
                '  # indented_comment=yes',
                '   indented_key=yes'
            ].join('\n'));
            expect(parsedManifest.title).to.equal('My App');
            expect(parsedManifest.bs_const).to.equal('DEBUG=false');
            expect(parsedManifest).not.to.have.property('indented_comment');
            expect(parsedManifest).not.to.have.property('indented_key');
        });

        it('keeps keys with empty values', () => {
            let parsedManifest = rokuDeploy.parseManifestFromString('title=App\nempty_value=');
            expect(parsedManifest.empty_value).to.equal('');
        });
    });

    describe('stringifyManifest', () => {
        it('correctly converts back to a valid manifest when lineNumber and keyIndexes are provided', () => {
            expect(
                rokuDeploy.stringifyManifest(
                    rokuDeploy.parseManifestFromString('major_version=3\nminor_version=4')
                )
            ).to.equal(
                'major_version=3\nminor_version=4'
            );
        });

        it('correctly converts back to a valid manifest when lineNumber and keyIndexes are not provided', () => {
            const parsed = rokuDeploy.parseManifestFromString('title=App\nmajor_version=3');
            delete parsed.keyIndexes;
            delete parsed.lineCount;
            let outputParsedManifest = rokuDeploy.parseManifestFromString(
                rokuDeploy.stringifyManifest(parsed)
            );
            expect(outputParsedManifest.title).to.equal('App');
            expect(outputParsedManifest.major_version).to.equal('3');
        });

        it('does not uncomment commented-out keys', () => {
            const parsed = rokuDeploy.parseManifestFromString('title=My App\n# title=Old App');
            expect(rokuDeploy.stringifyManifest(parsed)).to.equal('title=My App');
        });
    });

    describe('getFilePaths', () => {
        const otherProjectName = 'otherProject';
        const otherProjectDir = s`${rootDir}/../${otherProjectName}`;
        //create baseline project structure
        beforeEach(() => {
            fsExtra.ensureDirSync(`${rootDir}/components/emptyFolder`);
            writeFiles(rootDir, [
                `manifest`,
                `source/main.brs`,
                `source/lib.brs`,
                `components/component1.xml`,
                `components/component1.brs`,
                `components/screen1/screen1.xml`,
                `components/screen1/screen1.brs`
            ]);
        });

        async function getFilePaths(files: FileEntry[], rootDirOverride = rootDir) {
            return (await rokuDeploy.getFilePaths(files, rootDirOverride))
                .sort((a, b) => a.src.localeCompare(b.src));
        }

        describe('top-level-patterns', () => {
            it('excludes a file that is negated', async () => {
                expect(await getFilePaths([
                    'source/**/*',
                    '!source/main.brs'
                ])).to.eql([{
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                }]);
            });

            it('excludes file from non-rootdir top-level pattern', async () => {
                writeFiles(rootDir, ['../externalDir/source/main.brs']);
                expect(await getFilePaths([
                    '../externalDir/**/*',
                    '!../externalDir/**/*'
                ])).to.eql([]);
            });

            it('throws when using top-level string referencing file outside the root dir', async () => {
                writeFiles(rootDir, [`../source/main.brs`]);
                await expectThrowsAsync(async () => {
                    await getFilePaths([
                        '../source/**/*'
                    ]);
                }, 'Cannot reference a file outside of rootDir when using a top-level string. Please use a src;des; object instead');
            });

            it('works for brighterscript files', async () => {
                writeFiles(rootDir, ['src/source/main.bs']);
                expect(await getFilePaths([
                    'manifest',
                    'source/**/*.bs'
                ], s`${rootDir}/src`)).to.eql([{
                    src: s`${rootDir}/src/source/main.bs`,
                    dest: s`source/main.bs`
                }]);
            });

            it('works for root-level double star in top-level pattern', async () => {
                expect(await getFilePaths([
                    '**/*'
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/component1.xml`,
                    dest: s`components/component1.xml`
                },
                {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                },
                {
                    src: s`${rootDir}/components/screen1/screen1.xml`,
                    dest: s`components/screen1/screen1.xml`
                },
                {
                    src: s`${rootDir}/manifest`,
                    dest: s`manifest`
                },
                {
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                },
                {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('works for multile entries', async () => {
                expect(await getFilePaths([
                    'source/**/*',
                    'components/**/*',
                    'manifest'
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/component1.xml`,
                    dest: s`components/component1.xml`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.xml`,
                    dest: s`components/screen1/screen1.xml`
                }, {
                    src: s`${rootDir}/manifest`,
                    dest: s`manifest`
                }, {
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                }, {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('copies top-level-string single-star globs', async () => {
                writeFiles(rootDir, [
                    'source/lib.brs',
                    'source/main.brs'
                ]);
                expect(await getFilePaths([
                    'source/*.brs'
                ])).to.eql([{
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                }, {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('works for double-star globs', async () => {
                expect(await getFilePaths([
                    '**/*.brs'
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                }, {
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                }, {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('copies subdir-level relative double-star globs', async () => {
                expect(await getFilePaths([
                    'components/**/*.brs'
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                }]);
            });

            it('throws exception when top-level strings reference files not under rootDir', async () => {
                writeFiles(otherProjectDir, [
                    'manifest'
                ]);
                await expectThrowsAsync(
                    getFilePaths([
                        `../${otherProjectName}/**/*`
                    ])
                );
            });

            it('applies negated patterns', async () => {
                expect(await getFilePaths([
                    //include all components
                    'components/**/*.brs',
                    //exclude all xml files
                    '!components/**/*.xml',
                    //re-include a specific xml file
                    'components/screen1/screen1.xml'
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.xml`,
                    dest: s`components/screen1/screen1.xml`
                }]);
            });

            it('handles negated multi-globs', async () => {
                expect((await getFilePaths([
                    'components/**/*',
                    '!components/screen1/**/*'
                ])).map(x => x.dest)).to.eql([
                    s`components/component1.brs`,
                    s`components/component1.xml`
                ]);
            });

            it('allows negating paths outside rootDir without requiring src;dest; syntax', async () => {
                fsExtra.outputFileSync(`${rootDir}/../externalLib/source/lib.brs`, '');
                const filePaths = await getFilePaths([
                    'source/**/*',
                    { src: '../externalLib/**/*', dest: 'source' },
                    '!../externalLib/source/**/*'
                ], rootDir);
                expect(
                    filePaths.map(x => s`${x.src}`).sort()
                ).to.eql([
                    s`${rootDir}/source/lib.brs`,
                    s`${rootDir}/source/main.brs`
                ]);
            });

            it('applies multi-glob paths relative to rootDir', async () => {
                expect(await getFilePaths([
                    'manifest',
                    'source/**/*',
                    'components/**/*',
                    '!components/scenes/**/*'
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/component1.xml`,
                    dest: s`components/component1.xml`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.xml`,
                    dest: s`components/screen1/screen1.xml`
                }, {
                    src: s`${rootDir}/manifest`,
                    dest: s`manifest`
                }, {
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                }, {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('ignores non-glob folder paths', async () => {
                expect(await getFilePaths([
                    //this is the folder called "components"
                    'components'
                ])).to.eql([]); //there should be no matches because rokudeploy ignores folders
            });

        });

        describe('{src;dest} objects', () => {
            it('excludes a file that is negated in src;dest;', async () => {
                expect(await getFilePaths([
                    'source/**/*',
                    {
                        src: '!source/main.brs'
                    }
                ])).to.eql([{
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                }]);
            });

            it('works for root-level double star in {src;dest} object', async () => {
                expect(await getFilePaths([{
                    src: '**/*',
                    dest: ''
                }
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/component1.xml`,
                    dest: s`components/component1.xml`
                },
                {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                },
                {
                    src: s`${rootDir}/components/screen1/screen1.xml`,
                    dest: s`components/screen1/screen1.xml`
                },
                {
                    src: s`${rootDir}/manifest`,
                    dest: s`manifest`
                },
                {
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`source/lib.brs`
                },
                {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('uses the root of staging folder for dest when not specified with star star', async () => {
                writeFiles(otherProjectDir, [
                    'components/component1/subComponent/screen.brs',
                    'manifest',
                    'source/thirdPartyLib.brs'
                ]);
                expect(await getFilePaths([{
                    src: `${otherProjectDir}/**/*`
                }])).to.eql([{
                    src: s`${otherProjectDir}/components/component1/subComponent/screen.brs`,
                    dest: s`components/component1/subComponent/screen.brs`
                }, {
                    src: s`${otherProjectDir}/manifest`,
                    dest: s`manifest`
                }, {
                    src: s`${otherProjectDir}/source/thirdPartyLib.brs`,
                    dest: s`source/thirdPartyLib.brs`
                }]);
            });

            it('copies absolute path files to specified dest', async () => {
                writeFiles(otherProjectDir, [
                    'source/thirdPartyLib.brs'
                ]);
                expect(await getFilePaths([{
                    src: `${otherProjectDir}/source/thirdPartyLib.brs`,
                    dest: 'lib/thirdPartyLib.brs'
                }])).to.eql([{
                    src: s`${otherProjectDir}/source/thirdPartyLib.brs`,
                    dest: s`lib/thirdPartyLib.brs`
                }]);
            });

            it('copies relative path files to specified dest', async () => {
                const rootDirName = path.basename(rootDir);
                writeFiles(rootDir, [
                    'source/main.brs'
                ]);
                expect(await getFilePaths([{
                    src: `../${rootDirName}/source/main.brs`,
                    dest: 'source/main.brs'
                }])).to.eql([{
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('maintains relative path after **', async () => {
                writeFiles(otherProjectDir, [
                    'components/component1/subComponent/screen.brs',
                    'manifest',
                    'source/thirdPartyLib.brs'
                ]);
                expect(await getFilePaths([{
                    src: `../otherProject/**/*`,
                    dest: 'outFolder/'
                }])).to.eql([{
                    src: s`${otherProjectDir}/components/component1/subComponent/screen.brs`,
                    dest: s`outFolder/components/component1/subComponent/screen.brs`
                }, {
                    src: s`${otherProjectDir}/manifest`,
                    dest: s`outFolder/manifest`
                }, {
                    src: s`${otherProjectDir}/source/thirdPartyLib.brs`,
                    dest: s`outFolder/source/thirdPartyLib.brs`
                }]);
            });

            it('works for other globs', async () => {
                expect(await getFilePaths([{
                    src: `components/screen1/*creen1.brs`,
                    dest: s`/source`
                }])).to.eql([{
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`source/screen1.brs`
                }]);
            });

            it('works for other globs without dest', async () => {
                expect(await getFilePaths([{
                    src: `components/screen1/*creen1.brs`
                }])).to.eql([{
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`screen1.brs`
                }]);
            });

            it('skips directory folder names for other globs without dest', async () => {
                expect(await getFilePaths([{
                    //straight wildcard matches folder names too
                    src: `components/*`
                }])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`component1.brs`
                }, {
                    src: s`${rootDir}/components/component1.xml`,
                    dest: s`component1.xml`
                }]);
            });

            it('applies negated patterns', async () => {
                writeFiles(rootDir, [
                    'components/component1.brs',
                    'components/component1.xml',
                    'components/screen1/screen1.brs',
                    'components/screen1/screen1.xml'
                ]);
                expect(await getFilePaths([
                    //include all component brs files
                    'components/**/*.brs',
                    //exclude all xml files
                    '!components/**/*.xml',
                    //re-include a specific xml file
                    'components/screen1/screen1.xml'
                ])).to.eql([{
                    src: s`${rootDir}/components/component1.brs`,
                    dest: s`components/component1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.brs`,
                    dest: s`components/screen1/screen1.brs`
                }, {
                    src: s`${rootDir}/components/screen1/screen1.xml`,
                    dest: s`components/screen1/screen1.xml`
                }]);
            });
        });

        it('converts relative rootDir path to absolute', async () => {
            let stub = sinon.stub(rokuDeploy, 'getOptions').callThrough();
            await getFilePaths([
                'source/main.brs'
            ], './rootDir');
            expect(stub.callCount).to.be.greaterThan(0);
            expect(stub.getCall(0).args[0].rootDir).to.eql('./rootDir');
            expect(stub.getCall(0).returnValue.rootDir).to.eql(s`${cwd}/rootDir`);
        });

        it('works when using a different current working directory than rootDir', async () => {
            writeFiles(rootDir, [
                'manifest',
                'images/splash_hd.jpg'
            ]);
            //sanity check, make sure it works without fiddling with cwd intact
            let paths = await getFilePaths([
                'manifest',
                'images/splash_hd.jpg'
            ]);

            expect(paths).to.eql([{
                src: s`${rootDir}/images/splash_hd.jpg`,
                dest: s`images/splash_hd.jpg`
            }, {
                src: s`${rootDir}/manifest`,
                dest: s`manifest`
            }]);

            //change the working directory and verify everything still works

            let wrongCwd = path.dirname(path.resolve(options.rootDir));
            process.chdir(wrongCwd);

            paths = await getFilePaths([
                'manifest',
                'images/splash_hd.jpg'
            ]);

            expect(paths).to.eql([{
                src: s`${rootDir}/images/splash_hd.jpg`,
                dest: s`images/splash_hd.jpg`
            }, {
                src: s`${rootDir}/manifest`,
                dest: s`manifest`
            }]);
        });

        it('supports absolute paths from outside of the rootDir', async () => {
            options = rokuDeploy.getOptions(options);

            //dest not specified
            expect(await rokuDeploy.getFilePaths([{
                src: s`${cwd}/README.md`
            }], options.rootDir)).to.eql([{
                src: s`${cwd}/README.md`,
                dest: s`README.md`
            }]);

            //dest specified
            expect(await rokuDeploy.getFilePaths([{
                src: path.join(cwd, 'README.md'),
                dest: 'docs/README.md'
            }], options.rootDir)).to.eql([{
                src: s`${cwd}/README.md`,
                dest: s`docs/README.md`
            }]);

            let paths: any[];

            paths = await rokuDeploy.getFilePaths([{
                src: s`${cwd}/README.md`,
                dest: s`docs/README.md`
            }], outDir);

            expect(paths).to.eql([{
                src: s`${cwd}/README.md`,
                dest: s`docs/README.md`
            }]);

            //top-level string paths pointing to files outside the root should thrown an exception
            await expectThrowsAsync(async () => {
                paths = await rokuDeploy.getFilePaths([
                    s`${cwd}/README.md`
                ], outDir);
            });
        });

        it('supports relative paths that grab files from outside of the rootDir', async () => {
            writeFiles(`${rootDir}/../`, [
                'README.md'
            ]);
            expect(
                await rokuDeploy.getFilePaths([{
                    src: path.join('..', 'README.md')
                }], rootDir)
            ).to.eql([{
                src: s`${rootDir}/../README.md`,
                dest: s`README.md`
            }]);

            expect(
                await rokuDeploy.getFilePaths([{
                    src: path.join('..', 'README.md'),
                    dest: 'docs/README.md'
                }], rootDir)
            ).to.eql([{
                src: s`${rootDir}/../README.md`,
                dest: s`docs/README.md`
            }]);
        });

        it('should throw exception because we cannot have top-level string paths pointed to files outside the root', async () => {
            writeFiles(rootDir, [
                '../README.md'
            ]);
            await expectThrowsAsync(
                rokuDeploy.getFilePaths([
                    path.join('..', 'README.md')
                ], outDir)
            );
        });

        it('supports overriding paths', async () => {
            let paths = await rokuDeploy.getFilePaths([{
                src: s`${rootDir}/components/component1.brs`,
                dest: 'comp1.brs'
            }, {
                src: s`${rootDir}/components/screen1/screen1.brs`,
                dest: 'comp1.brs'
            }], rootDir);
            expect(paths).to.be.lengthOf(1);
            expect(s`${paths[0].src}`).to.equal(s`${rootDir}/components/screen1/screen1.brs`);
        });

        it('supports overriding paths from outside the root dir', async () => {
            let thisRootDir = s`${tempDir}/tempTestOverrides/src`;
            try {

                fsExtra.ensureDirSync(s`${thisRootDir}/source`);
                fsExtra.ensureDirSync(s`${thisRootDir}/components`);
                fsExtra.ensureDirSync(s`${thisRootDir}/../.tmp`);

                fsExtra.outputFileSync(s`${thisRootDir}/source/main.brs`, '');
                fsExtra.outputFileSync(s`${thisRootDir}/components/MainScene.brs`, '');
                fsExtra.outputFileSync(s`${thisRootDir}/components/MainScene.xml`, '');
                fsExtra.outputFileSync(s`${thisRootDir}/../.tmp/MainScene.brs`, '');

                let files = [
                    '**/*.xml',
                    '**/*.brs',
                    {
                        src: '../.tmp/MainScene.brs',
                        dest: 'components/MainScene.brs'
                    }
                ];
                let paths = await rokuDeploy.getFilePaths(files, thisRootDir);

                //the MainScene.brs file from source should NOT be included
                let mainSceneEntries = paths.filter(x => s`${x.dest}` === s`components/MainScene.brs`);
                expect(
                    mainSceneEntries,
                    `Should only be one files entry for 'components/MainScene.brs'`
                ).to.be.lengthOf(1);
                expect(s`${mainSceneEntries[0].src}`).to.eql(s`${thisRootDir}/../.tmp/MainScene.brs`);
            } finally {
                //clean up
                await fsExtra.remove(s`${thisRootDir}/../`);
            }
        });

        it('DefaultFiles includes locale directory', async () => {
            const projectDir = s`${tempDir}/defaultFilesProject`;
            writeFiles(projectDir, [
                'manifest',
                'source/main.brs',
                'source/lib.brs',
                'components/MainScene.xml',
                'components/MainScene.brs',
                'images/splash_hd.jpg',
                'locale/en_US/translations.xml',
                'locale/es_ES/translations.xml',
                // these should NOT be included
                'fonts/custom.ttf',
                'componentLibraries/myLib/myLib.brs',
                'bsconfig.json',
                '.vscode/settings.json',
                'node_modules/some-package/index.js'
            ]);
            expect(await getFilePaths(DefaultFiles, projectDir)).to.eql([
                { src: s`${projectDir}/components/MainScene.brs`, dest: s`components/MainScene.brs` },
                { src: s`${projectDir}/components/MainScene.xml`, dest: s`components/MainScene.xml` },
                { src: s`${projectDir}/images/splash_hd.jpg`, dest: s`images/splash_hd.jpg` },
                { src: s`${projectDir}/locale/en_US/translations.xml`, dest: s`locale/en_US/translations.xml` },
                { src: s`${projectDir}/locale/es_ES/translations.xml`, dest: s`locale/es_ES/translations.xml` },
                { src: s`${projectDir}/manifest`, dest: s`manifest` },
                { src: s`${projectDir}/source/lib.brs`, dest: s`source/lib.brs` },
                { src: s`${projectDir}/source/main.brs`, dest: s`source/main.brs` }
            ]);
        });

        describe('asAbsolute', () => {
            it('returns relative dest paths by default', async () => {
                const paths = await rokuDeploy.getFilePaths(['source/main.brs'], rootDir);
                expect(paths).to.eql([{
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('returns absolute dest paths when asAbsolute is true', async () => {
                const paths = await rokuDeploy.getFilePaths(['source/main.brs'], rootDir, true, stagingDir);
                expect(paths).to.eql([{
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`${stagingDir}/source/main.brs`
                }]);
            });

            it('returns relative dest paths when asAbsolute is false', async () => {
                const paths = await rokuDeploy.getFilePaths(['source/main.brs'], rootDir, false);
                expect(paths).to.eql([{
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`source/main.brs`
                }]);
            });

            it('resolves absolute dest against stagingDir for glob patterns', async () => {
                const paths = (await rokuDeploy.getFilePaths(['source/**/*'], rootDir, true, stagingDir))
                    .sort((a, b) => a.src.localeCompare(b.src));
                expect(paths).to.eql([{
                    src: s`${rootDir}/source/lib.brs`,
                    dest: s`${stagingDir}/source/lib.brs`
                }, {
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`${stagingDir}/source/main.brs`
                }]);
            });

            it('resolves absolute dest against stagingDir for {src;dest} with custom dest', async () => {
                const paths = await rokuDeploy.getFilePaths([{
                    src: 'source/main.brs',
                    dest: 'renamed/main.brs'
                }], rootDir, true, stagingDir);
                expect(paths).to.eql([{
                    src: s`${rootDir}/source/main.brs`,
                    dest: s`${stagingDir}/renamed/main.brs`
                }]);
            });

            it('resolves absolute dest for file from outside rootDir when asAbsolute is true', async () => {
                writeFiles(otherProjectDir, ['source/thirdPartyLib.brs']);
                const paths = await rokuDeploy.getFilePaths([{
                    src: `${otherProjectDir}/source/thirdPartyLib.brs`,
                    dest: 'lib/thirdPartyLib.brs'
                }], rootDir, true, stagingDir);
                expect(paths).to.eql([{
                    src: s`${otherProjectDir}/source/thirdPartyLib.brs`,
                    dest: s`${stagingDir}/lib/thirdPartyLib.brs`
                }]);
            });

            it('last-entry-wins deduplication still applies when asAbsolute is true', async () => {
                const paths = await rokuDeploy.getFilePaths([{
                    src: `${rootDir}/components/component1.brs`,
                    dest: 'comp.brs'
                }, {
                    src: `${rootDir}/source/main.brs`,
                    dest: 'comp.brs'
                }], rootDir, true, stagingDir);
                expect(paths).to.be.lengthOf(1);
                expect(paths[0].src).to.equal(s`${rootDir}/source/main.brs`);
                expect(paths[0].dest).to.equal(s`${stagingDir}/comp.brs`);
            });
        });
    });

    describe('computeFileDestPath', () => {
        it('treats {src;dest} without dest as a top-level string', () => {
            expect(
                rokuDeploy['computeFileDestPath'](s`${rootDir}/source/main.brs`, { src: s`source/main.brs` } as any, rootDir)
            ).to.eql(s`source/main.brs`);
        });
    });

    describe('zipFolder {src;dest} entries', () => {
        it('places file at relative dest path', async () => {
            writeFiles(stagingDir, ['source/main.brs']);
            const outputZipPath = s`${tempDir}/output.zip`;
            await rokuDeploy.zipFolder(stagingDir, outputZipPath, null, [{
                src: s`${stagingDir}/source/main.brs`,
                dest: 'source/main.brs'
            }]);
            const zip = await JSZip.loadAsync(fsExtra.readFileSync(outputZipPath) as any);
            expect(zip.file('source/main.brs')).to.exist;
        });

        it('places file at redirected relative dest path', async () => {
            writeFiles(stagingDir, ['source/main.brs']);
            const outputZipPath = s`${tempDir}/output.zip`;
            await rokuDeploy.zipFolder(stagingDir, outputZipPath, null, [{
                src: s`${stagingDir}/source/main.brs`,
                dest: 'out/renamed.brs'
            }]);
            const zip = await JSZip.loadAsync(fsExtra.readFileSync(outputZipPath) as any);
            expect(zip.file('out/renamed.brs')).to.exist;
            expect(zip.file('source/main.brs')).not.to.exist;
        });

        it('places file from outside srcFolder at specified dest', async () => {
            const otherDir = s`${tempDir}/other`;
            writeFiles(otherDir, ['lib.brs']);
            writeFiles(stagingDir, ['source/main.brs']);
            const outputZipPath = s`${tempDir}/output.zip`;
            await rokuDeploy.zipFolder(stagingDir, outputZipPath, null, [{
                src: s`${otherDir}/lib.brs`,
                dest: 'source/lib.brs'
            }]);
            const zip = await JSZip.loadAsync(fsExtra.readFileSync(outputZipPath) as any);
            expect(zip.file('source/lib.brs')).to.exist;
        });
    });

    describe('zipFolder absolute dest', () => {
        it('does not create absolute-path entries in the zip when dest is absolute', async () => {
            writeFiles(stagingDir, ['source/main.brs']);
            const outputZipPath = s`${tempDir}/output.zip`;
            await rokuDeploy.zipFolder(stagingDir, outputZipPath, null, [{
                src: s`${stagingDir}/source/main.brs`,
                dest: s`${stagingDir}/source/main.brs`
            }]);
            const zip = await JSZip.loadAsync(fsExtra.readFileSync(outputZipPath) as any);
            const zipPaths = Object.keys(zip.files);
            expect(zipPaths.every(p => !path.isAbsolute(p))).to.be.true;
        });
    });

    describe('getDestPath', () => {
        it('handles absolute paths properly', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${tempDir}/rootDir/source/main.bs`,
                    [{
                        src: `${tempDir}/rootDir/source/main.bs`,
                        dest: 'source/standalone.brs'
                    }],
                    `${tempDir}/src/lsp/standalone-project-1`
                )
            ).to.equal(s`source/standalone.brs`);
        });

        it('handles unrelated exclusions properly', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${rootDir}/components/comp1/comp1.brs`,
                    [
                        '**/*',
                        '!exclude.me'
                    ],
                    rootDir
                )
            ).to.equal(s`components/comp1/comp1.brs`);
        });

        it('finds dest path for top-level path', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${rootDir}/components/comp1/comp1.brs`,
                    ['components/**/*'],
                    rootDir
                )
            ).to.equal(s`components/comp1/comp1.brs`);
        });

        it('does not find dest path for non-matched top-level path', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${rootDir}/source/main.brs`,
                    ['components/**/*'],
                    rootDir
                )
            ).to.be.undefined;
        });

        it('excludes a file that is negated', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${rootDir}/source/main.brs`,
                    [
                        'source/**/*',
                        '!source/main.brs'
                    ],
                    rootDir
                )
            ).to.be.undefined;
        });

        it('excludes file from non-rootdir top-level pattern', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${rootDir}/../externalDir/source/main.brs`,
                    [
                        '!../externalDir/**/*'
                    ],
                    rootDir
                )
            ).to.be.undefined;
        });

        it('excludes a file that is negated in src;dest;', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${rootDir}/source/main.brs`,
                    [
                        'source/**/*',
                        {
                            src: '!source/main.brs'
                        }
                    ],
                    rootDir
                )
            ).to.be.undefined;
        });

        it('works for brighterscript files', () => {
            let destPath = rokuDeploy.getDestPath(
                util.standardizePath(`${cwd}/src/source/main.bs`),
                [
                    'manifest',
                    'source/**/*.bs'
                ],
                s`${cwd}/src`
            );
            expect(s`${destPath}`).to.equal(s`source/main.bs`);
        });

        it('excludes a file found outside the root dir', () => {
            expect(
                rokuDeploy.getDestPath(
                    s`${rootDir}/../source/main.brs`,
                    [
                        '../source/**/*'
                    ],
                    rootDir
                )
            ).to.be.undefined;
        });
    });

    describe('normalizeRootDir', () => {
        it('handles falsey values', () => {
            expect(rokuDeploy.normalizeRootDir(null)).to.equal(cwd);
            expect(rokuDeploy.normalizeRootDir(undefined)).to.equal(cwd);
            expect(rokuDeploy.normalizeRootDir('')).to.equal(cwd);
            expect(rokuDeploy.normalizeRootDir(' ')).to.equal(cwd);
            expect(rokuDeploy.normalizeRootDir('\t')).to.equal(cwd);
        });

        it('handles non-falsey values', () => {
            expect(rokuDeploy.normalizeRootDir(cwd)).to.equal(cwd);
            expect(rokuDeploy.normalizeRootDir('./')).to.equal(cwd);
            expect(rokuDeploy.normalizeRootDir('./testProject')).to.equal(path.join(cwd, 'testProject'));
        });
    });

    describe('retrieveSignedPackage', () => {
        let onHandler: any;
        beforeEach(() => {
            sinon.stub(rokuDeploy.fsExtra, 'ensureDir').callsFake(((pth: string, callback: (err: Error) => void) => {
                //do nothing, assume the dir gets created
            }) as any);

            //intercept the http request
            sinon.stub(request, 'get').callsFake(() => {
                let req: any = {
                    on: (event, callback) => {
                        process.nextTick(() => {
                            onHandler(event, callback);
                        });
                        return req;
                    },
                    pipe: async () => {
                        //if a write stream gets created, write some stuff and close it
                        const writeStream = await writeStreamPromise;
                        writeStream.write('test');
                        writeStream.close();
                    }
                };
                return req;
            });
        });

        it('returns a pkg file path on success', async () => {
            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };
            let pkgFilePath = await rokuDeploy.retrieveSignedPackage('path_to_pkg', {
                outFile: 'roku-deploy-test'
            });
            expect(pkgFilePath).to.equal(path.join(process.cwd(), 'out', 'roku-deploy-test.pkg'));
        });

        it('returns a pkg file path on success', async () => {
            //the write stream should return null, which causes a specific branch to be executed
            createWriteStreamStub.callsFake(() => {
                return null;
            });

            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 200
                    });
                }
            };

            let error: Error;
            try {
                await rokuDeploy.retrieveSignedPackage('path_to_pkg', {
                    outFile: 'roku-deploy-test'
                });
            } catch (e) {
                error = e as any;
            }
            expect(error.message.startsWith('Unable to create write stream for')).to.be.true;
        });

        it('throws when error in request is encountered', async () => {
            onHandler = (event, callback) => {
                if (event === 'error') {
                    callback(new Error('Some error'));
                }
            };
            await expectThrowsAsync(
                rokuDeploy.retrieveSignedPackage('path_to_pkg', {
                    outFile: 'roku-deploy-test'
                }),
                'Some error'
            );
        });

        it('throws when status code is non 200', async () => {
            onHandler = (event, callback) => {
                if (event === 'response') {
                    callback({
                        statusCode: 500
                    });
                }
            };
            await expectThrowsAsync(
                rokuDeploy.retrieveSignedPackage('path_to_pkg', {
                    outFile: 'roku-deploy-test'
                }),
                'Invalid response code: 500'
            );
        });
    });

    describe('prepublishToStaging', () => {
        it('throws when rootDir is empty after getOptions', async () => {
            sinon.stub(rokuDeploy, 'getOptions').returns({ rootDir: '', stagingDir: stagingDir } as any);
            await expectThrowsAsync(
                rokuDeploy.prepublishToStaging({}),
                'rootDir is required'
            );
        });

        it('is resilient to file system errors', async () => {
            let copy = rokuDeploy.fsExtra.copy;
            let count = 0;

            //mock writeFile so we can throw a few errors during the test
            sinon.stub(rokuDeploy.fsExtra, 'copy').callsFake((...args) => {
                count += 1;
                //fail a few times
                if (count < 5) {
                    throw new Error('fake error thrown as part of the unit test');
                } else {
                    return copy.apply(rokuDeploy.fsExtra, args);
                }
            });

            //override the retry milliseconds to make test run faster
            let orig = util.tryRepeatAsync.bind(util);
            sinon.stub(util, 'tryRepeatAsync').callsFake(async (...args) => {
                return orig(args[0], args[1], 0);
            });

            fsExtra.outputFileSync(`${rootDir}/source/main.brs`, '');

            await rokuDeploy.prepublishToStaging({
                ...options,
                files: [
                    'source/main.brs'
                ]
            });
            expectPathExists(s`${stagingDir}/source/main.brs`);
            expect(count).to.be.greaterThan(4);
        });

        it('throws underlying error after the max fs error threshold is reached', async () => {
            let copy = rokuDeploy.fsExtra.copy;
            let count = 0;

            //mock writeFile so we can throw a few errors during the test
            sinon.stub(rokuDeploy.fsExtra, 'copy').callsFake((...args) => {
                count += 1;
                //fail a few times
                if (count < 15) {
                    throw new Error('fake error thrown as part of the unit test');
                } else {
                    return copy.apply(rokuDeploy.fsExtra, args);
                }
            });

            //override the timeout for tryRepeatAsync so this test runs faster
            let orig = util.tryRepeatAsync.bind(util);
            sinon.stub(util, 'tryRepeatAsync').callsFake(async (...args) => {
                return orig(args[0], args[1], 0);
            });

            fsExtra.outputFileSync(`${rootDir}/source/main.brs`, '');
            await expectThrowsAsync(
                rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    files: [
                        'source/main.brs'
                    ]
                }),
                'fake error thrown as part of the unit test'
            );
        });

        describe('resolveFilesArray', () => {
            it('copies pre-resolved absolute file entries when resolveFilesArray is false', async () => {
                fsExtra.outputFileSync(`${rootDir}/source/main.brs`, '');
                await rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    resolveFilesArray: false,
                    files: [{
                        src: s`${rootDir}/source/main.brs`,
                        dest: s`${stagingDir}/source/main.brs`
                    }]
                } as any);
                expectPathExists(s`${stagingDir}/source/main.brs`);
            });

            it('throws when resolveFilesArray is false and src is not absolute', async () => {
                await expectThrowsAsync(
                    rokuDeploy.prepublishToStaging({
                        rootDir: rootDir,
                        stagingDir: stagingDir,
                        resolveFilesArray: false,
                        files: [{
                            src: 'source/main.brs',
                            dest: s`${stagingDir}/source/main.brs`
                        }]
                    } as any),
                    'When resolveFilesArray is false, all src and dest entries in the files array must be absolute paths'
                );
            });

            it('throws when resolveFilesArray is false and dest is not absolute', async () => {
                await expectThrowsAsync(
                    rokuDeploy.prepublishToStaging({
                        rootDir: rootDir,
                        stagingDir: stagingDir,
                        resolveFilesArray: false,
                        files: [{
                            src: s`${rootDir}/source/main.brs`,
                            dest: 'source/main.brs'
                        }]
                    } as any),
                    'When resolveFilesArray is false, all src and dest entries in the files array must be absolute paths'
                );
            });

            it('throws when resolveFilesArray is false and an entry is null', async () => {
                await expectThrowsAsync(
                    rokuDeploy.prepublishToStaging({
                        rootDir: rootDir,
                        stagingDir: stagingDir,
                        resolveFilesArray: false,
                        files: [null]
                    } as any),
                    'When resolveFilesArray is false, all src and dest entries in the files array must be absolute paths'
                );
            });

            it('throws when resolveFilesArray is false and an entry has a missing dest', async () => {
                await expectThrowsAsync(
                    rokuDeploy.prepublishToStaging({
                        rootDir: rootDir,
                        stagingDir: stagingDir,
                        resolveFilesArray: false,
                        files: [{ src: s`${rootDir}/source/main.brs`, dest: undefined }]
                    } as any),
                    'When resolveFilesArray is false, all src and dest entries in the files array must be absolute paths'
                );
            });

            it('resolves files array via globbing by default (resolveFilesArray defaults to true)', async () => {
                fsExtra.outputFileSync(`${rootDir}/source/main.brs`, '');
                await rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    files: ['source/main.brs']
                });
                expectPathExists(s`${stagingDir}/source/main.brs`);
            });

            it('throws when rootDir does not exist', async () => {
                const missingRootDir = s`${rootDir}/does-not-exist`;
                await expectThrowsAsync(
                    rokuDeploy.prepublishToStaging({
                        rootDir: missingRootDir,
                        stagingDir: stagingDir,
                        files: ['source/main.brs']
                    }),
                    `rootDir does not exist at "${missingRootDir}"`
                );
            });
        });

        describe('absolute src+dest file list (end-to-end)', () => {
            it('copies multiple files to correct locations in stagingDir', async () => {
                writeFiles(rootDir, [
                    'source/main.brs',
                    'components/Widget.xml',
                    'components/Widget.brs'
                ]);

                await rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    resolveFilesArray: false,
                    files: [
                        { src: s`${rootDir}/source/main.brs`, dest: s`${stagingDir}/source/main.brs` },
                        { src: s`${rootDir}/components/Widget.xml`, dest: s`${stagingDir}/components/Widget.xml` },
                        { src: s`${rootDir}/components/Widget.brs`, dest: s`${stagingDir}/components/Widget.brs` }
                    ]
                } as any);

                expectPathExists(s`${stagingDir}/source/main.brs`);
                expectPathExists(s`${stagingDir}/components/Widget.xml`);
                expectPathExists(s`${stagingDir}/components/Widget.brs`);
            });

            it('copies file to a remapped dest path', async () => {
                writeFiles(rootDir, ['source/main.brs']);

                await rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    resolveFilesArray: false,
                    files: [
                        { src: s`${rootDir}/source/main.brs`, dest: s`${stagingDir}/renamed/entry.brs` }
                    ]
                } as any);

                expectPathExists(s`${stagingDir}/renamed/entry.brs`);
                expectPathNotExists(s`${stagingDir}/source/main.brs`);
            });

            it('copies files from outside rootDir', async () => {
                const externalDir = s`${tempDir}/externalLib`;
                writeFiles(externalDir, ['source/thirdParty.brs']);
                writeFiles(rootDir, ['source/main.brs']);

                await rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    resolveFilesArray: false,
                    files: [
                        { src: s`${rootDir}/source/main.brs`, dest: s`${stagingDir}/source/main.brs` },
                        { src: s`${externalDir}/source/thirdParty.brs`, dest: s`${stagingDir}/source/thirdParty.brs` }
                    ]
                } as any);

                expectPathExists(s`${stagingDir}/source/main.brs`);
                expectPathExists(s`${stagingDir}/source/thirdParty.brs`);
            });

            it('does not crash when two files map to the same dest', async () => {
                fsExtra.outputFileSync(`${rootDir}/source/main.brs`, 'original');
                fsExtra.outputFileSync(`${rootDir}/source/override.brs`, 'override');

                await rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    resolveFilesArray: false,
                    files: [
                        { src: s`${rootDir}/source/main.brs`, dest: s`${stagingDir}/source/entry.brs` },
                        { src: s`${rootDir}/source/override.brs`, dest: s`${stagingDir}/source/entry.brs` }
                    ]
                } as any);

                expectPathExists(s`${stagingDir}/source/entry.brs`);
                expect(fsExtra.readFileSync(s`${stagingDir}/source/entry.brs`, 'utf8')).to.be.oneOf(['original', 'override']);
            });

            it('clears stagingDir before copying', async () => {
                // pre-populate stagingDir with a stale file
                writeFiles(stagingDir, ['stale/old.brs']);
                writeFiles(rootDir, ['source/main.brs']);

                await rokuDeploy.prepublishToStaging({
                    rootDir: rootDir,
                    stagingDir: stagingDir,
                    resolveFilesArray: false,
                    files: [
                        { src: s`${rootDir}/source/main.brs`, dest: s`${stagingDir}/source/main.brs` }
                    ]
                } as any);

                expectPathNotExists(s`${stagingDir}/stale/old.brs`);
                expectPathExists(s`${stagingDir}/source/main.brs`);
            });
        });
    });

    describe('checkRequest', () => {
        it('throws FailedDeviceResponseError when necessary', () => {
            sinon.stub(rokuDeploy as any, 'getRokuMessagesFromResponseBody').returns({
                errors: ['a bad thing happened']
            } as any);
            let ex;
            try {
                rokuDeploy['checkRequest']({
                    response: {},
                    body: 'something bad!'
                });
            } catch (e) {
                ex = e;
            }
            expect(ex).to.be.instanceof(errors.FailedDeviceResponseError);
        });
    });

    describe('getOptions', () => {
        it('supports deprecated stagingFolderPath option', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return false;
            });
            expect(
                rokuDeploy.getOptions({ stagingFolderPath: 'staging-folder-path' }).stagingDir
            ).to.eql(s`${cwd}/staging-folder-path`);
            expect(
                rokuDeploy.getOptions({ stagingFolderPath: 'staging-folder-path', stagingDir: 'staging-dir' }).stagingDir
            ).to.eql(s`${cwd}/staging-dir`);
            expect(
                rokuDeploy.getOptions({ stagingFolderPath: 'staging-folder-path' }).stagingFolderPath
            ).to.eql(s`${cwd}/staging-folder-path`);
        });

        it('supports deprecated retainStagingFolder option', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return false;
            });
            expect(
                rokuDeploy.getOptions({ retainStagingFolder: true }).retainStagingDir
            ).to.be.true;
            expect(
                rokuDeploy.getOptions({ retainStagingFolder: true, retainStagingDir: false }).retainStagingDir
            ).to.be.false;
            expect(
                rokuDeploy.getOptions({ retainStagingFolder: true, retainStagingDir: false }).retainStagingFolder
            ).to.be.false;
        });

        it('calling with no parameters works', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return false;
            });
            options = rokuDeploy.getOptions(undefined);
            expect(options.stagingDir).to.exist;
        });

        it('calling with empty param object', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return false;
            });
            options = rokuDeploy.getOptions({});
            expect(options.stagingDir).to.exist;
        });

        it('works when passing in stagingDir', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return false;
            });
            options = rokuDeploy.getOptions({
                stagingDir: './staging-dir'
            });
            expect(options.stagingDir.endsWith('staging-dir')).to.be.true;
        });

        it('works when loading stagingDir from rokudeploy.json', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return true;
            });
            sinon.stub(fsExtra, 'readFileSync').returns(`
                {
                    "stagingDir": "./staging-dir"
                }
            `);
            options = rokuDeploy.getOptions();
            expect(options.stagingDir.endsWith('staging-dir')).to.be.true;
        });

        it('supports jsonc for roku-deploy.json', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return (filePath as string).endsWith('rokudeploy.json');
            });
            sinon.stub(fsExtra, 'readFileSync').returns(`
                //leading comment
                {
                    //inner comment
                    "rootDir": "src" //trailing comment
                }
                //trailing comment
            `);
            options = rokuDeploy.getOptions(undefined);
            expect(options.rootDir).to.equal(path.join(process.cwd(), 'src'));
        });

        it('supports jsonc for bsconfig.json', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return (filePath as string).endsWith('bsconfig.json');
            });
            sinon.stub(fsExtra, 'readFileSync').returns(`
                //leading comment
                {
                    //inner comment
                    "rootDir": "src" //trailing comment
                }
                //trailing comment
            `);
            options = rokuDeploy.getOptions(undefined);
            expect(options.rootDir).to.equal(path.join(process.cwd(), 'src'));
        });

        it('catches invalid json with jsonc parser', () => {
            sinon.stub(fsExtra, 'existsSync').callsFake((filePath) => {
                return (filePath as string).endsWith('bsconfig.json');
            });
            sinon.stub(fsExtra, 'readFileSync').returns(`
                {
                    "rootDir": "src"
            `);
            let ex;
            try {
                rokuDeploy.getOptions(undefined);
            } catch (e) {
                ex = e;
            }
            expect(ex).to.exist;
            expect(ex.message.startsWith('Error parsing')).to.be.true;
        });

        it('does not error when no parameter provided', () => {
            expect(rokuDeploy.getOptions(undefined)).to.exist;
        });

        describe('deleteInstalledChannel', () => {
            it('defaults to true', () => {
                expect(rokuDeploy.getOptions({}).deleteInstalledChannel).to.equal(true);
            });

            it('can be overridden', () => {
                expect(rokuDeploy.getOptions({ deleteInstalledChannel: false }).deleteInstalledChannel).to.equal(false);
            });
        });

        describe('packagePort', () => {

            it('defaults to 80', () => {
                expect(rokuDeploy.getOptions({}).packagePort).to.equal(80);
            });

            it('can be overridden', () => {
                expect(rokuDeploy.getOptions({ packagePort: 95 }).packagePort).to.equal(95);
            });

        });

        describe('remotePort', () => {
            it('defaults to 8060', () => {
                expect(rokuDeploy.getOptions({}).remotePort).to.equal(8060);
            });

            it('can be overridden', () => {
                expect(rokuDeploy.getOptions({ remotePort: 1234 }).remotePort).to.equal(1234);
            });
        });

        describe('config file', () => {
            beforeEach(() => {
                process.chdir(rootDir);
            });

            it('if no config file is available it should use the default values', () => {
                expect(rokuDeploy.getOptions().outFile).to.equal('roku-deploy');
            });

            it('if rokudeploy.json config file is available it should use those values instead of the default', () => {
                fsExtra.writeJsonSync(s`${rootDir}/rokudeploy.json`, { outFile: 'rokudeploy-outfile' });
                expect(rokuDeploy.getOptions().outFile).to.equal('rokudeploy-outfile');
            });

            it('if bsconfig.json config file is available it should use those values instead of the default', () => {
                fsExtra.writeJsonSync(`${rootDir}/bsconfig.json`, { outFile: 'bsconfig-outfile' });
                expect(rokuDeploy.getOptions().outFile).to.equal('bsconfig-outfile');
            });

            it('if rokudeploy.json config file is available and bsconfig.json is also available it should use rokudeploy.json instead of bsconfig.json', () => {
                fsExtra.outputJsonSync(`${rootDir}/bsconfig.json`, { outFile: 'bsconfig-outfile' });
                fsExtra.outputJsonSync(`${rootDir}/rokudeploy.json`, { outFile: 'rokudeploy-outfile' });
                expect(rokuDeploy.getOptions().outFile).to.equal('rokudeploy-outfile');
            });

            it('if runtime options are provided, they should override any existing config file options', () => {
                fsExtra.writeJsonSync(`${rootDir}/bsconfig.json`, { outFile: 'bsconfig-outfile' });
                fsExtra.writeJsonSync(`${rootDir}/rokudeploy.json`, { outFile: 'rokudeploy-outfile' });
                expect(rokuDeploy.getOptions({
                    outFile: 'runtime-outfile'
                }).outFile).to.equal('runtime-outfile');
            });

            it('if runtime config should override any existing config file options', () => {
                fsExtra.writeJsonSync(s`${rootDir}/rokudeploy.json`, { outFile: 'rokudeploy-outfile' });
                fsExtra.writeJsonSync(s`${rootDir}/bsconfig`, { outFile: 'rokudeploy-outfile' });

                fsExtra.writeJsonSync(s`${rootDir}/brsconfig.json`, { outFile: 'project-config-outfile' });
                options = {
                    project: 'brsconfig.json'
                };
                expect(rokuDeploy.getOptions(options).outFile).to.equal('project-config-outfile');
            });
        });
    });

    describe('getToFile', () => {
        it('rejects when the write stream emits an error', async () => {
            //intercept the http request so it never tries to network
            sinon.stub(request, 'get').callsFake(() => {
                let req: any = {
                    on: () => req,
                    pipe: () => req
                };
                return req;
            });

            const finalPromise = rokuDeploy['getToFile']({}, s`${tempDir}/out/something.txt`);
            const writeStream = await writeStreamPromise;
            writeStream.emit('error', new Error('write stream blew up'));

            let caught: Error | undefined;
            try {
                await finalPromise;
            } catch (e) {
                caught = e as Error;
            }
            expect(caught?.message).to.equal('write stream blew up');
        });

        it('waits for the write stream to finish writing before resolving', async () => {
            let getToFileIsResolved = false;

            let requestCalled = defer<void>();
            let onResponse = defer<(res) => any>();

            //intercept the http request
            sinon.stub(request, 'get').callsFake(() => {
                requestCalled.resolve();
                let req: any = {
                    on: (event, callback) => {
                        if (event === 'response') {
                            onResponse.resolve(callback);
                        }
                        return req;
                    },
                    pipe: () => {
                        return req;
                    }
                };
                return req;
            });

            const finalPromise = rokuDeploy['getToFile']({}, s`${tempDir}/out/something.txt`).then(() => {
                getToFileIsResolved = true;
            });

            await requestCalled.promise;
            expect(getToFileIsResolved).to.be.false;

            const callback = await onResponse.promise;
            callback({ statusCode: 200 });
            await util.sleep(10);

            expect(getToFileIsResolved).to.be.false;

            const writeStream = await writeStreamPromise;
            writeStream.write('test');
            writeStream.close();

            await finalPromise;
            expect(getToFileIsResolved).to.be.true;
        });
    });

    describe('deployAndSignPackage', () => {
        beforeEach(() => {
            //pretend the deploy worked
            sinon.stub(rokuDeploy, 'deploy').returns(Promise.resolve<any>(null));
            //pretend the sign worked
            sinon.stub(rokuDeploy, 'signExistingPackage').returns(Promise.resolve<any>(null));
            //pretend fetching the signed package worked
            sinon.stub(rokuDeploy, 'retrieveSignedPackage').returns(Promise.resolve<any>('some_local_path'));
        });

        it('succeeds and does proper things with staging folder', async () => {
            let stub = sinon.stub(rokuDeploy['fsExtra'], 'remove').returns(Promise.resolve() as any);

            //this should not fail
            let pkgFilePath = await rokuDeploy.deployAndSignPackage({
                retainStagingDir: false
            });

            //the return value should equal what retrieveSignedPackage returned.
            expect(pkgFilePath).to.equal('some_local_path');

            //fsExtra.remove should have been called
            expect(stub.getCalls()).to.be.lengthOf(1);

            //call it again, but specify true for retainStagingDir
            await rokuDeploy.deployAndSignPackage({
                retainStagingDir: true
            });
            //call count should NOT increase
            expect(stub.getCalls()).to.be.lengthOf(1);

            //call it again, but don't specify retainStagingDir at all (it should default to FALSE)
            await rokuDeploy.deployAndSignPackage({});
            //call count should NOT increase
            expect(stub.getCalls()).to.be.lengthOf(2);
        });

        it('converts to squashfs if we request it to', async () => {
            options.convertToSquashfs = true;
            let stub = sinon.stub(rokuDeploy, 'convertToSquashfs').returns(Promise.resolve<any>(null));
            await rokuDeploy.deployAndSignPackage(options);
            expect(stub.getCalls()).to.be.lengthOf(1);
        });
    });

    describe('setUserAgentIfMissing', () => {
        const currentVersion = fsExtra.readJsonSync(`${__dirname}/../package.json`).version;

        it('getUserAgent caches package version', () => {
            const spy = sinon.spy(fsExtra, 'readJsonSync');
            rokuDeploy['_packageVersion'] = undefined;
            expect(rokuDeploy['getUserAgent']()).to.eql(`roku-deploy/${currentVersion}`);
            expect(rokuDeploy['getUserAgent']()).to.eql(`roku-deploy/${currentVersion}`);

            expect(spy.callCount).to.equal(1);
        });

        it('getUserAgent caches failed package.json read', () => {
            const stub = sinon.stub(fsExtra, 'readJsonSync').throws(new Error('Unable to read package.json'));
            rokuDeploy['_packageVersion'] = undefined;
            expect(rokuDeploy['getUserAgent']()).to.eql(`roku-deploy/unknown`);
            expect(rokuDeploy['getUserAgent']()).to.eql(`roku-deploy/unknown`);

            expect(stub.callCount).to.equal(1);
            rokuDeploy['_packageVersion'] = null;
        });

        it('currentVersion is valid', () => {
            expect(currentVersion).to.exist.and.to.match(/^\d+\.\d+\.\d+.*/);
        });

        it('adds the header container when params has none', () => {
            const params = {} as any;
            rokuDeploy['setUserAgentIfMissing'](params);
            expect(params).to.eql({ headers: { 'User-Agent': `roku-deploy/${currentVersion}` } });
        });

        it('sets the user agent when params has an empty header container', () => {
            const params = { headers: {} } as any;
            rokuDeploy['setUserAgentIfMissing'](params);
            expect(params).to.eql({ headers: { 'User-Agent': `roku-deploy/${currentVersion}` } });
        });

        it('does not overwrite an existing user agent', () => {
            const params = { headers: { 'User-Agent': 'some-other-user-agent' } } as any;
            rokuDeploy['setUserAgentIfMissing'](params);
            expect(params).to.eql({ headers: { 'User-Agent': 'some-other-user-agent' } });
        });

        it('works when we fail to load package version', () => {
            sinon.stub(fsExtra, 'readJsonSync').throws(new Error('Unable to read package.json'));
            rokuDeploy['_packageVersion'] = undefined;
            const params = {} as any;
            rokuDeploy['setUserAgentIfMissing'](params);
            expect(params).to.eql({ headers: { 'User-Agent': 'roku-deploy/unknown' } });
        });
    });

    describe('isUpdateCheckRequiredResponse', () => {
        it('matches on actual response from device', () => {
            const response = `<html>\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"HandheldFriendly\" content=\"True\">\n  <title> Roku Development Kit </title>\n\n  <link rel=\"stylesheet\" type=\"text/css\" media=\"screen\" href=\"css/global.css\" />\n</head>\n<body>\n  <div id=\"root\" style=\"background: #fff\">\n\n  </div>\n\n  <script type=\"text/javascript\" src=\"css/global.js\"></script>\n  <script type=\"text/javascript\">\n  \n      // Include core components and resounce bundle (needed)\n      Shell.resource.set(null, {\n          endpoints: {} \n      });\n      Shell.create('Roku.Event.Key');\n      Shell.create('Roku.Events.Resize');\n      Shell.create('Roku.Events.Scroll');  \n      // Create global navigation and render it\n      var nav = Shell.create('Roku.Nav')\n        .trigger('Enable standalone and utility mode - hide user menu, shopping cart, and etc.')\n        .trigger('Use compact footer')\n        .trigger('Hide footer')\n        .trigger('Render', document.getElementById('root'))\n        .trigger('Remove all feature links from header')\n\n      // Retrieve main content body node\n      var node = nav.invoke('Get main body section mounting node');\n      \n      // Create page container and page header\n      var container = Shell.create('Roku.Nav.Page.Standard').trigger('Render', node);\n      node = container.invoke('Get main body node');\n      container.invoke('Get headline node').innerHTML = 'Failed to check for software update';\n\t  // Cannot reach Software Update Server\n      node.innerHTML = '<p>Please make sure that your Roku device is connected to internet and running most recent software.</p> <p> After connecting to internet, go to system settings and check for software update.</p> ';\n\n      var hrDiv = document.createElement('div');\n      hrDiv.innerHTML = '<hr />';\n      node.appendChild(hrDiv);\n\n      var d = document.createElement('div');\n      d.innerHTML = '<br />';\n      node.appendChild(d);\n\n  </script>\n\n\n  <div style=\"display:none\">\n\n  <font color=\"red\">Please make sure that your Roku device is connected to internet, and running most recent software version (d=953108)</font>\n\n  </div>\n\n</body>\n</html>\n`;
            expect(
                rokuDeploy['isUpdateCheckRequiredResponse'](response)
            ).to.be.true;
        });

        it('matches with some variations to the message', () => {
            const response = `"   FAILED    tocheck\tfor softwareupdate"`;
            expect(
                rokuDeploy['isUpdateCheckRequiredResponse'](response)
            ).to.be.true;
        });
    });

    describe('isUpdateRequiredError', () => {
        it('returns true if the status code is 577', () => {
            expect(
                rokuDeploy['isUpdateRequiredError']({ results: { response: { statusCode: 577 } } })
            ).to.be.true;
        });

        it('returns true if the body is an update response from device', () => {
            const response = `<html>\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"HandheldFriendly\" content=\"True\">\n  <title> Roku Development Kit </title>\n\n  <link rel=\"stylesheet\" type=\"text/css\" media=\"screen\" href=\"css/global.css\" />\n</head>\n<body>\n  <div id=\"root\" style=\"background: #fff\">\n\n  </div>\n\n  <script type=\"text/javascript\" src=\"css/global.js\"></script>\n  <script type=\"text/javascript\">\n  \n      // Include core components and resounce bundle (needed)\n      Shell.resource.set(null, {\n          endpoints: {} \n      });\n      Shell.create('Roku.Event.Key');\n      Shell.create('Roku.Events.Resize');\n      Shell.create('Roku.Events.Scroll');  \n      // Create global navigation and render it\n      var nav = Shell.create('Roku.Nav')\n        .trigger('Enable standalone and utility mode - hide user menu, shopping cart, and etc.')\n        .trigger('Use compact footer')\n        .trigger('Hide footer')\n        .trigger('Render', document.getElementById('root'))\n        .trigger('Remove all feature links from header')\n\n      // Retrieve main content body node\n      var node = nav.invoke('Get main body section mounting node');\n      \n      // Create page container and page header\n      var container = Shell.create('Roku.Nav.Page.Standard').trigger('Render', node);\n      node = container.invoke('Get main body node');\n      container.invoke('Get headline node').innerHTML = 'Failed to check for software update';\n\t  // Cannot reach Software Update Server\n      node.innerHTML = '<p>Please make sure that your Roku device is connected to internet and running most recent software.</p> <p> After connecting to internet, go to system settings and check for software update.</p> ';\n\n      var hrDiv = document.createElement('div');\n      hrDiv.innerHTML = '<hr />';\n      node.appendChild(hrDiv);\n\n      var d = document.createElement('div');\n      d.innerHTML = '<br />';\n      node.appendChild(d);\n\n  </script>\n\n\n  <div style=\"display:none\">\n\n  <font color=\"red\">Please make sure that your Roku device is connected to internet, and running most recent software version (d=953108)</font>\n\n  </div>\n\n</body>\n</html>\n`;
            expect(
                rokuDeploy['isUpdateRequiredError']({ results: { response: { statusCode: 500 }, body: response } })
            ).to.be.true;
        });

        it('returns false on missing results', () => {
            expect(
                rokuDeploy['isUpdateRequiredError']({})
            ).to.be.false;
        });

        it('returns false on missing response', () => {
            expect(
                rokuDeploy['isUpdateRequiredError']({ results: {} })
            ).to.be.false;
        });

        it('returns false on missing status code', () => {
            expect(
                rokuDeploy['isUpdateRequiredError']({ results: { response: {} } })
            ).to.be.false;
        });

        it('returns false on non-string missing body', () => {
            expect(
                rokuDeploy['isUpdateRequiredError']({ results: { response: { statusCode: 500 }, body: false } })
            ).to.be.false;
        });
    });

    describe('listSideloadedPlugins', () => {
        it('is publicly accessible on the instance (not private)', () => {
            //this is a public API method, callable directly without bracket/`as any` access
            expect(rokuDeploy.listSideloadedPlugins).to.be.a('function');
        });

        it('sends the dcl_enabled qs flag', async () => {
            const stub = mockDoGetRequest();
            sinon.stub(rokuDeploy as any, 'getPackagesFromResponseBody').returns([]);
            const result = await rokuDeploy.listSideloadedPlugins({} as any);
            expect(stub.getCall(0).args[0].qs.dcl_enabled).to.eql('1');
            expect(result).to.eql([]);
        });

        it('augments if qs is already defined', async () => {
            sinon.stub(rokuDeploy as any, 'generateBaseRequestOptions').returns({
                qs: {
                    existing: 'value'
                }
            } as any);
            const stub = mockDoGetRequest();
            sinon.stub(rokuDeploy as any, 'getPackagesFromResponseBody').returns([]);
            const result = await rokuDeploy.listSideloadedPlugins({} as any);
            expect(stub.getCall(0).args[0].qs).to.eql({
                existing: 'value',
                dcl_enabled: '1'
            });
            expect(result).to.eql([]);
        });

        it('properly parses the response', async () => {
            const stub = mockDoGetRequest(`
                var params = JSON.parse('{"messages":null,"metadata":{"dev_id":"12345","dev_key":true,"voice_sdk":false},"packages":[{"appType":"channel","archiveFileName":"roku-deploy.zip","fileType":"zip","id":"0","location":"nvram","md5":"a8d2f9974e2736174c1033b8a7183288","pkgPath":"","size":"2267547"}]}');
            `);
            const result = await rokuDeploy.listSideloadedPlugins({} as any);
            expect(stub.getCall(0).args[0].qs.dcl_enabled).to.eql('1');
            expect(result).to.eql([{
                appType: 'channel',
                archiveFileName: 'roku-deploy.zip',
                fileType: 'zip',
                id: '0',
                location: 'nvram',
                md5: 'a8d2f9974e2736174c1033b8a7183288',
                pkgPath: '',
                size: '2267547'
            }]);
        });

        it('parses multiple installed packages (channel and component libraries)', async () => {
            mockDoGetRequest(`
                var params = JSON.parse('{"packages":[{"appType":"channel","archiveFileName":"roku-deploy.zip","fileType":"zip","id":"0","location":"nvram","md5":"a8d2f9974e2736174c1033b8a7183288","pkgPath":"","size":"2267547"},{"appType":"dcl","archiveFileName":"lib1.zip","fileType":"zip","id":"1","location":"nvram","md5":"7221a9bfb63be42f4fc6b0de22584af6","pkgPath":"","size":"1231"},{"appType":"dcl","archiveFileName":"lib2.zip","fileType":"zip","id":"2","location":"nvram","md5":"7221a9bfb63be42f4fc6b0de22584af6","pkgPath":"","size":"1232"}]}');
            `);
            const result = await rokuDeploy.listSideloadedPlugins({} as any);
            expect(result.map(x => x.archiveFileName)).to.eql(['roku-deploy.zip', 'lib1.zip', 'lib2.zip']);
            expect(result.filter(x => x.appType === 'dcl').map(x => x.archiveFileName)).to.eql(['lib1.zip', 'lib2.zip']);
        });

        it('handles when packages is not an array', async () => {
            mockDoGetRequest(`
                var params = JSON.parse('{"messages":null,"metadata":{"dev_id":"12345","dev_key":true,"voice_sdk":false},"packages": 123}');
            `);
            const result = await rokuDeploy.listSideloadedPlugins({} as any);
            expect(result).to.eql([]);
        });

        it('handles when the item is not an object', async () => {
            mockDoGetRequest(`
                var params = JSON.parse('123');
            `);
            const result = await rokuDeploy.listSideloadedPlugins({} as any);
            expect(result).to.eql([]);
        });
    });

    describe('deleteComponentLibrary', () => {
        it('does not crash if qs is undefined', async () => {
            const stub = mockDoPostRequest();

            sinon.stub(rokuDeploy as any, 'generateBaseRequestOptions').returns({} as any);
            await rokuDeploy.deleteComponentLibrary({} as any);

            expect(stub.getCall(0).args[0].qs.dcl_enabled).to.eql('1');
        });

        it('augments if qs is already defined', async () => {
            sinon.stub(rokuDeploy as any, 'generateBaseRequestOptions').returns({
                qs: {
                    existing: 'value'
                }
            } as any);
            const stub = mockDoPostRequest();

            await rokuDeploy.deleteComponentLibrary({} as any);

            expect(stub.getCall(0).args[0].qs).to.eql({
                existing: 'value',
                dcl_enabled: '1'
            });
        });

        it('deletes the component library', async () => {
            options.failOnCompileError = true;
            options.remoteDebug = true;
            options.remoteDebugConnectEarly = true;
            const stub = mockDoPostRequest();

            await rokuDeploy.deleteComponentLibrary({
                host: '0.0.0.0',
                password: 'aaaa',
                fileName: 'fakeFile.zip'
            });

            //ensure we're sending the correct form inputs
            expect(stub.getCall(0).args[0].formData).to.eql({
                mysubmit: 'Delete',
                app_type: 'dcl',
                fileName: 'fakeFile.zip'
            });
            //also set the query string parameter that enables DCL behaviors (this seems to be important as well for some reason...)
            expect(stub.getCall(0).args[0].qs.dcl_enabled).to.eql('1');
        });
    });

    describe('deleteAllComponentLibraries', () => {
        it('sends no requests if there are no DCLs to delete', async () => {
            //return 0 packages
            sinon.stub(rokuDeploy as any, 'listSideloadedPlugins').returns(Promise.resolve([]));
            const stub = sinon.stub(rokuDeploy, 'deleteComponentLibrary').returns(Promise.resolve());
            await rokuDeploy.deleteAllComponentLibraries({} as any);
            expect(stub.called).to.be.false;
        });

        it('sends no requests if there are no DCLs to delete', async () => {
            //return 1 channel package
            sinon.stub(rokuDeploy as any, 'listSideloadedPlugins').returns(Promise.resolve([{
                appType: 'channel',
                archiveFileName: 'roku-deploy.zip',
                fileType: 'zip',
                id: '0',
                location: 'nvram',
                md5: 'a8d2f9974e2736174c1033b8a7183288',
                pkgPath: '',
                size: '2267547'
            }]));
            const stub = sinon.stub(rokuDeploy, 'deleteComponentLibrary').returns(Promise.resolve());
            await rokuDeploy.deleteAllComponentLibraries({} as any);
            expect(stub.called).to.be.false;
        });

        it('sends single request if only have one DCL to delete', async () => {
            //return 1 channel package
            sinon.stub(rokuDeploy as any, 'listSideloadedPlugins').returns(Promise.resolve([{
                appType: 'channel',
                archiveFileName: 'roku-deploy.zip',
                fileType: 'zip',
                id: '0',
                location: 'nvram',
                md5: 'a8d2f9974e2736174c1033b8a7183288',
                pkgPath: '',
                size: '2267547'
            }, {
                appType: 'dcl',
                archiveFileName: 'lib.zip',
                fileType: 'zip',
                id: '0',
                location: 'nvram',
                md5: '7221a9bfb63be42f4fc6b0de22584af6',
                pkgPath: '',
                size: '1231'
            }]));
            const stub = sinon.stub(rokuDeploy, 'deleteComponentLibrary').returns(Promise.resolve());
            await rokuDeploy.deleteAllComponentLibraries({} as any);
            expect(stub.getCall(0).args[0]).to.eql({
                fileName: 'lib.zip'
            });
        });

        it('sends one request for each DCL', async () => {
            //return 1 channel package
            sinon.stub(rokuDeploy as any, 'listSideloadedPlugins').returns(Promise.resolve([{
                appType: 'dcl',
                archiveFileName: 'lib1.zip',
                fileType: 'zip',
                id: '0',
                location: 'nvram',
                md5: '7221a9bfb63be42f4fc6b0de22584af6',
                pkgPath: '',
                size: '1231'
            }, {
                appType: 'channel',
                archiveFileName: 'roku-deploy.zip',
                fileType: 'zip',
                id: '0',
                location: 'nvram',
                md5: 'a8d2f9974e2736174c1033b8a7183288',
                pkgPath: '',
                size: '226754'
            }, {
                appType: 'dcl',
                archiveFileName: 'lib2.zip',
                fileType: 'zip',
                id: '0',
                location: 'nvram',
                md5: '7221a9bfb63be42f4fc6b0de22584af6',
                pkgPath: '',
                size: '1231'
            }]));
            const stub = sinon.stub(rokuDeploy, 'deleteComponentLibrary').returns(Promise.resolve());
            await rokuDeploy.deleteAllComponentLibraries({} as any);
            expect(stub.getCalls().map(x => x.args)).to.eql([
                [{
                    fileName: 'lib1.zip'
                }],
                [{
                    fileName: 'lib2.zip'
                }]
            ]);
        });
    });


    function mockDoGetRequest(body = '', statusCode = 200) {
        return sinon.stub(rokuDeploy as any, 'doGetRequest').callsFake((params) => {
            let results = { response: { statusCode: statusCode }, body: body };
            rokuDeploy['checkRequest'](results);
            return Promise.resolve(results);
        });
    }

    function mockDoPostRequest(body = '', statusCode = 200) {
        return sinon.stub(rokuDeploy as any, 'doPostRequest').callsFake((params) => {
            let results = { response: { statusCode: statusCode }, body: body };
            rokuDeploy['checkRequest'](results);
            return Promise.resolve(results);
        });
    }

    async function assertThrowsAsync(fn) {
        let f = () => { };
        try {
            await fn();
        } catch (e) {
            f = () => {
                throw e;
            };
        } finally {
            assert.throws(f);
        }
    }

    describe('validateDeveloperPassword', () => {
        const CHALLENGE_HEADER = 'Digest qop="auth", realm="rokudev", nonce="abc123"';

        // Minimal Response-like stub — validateDeveloperPassword only reads status + headers.get
        function fakeResponse(status: number, headers: Record<string, string> = {}): any {
            const lower: Record<string, string> = {};
            for (const [k, v] of Object.entries(headers)) {
                lower[k.toLowerCase()] = v;
            }
            return {
                status: status,
                headers: {
                    get: (name: string) => lower[name.toLowerCase()] ?? null
                }
            };
        }

        it('returns true when the device accepts the credentials', async () => {
            const fetchStub = sinon.stub(httpClient, 'fetch')
                .onFirstCall().resolves(fakeResponse(401, { 'www-authenticate': CHALLENGE_HEADER }))
                .onSecondCall().resolves(fakeResponse(200));

            const result = await rokuDeploy.validateDeveloperPassword({ host: '1.2.3.4', password: 'aaaa' });

            expect(result).to.be.true;
            expect(fetchStub.callCount).to.equal(2);
            // Second call carries the computed Authorization header
            const secondCallHeaders = (fetchStub.secondCall.args[1] as any).headers;
            expect(secondCallHeaders.Authorization).to.match(/^Digest /);
            expect(secondCallHeaders.Authorization).to.include('realm="rokudev"');
            expect(secondCallHeaders.Authorization).to.include('nonce="abc123"');
            expect(secondCallHeaders.Authorization).to.include('uri="/plugin_install"');
        });

        it('returns false when the authenticated retry is rejected', async () => {
            sinon.stub(httpClient, 'fetch')
                .onFirstCall().resolves(fakeResponse(401, { 'www-authenticate': CHALLENGE_HEADER }))
                .onSecondCall().resolves(fakeResponse(401, { 'www-authenticate': CHALLENGE_HEADER }));

            const result = await rokuDeploy.validateDeveloperPassword({ host: '1.2.3.4', password: 'wrong' });

            expect(result).to.be.false;
        });

        it('throws DeviceUnreachableError when the first request throws', async () => {
            sinon.stub(httpClient, 'fetch').rejects(new Error('ECONNREFUSED'));

            let thrown: unknown;
            try {
                await rokuDeploy.validateDeveloperPassword({ host: '1.2.3.4', password: 'aaaa' });
            } catch (e) {
                thrown = e;
            }
            expect(thrown).to.be.instanceOf(errors.DeviceUnreachableError);
            expect((thrown as Error).message).to.include('ECONNREFUSED');
        });

        it('throws InvalidDeviceResponseCodeError on an unexpected status (e.g. 500)', async () => {
            sinon.stub(httpClient, 'fetch').resolves(fakeResponse(500));

            let thrown: unknown;
            try {
                await rokuDeploy.validateDeveloperPassword({ host: '1.2.3.4', password: 'aaaa' });
            } catch (e) {
                thrown = e;
            }
            expect(thrown).to.be.instanceOf(errors.InvalidDeviceResponseCodeError);
            expect((thrown as Error).message).to.include('500');
        });

        it('returns false when a 401 has no WWW-Authenticate header', async () => {
            sinon.stub(httpClient, 'fetch').resolves(fakeResponse(401));

            const result = await rokuDeploy.validateDeveloperPassword({ host: '1.2.3.4', password: 'aaaa' });

            expect(result).to.be.false;
        });

        it('uses default port 80, username rokudev, and plugin_install path', async () => {
            const fetchStub = sinon.stub(httpClient, 'fetch')
                .onFirstCall().resolves(fakeResponse(401, { 'www-authenticate': CHALLENGE_HEADER }))
                .onSecondCall().resolves(fakeResponse(200));

            await rokuDeploy.validateDeveloperPassword({ host: 'device.local', password: 'aaaa' });

            expect(fetchStub.firstCall.args[0]).to.equal('http://device.local:80/plugin_install');
            const authHeader = (fetchStub.secondCall.args[1] as any).headers.Authorization as string;
            expect(authHeader).to.include('username="rokudev"');
        });

        it('honors custom username and port', async () => {
            const fetchStub = sinon.stub(httpClient, 'fetch')
                .onFirstCall().resolves(fakeResponse(401, { 'www-authenticate': CHALLENGE_HEADER }))
                .onSecondCall().resolves(fakeResponse(200));

            await rokuDeploy.validateDeveloperPassword({
                host: 'device.local',
                password: 'aaaa',
                username: 'somebody',
                port: 8888
            });

            expect(fetchStub.firstCall.args[0]).to.equal('http://device.local:8888/plugin_install');
            const authHeader = (fetchStub.secondCall.args[1] as any).headers.Authorization as string;
            expect(authHeader).to.include('username="somebody"');
        });

        it('aborts the request when the timeout elapses', async () => {
            sinon.stub(httpClient, 'fetch').callsFake((_url, init?: any) => {
                return new Promise((resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => {
                        const err: any = new Error('aborted');
                        err.name = 'AbortError';
                        reject(err);
                    });
                });
            });

            let thrown: unknown;
            try {
                await rokuDeploy.validateDeveloperPassword({
                    host: '1.2.3.4',
                    password: 'aaaa',
                    timeout: 20
                });
            } catch (e) {
                thrown = e;
            }
            expect(thrown).to.be.instanceOf(errors.DeviceUnreachableError);
        });

        it('stringifies non-Error fetch rejections', async () => {
            sinon.stub(httpClient, 'fetch').callsFake(() => Promise.reject('boom'));

            let thrown: unknown;
            try {
                await rokuDeploy.validateDeveloperPassword({ host: '1.2.3.4', password: 'aaaa' });
            } catch (e) {
                thrown = e;
            }
            expect(thrown).to.be.instanceOf(errors.DeviceUnreachableError);
            expect((thrown as Error).message).to.include('boom');
        });
    });

    describe('parseDigestChallenge', () => {
        it('parses quoted values', () => {
            const parsed = parseDigestChallenge('Digest realm="rokudev", nonce="abc123", qop="auth"');
            expect(parsed).to.deep.equal({ realm: 'rokudev', nonce: 'abc123', qop: 'auth' });
        });

        it('parses bare (unquoted) values', () => {
            const parsed = parseDigestChallenge('Digest realm="rokudev", algorithm=MD5, stale=false');
            expect(parsed.algorithm).to.equal('MD5');
            expect(parsed.stale).to.equal('false');
        });
    });

    describe('buildDigestAuthorization', () => {
        const baseParams = {
            username: 'rokudev',
            password: 'aaaa',
            method: 'HEAD',
            uri: '/plugin_install'
        };

        it('uses MD5-SESS HA1 when algorithm=MD5-SESS', () => {
            const header = buildDigestAuthorization({
                ...baseParams,
                challenge: { realm: 'rokudev', nonce: 'abc', qop: 'auth', algorithm: 'MD5-SESS' }
            });
            expect(header).to.include('algorithm=MD5-SESS');
        });

        it('omits qop/nc/cnonce when the challenge has no qop', () => {
            const header = buildDigestAuthorization({
                ...baseParams,
                challenge: { realm: 'rokudev', nonce: 'abc' }
            });
            expect(header).to.not.include('qop=');
            expect(header).to.not.include('nc=');
            expect(header).to.not.include('cnonce=');
        });

        it('includes opaque when present in the challenge', () => {
            const header = buildDigestAuthorization({
                ...baseParams,
                challenge: { realm: 'rokudev', nonce: 'abc', qop: 'auth', opaque: 'xyz' }
            });
            expect(header).to.include('opaque="xyz"');
        });

        it('defaults missing realm and nonce to empty strings', () => {
            const header = buildDigestAuthorization({
                ...baseParams,
                challenge: { qop: 'auth' }
            });
            expect(header).to.include('realm=""');
            expect(header).to.include('nonce=""');
        });
    });
});

function getFakeResponseBody(messages: string): string {
    return `<html>
        <head>
        <meta charset="utf-8">
        <meta name="HandheldFriendly" content="True">
        <title> Roku Development Kit </title>

        <link rel="stylesheet" type="text/css" media="screen" href="css/global.css" />
        </head>
        <body>
        <div id="root" style="background: #fff">


        </div>

        <!-- Keep it, so old scripts can continue to work -->
        <div style="display:none">
            <font color="red">Failure: Form Error: "archive" Field Not Found
        </font>
            <font color="red"></font>
            <p><font face="Courier">f1338f071efb2ff0f50824a00be3402a <br /> zip file in internal memory (3704254 bytes)</font></p>
        </div>

        <script type="text/javascript" src="css/global.js"></script>
        <script type="text/javascript">

            // Include core components and resounce bundle (needed)
            Shell.resource.set(null, {
                endpoints: {}
            });
            Shell.create('Roku.Event.Key');
            Shell.create('Roku.Events.Resize');
            Shell.create('Roku.Events.Scroll');

            // Create global navigation and render it
            var nav = Shell.create('Roku.Nav')
                .trigger('Enable standalone and utility mode - hide user menu, shopping cart, and etc.')
                .trigger('Use compact footer')
                .trigger('Hide footer')
                .trigger('Render', document.getElementById('root'))
                // Create custom links
                .trigger('Remove all feature links from header')
                .trigger('Add feature link in header', {
                    text: 'Installer',
                    url: 'plugin_install'
                })
                .trigger('Add feature link in header', {
                    text: 'Utilities',
                    url: 'plugin_inspect'
                })

                .trigger('Add feature link in header', { text: 'Packager', url: 'plugin_package' });

            // Retrieve main content body node
            var node = nav.invoke('Get main body section mounting node');

            // Create page container and page header
            var container = Shell.create('Roku.Nav.Page.Standard').trigger('Render', node);
            node = container.invoke('Get main body node');
            container.invoke('Get headline node').innerHTML = 'Development Application Installer';

            node.innerHTML = '<p>Currently Installed Application:</p><p><font face="Courier">f1338f071efb2ff0f50824a00be3402a <br /> zip file in internal memory (3704254 bytes)</font></p>';

            // Set up form in main body content area
            form = Shell.create('Roku.Form')
                .trigger('Set form action URL', 'plugin_install')
                .trigger('Set form encryption type to multi-part')
                .trigger("Add file upload button", {
                    name: "archive",
                    label: "File:"
                })
                .trigger("Add hidden input field", {
                    name: "mysubmit"
            });

            // Render some buttons
            var Delete = document.createElement('BUTTON');
            Delete.className = 'roku-button';
            Delete.innerHTML = 'Delete';
            Delete.onclick = function() {
                form.trigger('Update input field value', { name: 'mysubmit', value: 'Delete'})
                form.trigger('Force submit');
            };
            node.appendChild(Delete);

            if (true)
            {
                // Render some buttons
                var convert = document.createElement('BUTTON');
                convert.className = 'roku-button';
                convert.innerHTML = 'Convert to cramfs';
                convert.onclick = function() {
                    form.trigger('Update input field value', { name: 'mysubmit', value: 'Convert to cramfs'})
                    form.trigger('Force submit');
                };
                node.appendChild(convert);

                var convert2 = document.createElement('BUTTON');
                convert2.className = 'roku-button';
                convert2.innerHTML = 'Convert to squashfs';
                convert2.onclick = function() {
                    form.trigger('Update input field value', { name: 'mysubmit', value: 'Convert to squashfs'})
                    form.trigger('Force submit');
                };
                node.appendChild(convert2);
            }

            var hrDiv = document.createElement('div');
            hrDiv.innerHTML = '<hr />';
            node.appendChild(hrDiv);

            form.trigger('Render', node);

            // Render some buttons
            var submit = document.createElement('BUTTON');
            submit.className = 'roku-button';
            submit.innerHTML = 'Replace';
            submit.onclick = function() {
                form.trigger('Update input field value', { name: 'mysubmit', value: 'replace'})
                if(form.invoke('Validate and get input values').valid === true) {
                    form.trigger('Force submit');
                }
            };
            node.appendChild(submit);

            var d = document.createElement('div');
            d.innerHTML = '<br />';
            node.appendChild(d);

            // Reder messages (info, error, and success)\n${messages}



        </script>

        </body>
    </html>`;
}

const fakePluginPackageResponse = `
<!--
(c) 2019-2023 Roku, Inc.  All content herein is protected by U.S.
copyright and other applicable intellectual property laws and may not be
copied without the express permission of Roku, Inc., which reserves all
rights.  Reuse of any of this content for any purpose without the
permission of Roku, Inc. is strictly prohibited.
-->

<html>
<head>
  <meta charset="utf-8">
  <meta name="HandheldFriendly" content="True">
  <title> Roku Development Kit </title>
  <link rel="stylesheet" type="text/css" media="screen" href="css/global.css" />
</head>
<body>
  <div id="root" style="background: #fff">
  </div>

  <div style="display:none">
</div>
  <div style="display:none">
<a href="pkgs//Pae6cec1eab06a45ca1a7f5b69edd3a20.pkg">Pae6cec1eab06a45ca1a7f5b69edd3a20.pkg</a></div>

  <script type="text/javascript" src="css/global.js"></script>
  <script type="text/javascript" src="js/common.js"></script>
  <script type="text/javascript">
    document.addEventListener("DOMContentLoaded", function (event) {
      var params = JSON.parse('{"messages":null,"metadata":{"dev_id":"85ad433fddab9079e6cc378e736544c21e1f7123","dev_key":true,"voice_sdk":false},"packages":[{"appType":"channel","archiveFileName":"some-package.zip","fileType":"zip","id":"0","location":"sdcard","md5":"da4a98f08d45aea6e14a481ff481ffbe","pkgPath":"pkgs/sdcard0/Pae6cec1eab06a45ca1a7f5b69edd3a20.pkg","size":"455694"}]}');
      var hasPackage = params.packages.length > 0;
  </script>
</body>
</html>
`;
