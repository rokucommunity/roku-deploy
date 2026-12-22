#!/usr/bin/env node
import * as yargs from 'yargs';
import * as path from 'path';
import * as fsExtra from 'fs-extra';
import { SendTextCommand } from './commands/SendTextCommand';
import { StageCommand } from './commands/StageCommand';
import { SideloadCommand } from './commands/SideloadCommand';
import { ConvertToSquashfsCommand } from './commands/ConvertToSquashfsCommand';
import { RekeyDeviceCommand } from './commands/RekeyDeviceCommand';
import { CreateSignedPackageCommand } from './commands/CreateSignedPackageCommand';
import { DeleteDevChannelCommand } from './commands/DeleteDevChannelCommand';
import { RebootCommand } from './commands/RebootCommand';
import { CheckForUpdateCommand } from './commands/CheckForUpdateCommand';
import { CaptureScreenshotCommand } from './commands/CaptureScreenshotCommand';
import { GetDeviceInfoCommand } from './commands/GetDeviceInfoCommand';
import { GetDevIdCommand } from './commands/GetDevIdCommand';
import { ZipCommand } from './commands/ZipCommand';
import { KeyPressCommand } from './commands/KeyPressCommand';
import { KeyUpCommand } from './commands/KeyUpCommand';
import { KeyDownCommand } from './commands/KeyDownCommand';
import { RemoteControlCommand } from './commands/RemoteControlCommand';
import { RceStartCommand } from './commands/RceStartCommand';
import { RceStopCommand } from './commands/RceStopCommand';
import { InitCommand } from './commands/InitCommand';
import { loadRokuDeployJson } from './commands/commandUtils';
import { rokuDeploy } from './index';

void yargs

    //--version is a root-level flag only (yargs would otherwise list it on every command)
    .version(false)
    .option('version', { type: 'boolean', description: 'Show version number', global: false })
    .middleware((args) => {
        if (args.version) {
            console.log(fsExtra.readJsonSync(`${__dirname}/../package.json`).version);
            process.exit(0);
        }
    })
    .option('config', { type: 'string', description: 'Path to the config file (defaults to rokudeploy.json in cwd). Pass --no-config to skip loading any config file', global: true })
    .option('logLevel', { type: 'string', description: 'The log level for roku-deploy output. Falls back to "logLevel" in rokudeploy.json', choices: ['off', 'error', 'warn', 'log', 'info', 'debug', 'trace'], global: true })

    //before running any command: announce which config file feeds this run (even without --verbose, so
    //file-supplied values are never an invisible input; greppable in CI logs), then apply --logLevel,
    //falling back to the config file's logLevel
    .middleware((args: any) => {
        const configPath = typeof args.config === 'string' ? args.config : path.join(args.cwd ?? process.cwd(), 'rokudeploy.json');
        if (args.config !== false && fsExtra.existsSync(configPath)) {
            console.log(`Using config: ${configPath}`);
        }
        const config = loadRokuDeployJson(args);
        const logLevel = args.logLevel ?? config.logLevel;
        if (logLevel !== undefined) {
            rokuDeploy.logger.logLevel = logLevel;
        }
    })

    .command('init', 'Create a fully-commented rokudeploy.json in the current directory', (builder) => {
        return builder
            .option('force', { type: 'boolean', description: 'Overwrite an existing rokudeploy.json', demandOption: false })
            .option('cwd', { type: 'string', description: 'The directory to create the file in', demandOption: false });
    }, (args: any) => {
        return new InitCommand().run(args);
    })

    .command('sideload', ...withConfigHints('sideload', 'Sideload a zip file or a folder to a remote Roku. With --rekey, the signing key is installed first', (builder) => {
        return builder
            .option('zip', { type: 'string', description: 'The file to be sideloaded (instead of a folder), relative to cwd.', demandOption: false })
            .option('dir', { type: 'string', description: 'The folder to be zipped and sideloaded (instead of a zip file), relative to cwd.', demandOption: false })
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port to use for ECP commands (like pressing the home button)', demandOption: false })
            .option('packagePort', { type: 'number', description: 'The port to use for sending a packaging to the device', demandOption: false })
            .option('close', { type: 'boolean', description: 'Close the channel before sideloading. Use --no-close to skip.', demandOption: false })
            .option('timeout', { type: 'number', description: 'The timeout for this command', demandOption: false })
            .option('remoteDebug', { type: 'boolean', description: 'Should the command be run in remote debug mode', demandOption: false })
            .option('remoteDebugConnectEarly', { type: 'boolean', description: 'Should the command connect to the debugger early', demandOption: false })
            .option('failOnCompileError', { type: 'boolean', description: 'Should the command fail if there is a compile error', demandOption: false })
            .option('deleteDevChannel', { type: 'boolean', description: 'Remove the existing dev channel before installing. On by default, use --no-deleteDevChannel to keep it', demandOption: false })
            .option('appType', { type: 'string', description: 'The type of app to sideload. Use \'dcl\' for Device Component Libraries', choices: ['channel', 'dcl'], demandOption: false })
            .option('rekey', { type: 'boolean', description: 'Rekey the device before sideloading, using --pkg, --signingPassword and --devId', demandOption: false })
            .option('pkg', { type: 'string', description: 'The path to the signed package to be used for rekeying, relative to cwd', demandOption: false })
            .option('signingPassword', { type: 'string', description: 'The password of the signing key', demandOption: false })
            .option('devId', { type: 'string', description: 'The dev ID', demandOption: false })
            .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false })
            .option('autoLaunch', { type: 'boolean', description: 'Launch the channel on the device after install. On by default, use --no-autoLaunch to suppress it', demandOption: false })
            .option('incrementBuildNumber', { type: 'boolean', description: 'Rewrite the manifest build_version to a yymmddHHMM timestamp before zipping', demandOption: false })
            .group(['zip', 'dir', 'ecpPort', 'close', 'remoteDebug', 'remoteDebugConnectEarly', 'autoLaunch', 'incrementBuildNumber', 'failOnCompileError', 'deleteDevChannel', 'appType', 'host', 'esn', 'instanceUrl', 'rceToken', 'password', 'packagePort', 'timeout', 'config', 'logLevel'], '')
            .group(['rekey', 'pkg', 'signingPassword', 'devId'], 'Rekey:');
    }), (args: any) => {
        return new SideloadCommand().run(args);
    })

    .command('package', ...withConfigHints('package', 'Create a signed package from the installed dev channel. Optional steps run before it, always in this order: rekey, sideload, squash', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false })
            .option('signingPassword', { type: 'string', description: 'The password of the signing key', demandOption: false })
            .option('appTitle', { type: 'string', description: 'The title of the app to be signed', demandOption: false })
            .option('appVersion', { type: 'string', description: 'The version of the app to be signed', demandOption: false })
            .option('manifestPath', { type: 'string', description: 'The path to the manifest file, relative to cwd', demandOption: false })
            .option('out', { type: 'string', description: 'The location where the signed package will be saved, relative to cwd', demandOption: false, defaultDescription: './out/roku-deploy.pkg' })
            .option('devId', { type: 'string', description: 'The dev ID', demandOption: false })
            .option('rekey', { type: 'boolean', description: 'Rekey the device first, using --pkg, --signingPassword and --devId', demandOption: false })
            .option('pkg', { type: 'string', description: 'The path to the signed package to be used for rekeying, relative to cwd', demandOption: false })
            .option('sideload', { type: 'boolean', description: 'Sideload --zip or --dir before packaging', demandOption: false })
            .option('zip', { type: 'string', description: 'The file to be sideloaded (instead of a folder), relative to cwd', demandOption: false })
            .option('dir', { type: 'string', description: 'The folder to be zipped and sideloaded (instead of a zip file), relative to cwd', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port to use for ECP commands (like pressing the home button)', demandOption: false })
            .option('packagePort', { type: 'number', description: 'The port to use for sending a packaging to the device', demandOption: false })
            .option('close', { type: 'boolean', description: 'Close the channel before sideloading. Use --no-close to skip.', demandOption: false })
            .option('timeout', { type: 'number', description: 'The timeout for this command', demandOption: false })
            .option('failOnCompileError', { type: 'boolean', description: 'Should the command fail if there is a compile error', demandOption: false })
            .option('deleteDevChannel', { type: 'boolean', description: 'Remove the existing dev channel before installing. On by default, use --no-deleteDevChannel to keep it', demandOption: false })
            .option('appType', { type: 'string', description: 'The type of app to sideload. Use \'dcl\' for Device Component Libraries', choices: ['channel', 'dcl'], demandOption: false })
            .option('squash', { type: 'boolean', description: 'Convert the installed channel to squashfs before packaging. On by default, use --no-squash to skip', demandOption: false })
            .option('incrementBuildNumber', { type: 'boolean', description: 'Rewrite the manifest build_version to a yymmddHHMM timestamp before zipping', demandOption: false })
            .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false })
            .group(['signingPassword', 'devId', 'appTitle', 'appVersion', 'manifestPath', 'out', 'host', 'esn', 'instanceUrl', 'rceToken', 'password', 'packagePort', 'timeout', 'config', 'logLevel'], '')
            .group(['rekey', 'pkg'], 'Rekey:')
            .group(['sideload', 'zip', 'dir', 'ecpPort', 'close', 'failOnCompileError', 'deleteDevChannel', 'appType'], 'Sideload:')
            .group(['squash'], 'Squash:');
    }), (args: any) => {
        return new CreateSignedPackageCommand().run(args);
    })

    .command('keyPress', ...withConfigHints('keyPress', 'send keypress command', (builder) => {
        return builder
            .option('key', { type: 'string', description: 'The key to send', demandOption: true })
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port to use for ECP commands like remote key presses', demandOption: false })
            .option('timeout', { type: 'number', description: 'The timeout for this command', demandOption: false });
    }), (args: any) => {
        return new KeyPressCommand().run(args);
    })

    .command('keyUp', ...withConfigHints('keyUp', 'send keyup command', (builder) => {
        return builder
            .option('key', { type: 'string', description: 'The key to send', demandOption: true })
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port to use for ECP commands like remote key presses', demandOption: false })
            .option('timeout', { type: 'number', description: 'The timeout for this command', demandOption: false });
    }), (args: any) => {
        return new KeyUpCommand().run(args);
    })

    .command('keyDown', ...withConfigHints('keyDown', 'send keydown command', (builder) => {
        return builder
            .option('key', { type: 'string', description: 'The key to send', demandOption: true })
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port to use for ECP commands like remote key presses', demandOption: false })
            .option('timeout', { type: 'number', description: 'The timeout for this command', demandOption: false });
    }), (args: any) => {
        return new KeyDownCommand().run(args);
    })

    .command('sendText', ...withConfigHints('sendText', 'Send text command', (builder) => {
        return builder
            .option('text', { type: 'string', description: 'The text to send', demandOption: true })
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port to use for ECP commands like remote key presses', demandOption: false })
            .option('timeout', { type: 'number', description: 'The timeout for this command', demandOption: false });
    }), (args: any) => {
        return new SendTextCommand().run(args);
    })

    .command('remote-control', ...withConfigHints('remote-control', 'Provides a way to send a series of ECP key events similar to how Roku Remote Tool works but from the command line', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port to use for ECP commands like remote key presses', demandOption: false });
    }), (args: any) => {
        return new RemoteControlCommand().run(args);
    })

    .command('stage', ...withConfigHints('stage', 'Copies all of the referenced files to the staging folder', (builder) => {
        return builder
            .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false })
            .option('rootDir', { type: 'string', description: 'The selected root folder to be copied', demandOption: false })
            .option('files', { type: 'array', description: 'An array of source file paths indicating where the source files are', demandOption: false })
            .option('out', { type: 'string', description: 'The selected staging folder where all files will be copied to', demandOption: false })
            .option('incrementBuildNumber', { type: 'boolean', description: 'Rewrite the manifest build_version to a yymmddHHMM timestamp', demandOption: false });
    }), (args: any) => {
        return new StageCommand().run(args);
    })

    .command('squash', ...withConfigHints('squash', 'Convert a pre-existing packaged zip file to a squashfs file', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false });
    }), (args: any) => {
        return new ConvertToSquashfsCommand().run(args);
    })

    .command('rekey', ...withConfigHints('rekey', 'Rekey a device', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false })
            .option('pkg', { type: 'string', description: 'The path to the signed package to be used for rekeying, relative to cwd', demandOption: false })
            .option('signingPassword', { type: 'string', description: 'The password of the signing key', demandOption: false })
            .option('devId', { type: 'string', description: 'The dev ID', demandOption: false })
            .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false });
    }), (args: any) => {
        return new RekeyDeviceCommand().run(args);
    })

    .command('deleteDevChannel', ...withConfigHints('deleteDevChannel', 'Delete an installed channel', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false });
    }), (args: any) => {
        return new DeleteDevChannelCommand().run(args);
    })

    .command('reboot', ...withConfigHints('reboot', 'Reboot a Roku. Waits for the device to come back online unless --no-wait is given', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false })
            .option('ecpPort', { type: 'number', description: 'The port used to check that the device is back online', demandOption: false })
            .option('timeout', { type: 'number', description: 'The timeout for the reboot request, in milliseconds', demandOption: false })
            .option('wait', { type: 'boolean', description: 'Wait for the device to go offline and come back online before exiting. Use --no-wait to exit right after the reboot is requested', demandOption: false, defaultDescription: 'true' })
            .option('waitTimeout', { type: 'number', description: 'How long --wait polls before giving up, in milliseconds', demandOption: false, defaultDescription: '120000' });
    }), (args: any) => {
        return new RebootCommand().run(args);
    })

    .command('checkForUpdate', ...withConfigHints('checkForUpdate', 'Ask a Roku to check for a software update. A device that finds one may reboot to install it', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false });
    }), (args: any) => {
        return new CheckForUpdateCommand().run(args);
    })

    .command('screenshot', ...withConfigHints('screenshot', 'Take a screenshot', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('password', { type: 'string', description: 'The password of the target Roku', demandOption: false })
            .option('out', { type: 'string', description: 'The location where the screenshot will be saved relative to cwd', demandOption: false, defaultDescription: './out/roku-deploy.jpg' })
            .option('autoExtension', { type: 'boolean', description: 'Automatically handle file extension based on device response. When false (default), filename is used exactly as provided.', demandOption: false })
            .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false });
    }), (args: any) => {
        return new CaptureScreenshotCommand().run(args);
    })

    .command('getDeviceInfo', ...withConfigHints('getDeviceInfo', 'Get the `device-info` response from a Roku device', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
            .option('enhance', { type: 'boolean', description: 'Camel-case the device-info property names and convert boolean/number strings to real booleans/numbers', demandOption: false });
    }), (args: any) => {
        return new GetDeviceInfoCommand().run(args);
    })

    .command('getDevId', ...withConfigHints('getDevId', 'Get Dev ID', (builder) => {
        return builder
            .option('host', { type: 'string', description: 'The IP Address of the target Roku', demandOption: false, conflicts: ['esn', 'instanceUrl'] })
            .option('esn', { type: 'string', description: 'The serial number (ESN) of a Roku Cloud Emulator (RCE) device (instead of --host)', demandOption: false, conflicts: ['instanceUrl'] })
            .option('instanceUrl', { type: 'string', description: 'The instance api url of a running RCE device (instead of --host or --esn)', demandOption: false })
            .option('rceToken', { type: 'string', description: 'The RCE bearer token used with --esn or --instanceUrl. Falls back to "rceToken" in rokudeploy.json', demandOption: false });
    }), (args: any) => {
        return new GetDevIdCommand().run(args);
    })

    .command('rce', 'Manage Roku Cloud Emulator (RCE) devices', (rceBuilder) => {
        return rceBuilder
            .command('start', ...withConfigHints('rce start', 'Boot an RCE device from a snapshot', (builder) => {
                return builder
                    .option('token', { type: 'string', description: 'The RCE bearer token. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
                    .option('deviceId', { type: 'number', description: 'The numeric management-api id of the RCE device', demandOption: false })
                    .option('esn', { type: 'string', description: 'The serial number (ESN) of the RCE device (instead of a deviceId)', demandOption: false })
                    .option('snapshot', { type: 'string', description: 'The name of the snapshot to boot from (\'live\' selects the live snapshot). Defaults to the live snapshot', demandOption: false })
                    .option('snapshotId', { type: 'number', description: 'The id of the snapshot to boot from (instead of a snapshot name)', demandOption: false })
                    .option('firmwareVersionId', { type: 'string', description: 'The firmware to boot with. Defaults to the snapshot\'s firmware, then the device\'s, then the first available for the device type', demandOption: false })
                    .option('maxRuntime', { type: 'number', description: 'The maximum runtime for the device instance, in seconds', demandOption: false, defaultDescription: '3600' })
                    .option('wait', { type: 'boolean', description: 'Wait for the device to reach the \'running\' status before exiting', demandOption: false })
                    .option('timeout', { type: 'number', description: 'How long --wait polls before giving up, in seconds', demandOption: false, defaultDescription: '600' })
                    .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false })
                    .conflicts('deviceId', 'esn')
                    .conflicts('snapshot', 'snapshotId');
            }), (args: any) => {
                return new RceStartCommand().run(args);
            })
            .command('stop', ...withConfigHints('rce stop', 'Shut down a running RCE device', (builder) => {
                return builder
                    .option('token', { type: 'string', description: 'The RCE bearer token. Falls back to "rceToken" in rokudeploy.json', demandOption: false })
                    .option('deviceId', { type: 'number', description: 'The numeric management-api id of the RCE device', demandOption: false })
                    .option('esn', { type: 'string', description: 'The serial number (ESN) of the RCE device (instead of a deviceId)', demandOption: false })
                    .option('wait', { type: 'boolean', description: 'Wait for the device to reach the \'shutdown\' status before exiting', demandOption: false })
                    .option('timeout', { type: 'number', description: 'How long --wait polls before giving up, in seconds', demandOption: false, defaultDescription: '600' })
                    .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false })
                    .conflicts('deviceId', 'esn');
            }), (args: any) => {
                return new RceStopCommand().run(args);
            })
            .demandCommand(1, 'Please specify an rce command');
    })

    .command('zip', ...withConfigHints('zip', 'Zip a folder into a package', (builder) => {
        return builder
            .option('dir', { type: 'string', description: 'The folder to be zipped', demandOption: false })
            .option('files', { type: 'array', description: 'Optional file patterns to filter which files are included (defaults to all files)', demandOption: false })
            .option('out', { type: 'string', description: 'The path to the zip file that will be created, relative to cwd', demandOption: false, alias: 'outZip' })
            .option('incrementBuildNumber', { type: 'boolean', description: 'Rewrite the manifest build_version to a yymmddHHMM timestamp', demandOption: false })
            .option('cwd', { type: 'string', description: 'The current working directory to use for relative paths', demandOption: false });
    }), (args: any) => {
        return new ZipCommand().run(args);
    })

    .strict()
    .argv;

//--help support for the commands above (function declarations, so they can live below the chain that uses them)

/**
 * The config file a `--help` run would read, honoring the same `--cwd`, `--config` and `--no-config` flags
 * the command itself does, with its values. Undefined when help was not requested, when config loading is
 * off, or when the file is missing or unparseable (the real run reports the latter).
 */
function configForHelp(argv: string[] = process.argv): { path: string; values: Record<string, any> } | undefined {
    if (!argv.includes('--help') || argv.includes('--no-config')) {
        return undefined;
    }
    const flag = (name: string) => {
        const index = argv.findIndex(arg => arg === `--${name}` || arg.startsWith(`--${name}=`));
        if (index < 0) {
            return undefined;
        }
        return argv[index].includes('=') ? argv[index].split('=').slice(1).join('=') : argv[index + 1];
    };
    const cwd = path.resolve(flag('cwd') ?? process.cwd());
    const config = flag('config');
    //same resolution as the loader: an explicit --config is taken as given, the default lives in cwd
    const configPath = config ? path.resolve(config) : path.join(cwd, 'rokudeploy.json');
    if (!fsExtra.existsSync(configPath)) {
        return undefined;
    }
    try {
        return { path: configPath, values: loadRokuDeployJson({ cwd: cwd, config: config ?? true }) };
    } catch {
        return undefined;
    }
}

/**
 * The yargs `description` and `builder` for a command whose `--help` names the config file in play and the
 * keys it sets that this command reads (keys only, never values, so secrets stay out of the terminal). The
 * list is limited to the options the builder declares, plus `device` for commands that take `--host`,
 * `--esn` or `--instanceUrl`. Spread into `.command(name, ...withConfigHints(name, description, builder), handler)`.
 */
function withConfigHints<T>(command: string, description: string, build: (builder: yargs.Argv<T>) => yargs.Argv<any>, argv: string[] = process.argv): [string, (builder: yargs.Argv<T>) => yargs.Argv<any>] {
    return [description, (builder) => {
        const built = build(builder);
        const config = command.split(' ').every(word => argv.includes(word)) ? configForHelp(argv) : undefined;
        if (config) {
            //getOptions() is not in the yargs typings but is a public method on the instance
            const declared = Object.keys((built as any).getOptions().key);
            if (['host', 'esn', 'instanceUrl'].some(name => declared.includes(name))) {
                declared.push('device');
            }
            const keys = Object.keys(config.values).filter(key => declared.includes(key));
            const cwd = process.cwd();
            const shown = config.path.startsWith(cwd + path.sep) ? `.${path.sep}${path.relative(cwd, config.path)}` : config.path;
            const lines = [`$0 ${command}`, '', description, '', `Using config: ${shown}`];
            if (keys.length > 0) {
                lines.push(`Using values from config: ${keys.join(', ')}`);
            }
            //yargs only fills in a command's usage when none was set, so this replaces the default header
            built.usage(lines.join('\n'));
        }
        return built;
    }];
}
