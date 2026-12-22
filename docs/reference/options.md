# roku-deploy Options

Here are the available options. The defaults are shown to the right of the option name, but all can be overridden.

- **host:** string (*required*)
    The IP address or hostname of the target Roku device. Example: `"192.168.1.21"`

- **password:** string (*required*)
    The password for logging in to the developer portal on the target Roku device.

- **signingPassword:** string (*required for signing*)
    The password used for creating signed packages.

- **rekeySignedPackage:** string (*required for rekeying*)
    Path to a copy of the signed package you want to use for rekeying.

- **devId:** string
    Dev ID we are expecting the device to have. If supplied we check that the dev ID returned after keying matches what we expected.

- **outDir?:** string = `"./out"`
    A full path to the folder where the zip/pkg package should be placed.

- **outFile?:** string = `"roku-deploy"`
    The base filename the zip/pkg file should be given (excluding the extension).

- **rootDir?:** string = `'./'`
    The root path to the folder holding your project. The manifest file should be directly underneath this folder. Use this option when your Roku project is in a subdirectory of where roku-deploy is installed.

- **files?:** ( string | { src: string; dest: string; } ) [] =
    ```
    [
        "source/**/*.*",
        "components/**/*.*",
        "images/**/*.*",
        "locale/**/*",
        "manifest"
    ]
    ```
    An array of file paths, globs, or `{src:string;dest:string}` objects that will be copied into the deployment package.

    Using the `{src;dest}` objects will allow you to move files into different destination paths in the deployment package. This would be useful for copying environment-specific configs into a common config location (i.e. copy from `"ProjectRoot\configs\dev.config.json"` to `"roku-deploy.zip\config.json"`). Here's a sample:

    ```jsonc
    //deploy configs/dev.config.json as config.json
    {
        "src": "configs/dev.config.json",
        "dest": "config.json"
    }
    ```

    ```jsonc
    //you can omit the filename in dest if you want the file to keep its name. Just end dest with a trailing slash.
    {
        "src": "languages/english/language.xml",
        "dest": "languages/"
    }
    ```

    This will result in the `[sourceFolder]/configs/dev.config.json` file being copied to the zip file and named `"config.json"`.

    You can also provide negated globs (thanks to [glob-all](https://www.npmjs.com/package/glob-all)). So something like this would include all component files EXCEPT for specs:

    ```
    files: [
        'components/**/*.*',
        '!components/**/*.spec.*'
    ]
    ```

    *NOTE:* If you override this `files` property, you need to provide **all** config values, as your array will completely overwrite the default. See the [Files Array](../guides/files-array.md) for details.

- **retainStagingFolder?:** boolean = `false`
    Set this to true to prevent the staging folder from being deleted after creating the package. This is helpful for troubleshooting why your package isn't being created the way you expected.

- **stagingDir?:** string = `` `${options.outDir}/.roku-deploy-staging` ``
    The path to the staging folder (where roku-deploy places all of the files right before zipping them up).

- **convertToSquashfs?:** boolean = `false`
    If true we convert to squashfs before creating the pkg file.

- **incrementBuildNumber?:** boolean = `false`
    If true we increment the build number to be a timestamp in the format yymmddHHMM.

- **username?:** string = `"rokudev"`
    The username for the Roku box. This will always be `'rokudev'`, but is allowed to be passed in just in case Roku adds support for custom usernames in the future.

- **packagePort?:** string = 80
    The port used for package-related requests. This is mainly used for things like emulators, or when your Roku is behind a firewall with a port-forward.

- **remotePort?:** string = 8060
    The port used for sending remote control commands (like home press or back press). This is mainly used for things like emulators, or when your Roku is behind a firewall with a port-forward.

- **remoteDebug?:** boolean = false
    When publishing a side-loaded channel this flag can be used to enable the socket-based BrightScript debug protocol. This should always be `false` unless you're creating a plugin for an editor such as VSCode, Atom, Sublime, etc. More information on the BrightScript debug protocol can be found [here](https://developer.roku.com/en-ca/docs/developer-program/debugging/socket-based-debugger.md).

- **deleteInstalledChannel?:** boolean = true
    If true the previously installed dev channel will be deleted before installing the new one.

Click [here](https://github.com/rokucommunity/roku-deploy/blob/master/src/RokuDeployOptions.ts) to see the TypeScript interface for these options.
