import { expect } from 'chai';
import * as fsExtra from 'fs-extra';
import * as path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';
import { rokuDeploy } from './index';
import { standardizePath as s } from './util';
import { tempDir } from './testUtils.spec';
import { sampleConfigPath } from './commands/InitCommand';
import type { RokuDeployOptions } from './RokuDeployOptions';

//a template carrying every RokuDeployOptions key. The `Record<keyof RokuDeployOptions, true>` annotation
//fails to compile the moment an option is added, renamed, or typo'd, so the key check below can never
//silently drift from the real option shape.
const optionTemplate: Record<keyof RokuDeployOptions, true> = {
    rootDir: true,
    appType: true,
    files: true,
    device: true,
    packagePort: true,
    ecpPort: true,
    screenshotDir: true,
    timeout: true,
    username: true,
    password: true,
    signingPassword: true,
    devId: true,
    failOnCompileError: true,
    logLevel: true,
    deleteDevChannel: true,
    packageUploadOverrides: true,
    rceToken: true,
    stagingDir: true,
    outFile: true,
    convertToSquashfs: true,
    rekeySignedPackage: true,
    autoLaunch: true,
    incrementBuildNumber: true,
    outDir: true,
    stagingFolderPath: true,
    host: true,
    remotePort: true,
    deleteInstalledChannel: true
};

//the keys the sample is allowed to use, derived from the template so the list maintains itself
const sampleKeys = Object.keys(optionTemplate);
//the keys the sample's inline device config may use: the DeviceConfig targeting identifiers plus the
//Roku `password` the sample documents alongside the host
const deviceEntryKeys = ['host', 'password', 'esn', 'id', 'instanceUrl', 'rceToken'];

/**
 * The sample lists its values but ships most of them commented out (`// "key": value,`), tsc --init
 * style. Strip that leading `// ` so the disabled values parse too and can be checked against the types.
 */
function uncommentOptions(text: string) {
    return text.replace(/^(\s*)\/\/ ?/gm, '$1');
}

describe('src/rokudeploy.sample.jsonc', () => {
    let text: string;
    let live: RokuDeployOptions;
    let full: RokuDeployOptions;

    beforeEach(() => {
        fsExtra.emptyDirSync(tempDir);
        text = fsExtra.readFileSync(sampleConfigPath).toString();
        live = rokuDeploy.loadConfigFile({ configPath: sampleConfigPath });
        const errors = [];
        full = parseJsonc(uncommentOptions(text), errors, { allowTrailingComma: true });
        expect(errors, 'the sample with every value enabled must still parse').to.eql([]);
    });

    afterEach(() => {
        fsExtra.removeSync(tempDir);
    });

    it('enables nothing out of the box, so a fresh config changes no behavior until edited', () => {
        //everything the sample ships enabled must be blank/default, so loading it is a no-op
        expect(live.device).to.eql({ host: '', password: '' });
        //rootDir "./" means the folder holding the config file itself
        expect(live.rootDir).to.equal(path.dirname(path.resolve(sampleConfigPath)));
        //nothing else is enabled
        const enabledKeys = Object.keys(live).filter(key => !['device', 'rootDir', 'files'].includes(key));
        expect(enabledKeys).to.eql([]);
    });

    it('uses only keys that exist on RokuDeployOptions', () => {
        const unknown = Object.keys(full).filter(key => !sampleKeys.includes(key));
        expect(unknown).to.eql([]);
    });

    it('uses only device keys that exist on the device entry type', () => {
        const entries = [full.device as unknown as Record<string, unknown>];
        for (const entry of entries) {
            const unknown = Object.keys(entry).filter(key => !deviceEntryKeys.includes(key));
            expect(unknown, `device entry ${JSON.stringify(entry)}`).to.eql([]);
        }
    });

    it('leaves every secret and account-specific identifier blank rather than showing a placeholder', () => {
        const blanks = ['password', 'rceToken', 'signingPassword', 'rekeySignedPackage'];
        for (const key of blanks) {
            //capture just the quoted value, so an inline `{ ..., "password": "" }` is read correctly
            const values = [...text.matchAll(new RegExp(`"${key}": "([^"]*)"`, 'g'))].map(match => match[1]);
            expect(values, key).to.not.be.empty;
            expect(values.every(value => value === ''), `${key} values: ${values.map(v => `"${v}"`).join(', ')}`).to.equal(true);
        }
    });

    //line-based checks split on \r?\n: a Windows checkout with autocrlf hands us CRLF text
    it('keeps every scalar value on a single line so it can be enabled by deleting the leading slashes', () => {
        //a multi-line commented-out value would not survive uncommentOptions(), so guard the format itself
        const commentedOpeners = text.split(/\r?\n/).filter(line => /^\s*\/\/ "[^"]+":.*[[{]\s*$/.test(line) && !/\].*\/\*/.test(line));
        expect(commentedOpeners).to.eql([]);
    });

    it('aligns every description comment to the same column', () => {
        const columns = new Set(
            text.split(/\r?\n/)
                .map(line => /^(.*?\S)\s{2,}\/\* .* \*\/$/.exec(line))
                .filter(match => match && !match[1].trim().startsWith('/*'))
                //lastIndexOf: glob values like "**/*.*" contain "/*" too
                .map(match => match[0].lastIndexOf('/*'))
        );
        expect([...columns], 'description comments start at more than one column').to.have.lengthOf(1);
    });

    it('loads every value at the top level once enabled, with no nesting by command', () => {
        const enabledPath = s`${tempDir}/rokudeploy.json`;
        fsExtra.outputFileSync(enabledPath, uncommentOptions(text));
        const config = rokuDeploy.loadConfigFile({ configPath: enabledPath });
        expect(config.rootDir).to.equal(path.resolve(tempDir));
        expect(config.stagingDir).to.equal(path.resolve(tempDir, 'out/.roku-deploy-staging'));
        expect(config.outFile).to.equal('roku-deploy');
        expect(config.convertToSquashfs).to.equal(false);
    });
});
