import { rokuDeploy } from '../index';
import type { RebootDeviceOptions } from '../index';
import { definedOptions, loadRokuDeployJson, resolveDeviceOption } from './commandUtils';

export class RebootCommand {
    async run(args) {
        const config = loadRokuDeployJson(args);

        console.log('Rebooting the device...');
        //rebootDevice is a password-auth device call (BaseRequestOptions) that also polls over ecp while it waits
        await rokuDeploy.rebootDevice(definedOptions({
            device: resolveDeviceOption(args, config),
            username: args.username ?? config.username,
            password: args.password ?? config.password,
            packagePort: args.packagePort ?? config.packagePort,
            timeout: args.timeout ?? config.timeout,
            ecpPort: args.ecpPort ?? config.ecpPort,
            //waiting is the default, `--no-wait` returns as soon as the device accepts the reboot
            wait: args.wait,
            waitTimeout: args.waitTimeout
        } satisfies Required<RebootDeviceOptions>));
        console.log(args.wait === false ? 'Reboot requested' : 'The device has rebooted');
    }
}
