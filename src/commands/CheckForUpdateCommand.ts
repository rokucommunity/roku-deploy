import { rokuDeploy } from '../index';
import type { CheckForUpdateOptions } from '../index';
import { definedOptions, loadRokuDeployJson, resolveDeviceOption } from './commandUtils';

export class CheckForUpdateCommand {
    async run(args) {
        const config = loadRokuDeployJson(args);

        //checkForUpdate is a password-auth device call (BaseRequestOptions): no ecpPort, no cwd
        const result = await rokuDeploy.checkForUpdate(definedOptions({
            device: resolveDeviceOption(args, config),
            username: args.username ?? config.username,
            password: args.password ?? config.password,
            packagePort: args.packagePort ?? config.packagePort,
            timeout: args.timeout ?? config.timeout
        } satisfies Required<CheckForUpdateOptions>));

        //show whatever the device said about the check
        const { successes, infos, errors } = result.rokuMessages;
        const messages = [...successes, ...infos, ...errors];
        if (messages.length > 0) {
            console.log(messages.join('\n'));
        } else {
            console.log('Update check requested');
        }
    }
}
