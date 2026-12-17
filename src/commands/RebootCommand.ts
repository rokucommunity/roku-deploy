import { rokuDeploy } from '../index';
import type { RebootDeviceOptions } from '../index';
import { defaultRebootWaitTimeoutSeconds, definedOptions, loadRokuDeployJson, readDeviceUptime, resolveDeviceOption, waitForDeviceReboot } from './commandUtils';

export class RebootCommand {
    async run(args) {
        const config = loadRokuDeployJson(args);
        const device = resolveDeviceOption(args, config);
        const ecpPort = args.ecpPort ?? config.ecpPort;
        //waiting is the default, `--no-wait` returns as soon as the device accepts the reboot
        const wait = args.wait ?? true;

        //rebootDevice is a password-auth device call (BaseRequestOptions): no ecpPort, no cwd
        const requestOptions = definedOptions({
            device: device,
            username: args.username ?? config.username,
            password: args.password ?? config.password,
            packagePort: args.packagePort ?? config.packagePort,
            timeout: args.timeout ?? config.timeout
        } satisfies Required<RebootDeviceOptions>);

        //a finished reboot shows as the uptime dropping below what it was before, so read it first
        const baselineUptime = wait ? await readDeviceUptime({ device: device, ecpPort: ecpPort }) : undefined;

        await rokuDeploy.rebootDevice(requestOptions);

        if (wait) {
            console.log('Reboot requested, waiting for the device to come back online...');
            await waitForDeviceReboot({
                device: device,
                ecpPort: ecpPort,
                username: requestOptions.username,
                password: requestOptions.password,
                packagePort: requestOptions.packagePort,
                baselineUptime: baselineUptime,
                timeoutSeconds: args.waitTimeout ?? defaultRebootWaitTimeoutSeconds
            });
            console.log('The device is back online');
        } else {
            console.log('Reboot requested');
        }
    }
}
