# roku-deploy

This is the V4 branch, it's a work in progress.

Publish Roku projects to a Roku device by using Node.js.

Documentation: [rokucommunity.github.io/roku-deploy](https://rokucommunity.github.io/roku-deploy/)

[![build status](https://img.shields.io/github/actions/workflow/status/rokucommunity/roku-deploy/build.yml?branch=master)](https://github.com/rokucommunity/roku-deploy/actions?query=branch%3Amaster+workflow%3Abuild)
[![coverage status](https://img.shields.io/coveralls/github/rokucommunity/roku-deploy?logo=coveralls)](https://coveralls.io/github/rokucommunity/roku-deploy?branch=master)
[![monthly downloads](https://img.shields.io/npm/dm/roku-deploy.svg?sanitize=true&logo=npm&logoColor=)](https://npmcharts.com/compare/roku-deploy?minimal=true)
[![npm version](https://img.shields.io/npm/v/roku-deploy.svg?logo=npm)](https://www.npmjs.com/package/roku-deploy)
[![license](https://img.shields.io/github/license/rokucommunity/roku-deploy.svg)](LICENSE)
[![Slack](https://img.shields.io/badge/Slack-RokuCommunity-4A154B?logo=slack)](https://join.slack.com/t/rokudevelopers/shared_invite/zt-4vw7rg6v-NH46oY7hTktpRIBM_zGvwA)

### Table of Contents
- [Installation](#installation)
- [Requirements](#requirements)
- [Upgrading to V4](#upgrading-to-v4)
- [CLI Usage](#cli-usage)
- [JavaScript Usage](#javascript-usage)
- [Options Priority Order](#options-priority-order)
- [Files Array](#files-array)
- [Available roku-deploy Options](#available-roku-deploy-options)
- [Troubleshooting](#troubleshooting)
- [Changelog](#changelog)

## Installation

    npm install roku-deploy

## Requirements

1. Your project must be structured the way that Roku expects. The source files can be in a subdirectory (using the `rootDir` config option), but whever your roku files exist, they must align with the following folder structure:

    components/
    images/
    source/
    manifest
    locale/
    fonts/

2. You should create a rokudeploy.json file at the root of your project that contains all of the overrides to the default options. roku-deploy will auto-detect this file and use it when possible. (**note**: `rokudeploy.json` is jsonc, which means it supports comments).

sample rokudeploy.json

```jsonc
{
    "host": "192.168.1.101",
    "password": "securePassword"
}
```

To start from a fully-commented config that lists every option (all commented out, `tsc --init` style), run:

```shell
npx roku-deploy init
```

This writes [rokudeploy.json](src/rokudeploy.sample.jsonc) to the current directory. Pass `--force` to overwrite an existing file.

## Upgrading to v4
The new release has a few breaking changes that is worth going over in order to prepare developers for what they will need to change when they choose to upgrade.

### JavaScript functions don't load config files from disk
In v3, files like `roku-deploy.json` and `bsconfig.json` would be loaded anytime a rokuDeploy function was called through the NodeJS api. This functionality has been removed in v4 so that developers have more control over when the config files are loaded. If your script needs to load the config file values, you can simply call `RokuDeploy.loadOptionsFromJson` before calling the desired rokuDeploy function. This will default to load from `rokudeploy.json`. Here's an example:

```javascript
const config = {
    //load options from the `rokudeploy.json` file. You can specify current working directory here.
    ...RokuDeploy.loadOptionsFromJson({ cwd: process.cwd() })
};
await rokuDeploy.sideload(config);
```

### Removed support for bsconfig.json
We've removed support for loading `bsconfig.json` files. This was introduced in v3, but sometimes causes confusion between various systems (like brighterscript, vscode extension, etc). If you need to load values from a `bsconfig.json`, you can explicitly specify the config path. Like this:

```javascript
const config = {
    //load options from a custom config file
    ...RokuDeploy.loadOptionsFromJson({ configPath: './bsconfig.json' })
};
//call some rokuDeploy function
await rokuDeploy.sideload(config);
```

### Changed, added, or moved some functions in the main Node API
Another set of changes are the names and features available in the Node API. Some have been renamed and others have been change to be used only as CLI commands in order to organize and simplify what is offered. Renamed functions:
- `zipPackage()` -> `zip()`
- `pressHomeButton()` -> `closeChannel()`
- `publish()` -> `sideload()`
- `signExistingPackage()` -> `package()`
- `deleteInstalledChannel()` -> `deleteDevChannel()`
- `takeScreenshot()` -> `screenshot()`
- `convertToSquashfs()` -> `squash()`
- `rekeyDevice()` -> `rekey()`

Some functions were added to help with certain developer usecases. These mostly allow for any remote-to-Roku interaction:
- `keyPress()`
- `keyUp()`
- `keyDown()`
- `sendText()`

Previously, some functions were available in the Node API, but have been moved to CLI commands. These are:
- `deploy()`
- `createPackage()`
- `deployAndSignPackage()`

### Default file array changed
Lastly, the default files array has changed. node modules and static analysis files have been excluded to speed up load times. Also, `fonts/` and `locale/` was added as they are in some Roku documentation. The new default array can be seen in the section titled [Files Array](#files-array)

## CLI Usage

### Create a config file
Write a fully-commented `rokudeploy.json` listing every option to the current directory:
```shell
npx roku-deploy init
```

### Sideload a project to your Roku device
Sideload a .zip package or directory to a roku device. By default, the channel is closed before sideloading. Use `--no-close` to skip this.
```shell
# Sideload a zip file
npx roku-deploy sideload --host 'ip.of.roku' --password 'password' --zip './path/to/your/app.zip'

# Sideload from a directory (will be zipped first automatically)
npx roku-deploy sideload --host 'ip.of.roku' --password 'password' --dir './path/to/your/project'

# Sideload without closing the channel first
npx roku-deploy sideload --host 'ip.of.roku' --password 'password' --zip './path/to/your/app.zip' --no-close
```

### Create a signed package from an existing dev channel
```shell
npx roku-deploy package --host 'ip.of.roku' --password 'password' --signingPassword 'signing password' --out './out/my-app.pkg'
```

### Stage files to a directory
Copy your project files to a staging directory:
```shell
npx roku-deploy stage --rootDir './path/to/root/dir' --out './path/to/staging/dir'
```

### Zip a directory
Create a zip file from a directory:
```shell
npx roku-deploy zip --dir './path/to/directory' --out './path/to/output.zip'
```

### Remote control commands
Send key presses to your Roku:
```shell
# Press a key
npx roku-deploy keyPress --key 'Home' --host 'ip.of.roku'

# Hold a key down
npx roku-deploy keyDown --key 'Up' --host 'ip.of.roku'

# Release a key
npx roku-deploy keyUp --key 'Up' --host 'ip.of.roku'

# Send text to the device
npx roku-deploy sendText --text 'Hello World' --host 'ip.of.roku'

# Interactive remote control mode
npx roku-deploy remote-control --host 'ip.of.roku'
```

### Convert to SquashFS
Convert your dev channel to SquashFS format:
```shell
npx roku-deploy squash --host 'ip.of.roku' --password 'password'
```

### Device management
```shell
# Take a screenshot (filename used exactly as provided)
npx roku-deploy screenshot --host 'ip.of.roku' --password 'password' --out './screenshot.jpg'

# Take a screenshot with auto extension handling (appends/swaps extension based on device response)
npx roku-deploy screenshot --host 'ip.of.roku' --password 'password' --out './screenshot' --autoExtension

# Rekey a device with a signed package
npx roku-deploy rekey --host 'ip.of.roku' --password 'password' --pkg './path/to/signed.pkg' --signingPassword 'signing password'

# Delete the dev channel
npx roku-deploy deleteDevChannel --host 'ip.of.roku' --password 'password'

# Reboot the device and wait for it to come back online (add --no-wait to return right after the reboot is requested)
npx roku-deploy reboot --host 'ip.of.roku' --password 'password'

# Ask the device to check for a software update (a device that finds one may reboot to install it)
npx roku-deploy checkForUpdate --host 'ip.of.roku' --password 'password'

# Get device information
npx roku-deploy getDeviceInfo --host 'ip.of.roku'

# Get device ID
npx roku-deploy getDevId --host 'ip.of.roku'
```

You can view the full list of commands and their options by running:

```shell
npx roku-deploy --help
```

## JavaScript Usage

### Copying the files to staging
If you'd like to use roku-deploy to copy files to a staging folder, you can do the following:
```typescript
import { rokuDeploy } from 'roku-deploy';
rokuDeploy.stage({
    rootDir: "folder/with/your/source/code",
    out: 'path/to/staging/folder',
    files: [
        "source/**/*",
        "components/**/*",
        "images/**/*",
        "manifest",
        "locale/**/*",
        "fonts/**/*"
    ],
    //...other options if necessary
}).then(function(){
    //the files have been copied to staging
}, function(error) {
    //it failed
    console.error(error);
});
```

### Creating a zip from an already-populated staging folder
Use this logic if you'd like to create a zip from your application folder.
```typescript
//create a signed package of your project
rokuDeploy.zip({
    outDir: 'folder/to/put/zip',
    dir: 'path/to/files/to/zip',
    outFile: 'filename-of-your-app.zip',
    //...other options if necessary
}).then(function(){
    //the zip has been created
}, function(error) {
    //it failed
    console.error(error);
});
```

### Pressing the Home key
```typescript
rokuDeploy.keyPress({
    key: 'Home',
    //...other options if necessary
})
```

### Sideloading a project
Sideload a zip file, a directory, or a pre-built zip at the default `outDir`/`outFile` location. The current dev channel is closed before sideloading by default; pass `close: false` to skip.
```typescript
// Sideload a zip file
rokuDeploy.sideload({
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal',
    zip: './path/to/your/app.zip',
    //...other options if necessary
}).then(function(){
    //the app has been sideloaded
}, function(error) {
    //it failed
    console.error(error);
});

// Sideload from a source directory (will be zipped automatically)
rokuDeploy.sideload({
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal',
    dir: './path/to/your/project',
    //...other options if necessary
}).then(function(){
    //the app has been sideloaded
}, function(error) {
    //it failed
    console.error(error);
});
```

### Convert to SquashFS
```typescript
rokuDeploy.squash({
    host: '1.2.3.4',
    password: 'password',
    //...other options if necessary
})
```

### Create a signed package
```typescript
rokuDeploy.package({
    host: '1.2.3.4',
    password: 'password',
    signingPassword: 'signing password',
    //...other options if necessary
})
```

### Send text to device
```typescript
rokuDeploy.sendText({
    text: 'Hello World',
    host: 'ip-of-roku',
    //...other options if necessary
})
```

### Take a screenshot
```typescript
// Filename is used exactly as provided (default behavior)
rokuDeploy.screenshot({
    host: 'ip-of-roku',
    password: 'password',
    screenshotDir: './screenshots/',
    screenshotFile: 'screenshot.jpg',
    //...other options if necessary
})

// With autoExtension: true, the extension is automatically handled based on device response
rokuDeploy.screenshot({
    host: 'ip-of-roku',
    password: 'password',
    screenshotDir: './screenshots/',
    screenshotFile: 'screenshot',  // Extension will be appended based on device
    autoExtension: true
})
```

### Rekey a device
```typescript
rokuDeploy.rekey({
    host: 'ip-of-roku',
    password: 'password',
    pkg: './path/to/signed.pkg'
    //...other options if necessary
})
```

Can't find what you need? We offer a variety of functions available in the [RokuDeploy.ts file](https://github.com/rokucommunity/roku-deploy/blob/v4/src/RokuDeploy.ts). Here are all of the public functions:
- `stage()`
- `zip()`
- `sideload()`
- `resolveFilesArray()`
- `keyPress()`
- `keyUp()`
- `keyDown()`
- `sendText()`
- `closeChannel()`
- `rekey()`
- `package()`
- `deleteDevChannel()`
- `screenshot()`
- `squash()`
- `getDeviceInfo()`
- `getDevId()`
- `getOptions()`
- `checkRequiredOptions()`


### Running roku-deploy as an npm script
From an npm script in `package.json`. (Requires `rokudeploy.json` to exist at the root level where this is being run)

    {
        "scripts": {
            "deploy": "roku-deploy"
        }
    }

## Options Priority Order
RokuDeploy can be configured in various ways (cli args, `roku-deploy.json`, parameters, and defaults). Here's the order these options will be loaded:
**When run from the CLI:**
 - start with the default set of options from `rokuDeploy.getOptions()`
 - override with any values found in `roku-deploy.json` or specified config file
 - override with any values from CLI args

**When run from javascript:**
 - start with the default set of options from `rokuDeploy.getOptions()`
 - override with any values passed in as function arguments


## Files Array

The files array is how you specify what files are included in your project. Any strings found in the files array must be relative to `rootDir`, and are used as include _filters_, meaning that if a file matches the pattern, it is included.

For most standard projects, the default files array should work just fine:

```jsonc
{
    "files": [
        "source/**/*.*",
        "components/**/*.*",
        "images/**/*.*",
        "locale/**/*",
        "fonts/**/*",
        "manifest",
        "!node_modules",
        "!**/*.{md,DS_Store,db}"
    ]
}
```

This will copy all files from the standard roku folders directly into the package while maintaining each file's relative file path within `rootDir`.

If you want to include additonal files, you will need to provide the entire array. For example, if you have a folder with other assets, you could do the following:

```jsonc
{
    "files": [
        "source/**/*.*",
        "components/**/*.*",
        "images/**/*.*",
        "locale/**/*",
        "fonts/**/*",
        "manifest",
        "!node_modules",
        "!**/*.{md,DS_Store,db}",
        //your folder with other assets
        "assets/**/*"
    ]
}
```

### Excluding Files
You can also prefix your file patterns with "`!`" which will _exclude_ files from the output. This is useful in cases where you want everything in a folder EXCEPT certain files. The files array is processed top to bottom. Here's an example:

```jsonc
{
    "files": [
        "source/**/*",
        "!source/some/unwanted/file.brs"
    ]
}
```

#### Top-level String Rules
 - All patterns will be resolved relative to `rootDir`, with their relative positions within `rootDir` maintained.

 - No pattern may reference a file outside of `rootDir`. (You can use `{src;dest}` objects to accomplish) For example:
     ```jsonc
     {
         "rootDir": "C:/projects/CatVideoPlayer",
         "files": [
             "source/main.brs",

             //NOT allowed because it navigates outside the rootDir
             "../common/promise.brs"
         ]
     }
     ```

 - Any valid glob pattern is supported. See [glob on npm](https://www.npmjs.com/package/glob) for more information.

 - Empty folders are not copied

 - Paths to folders will be ignored. If you want to copy a folder and its contents, use the glob syntax (i.e. `some_folder/**/*`)

### Advanced Usage
For more advanced use cases, you may provide an object which contains the source pattern and output path. This allows you to get very specific about what files to copy, and where they are placed in the output folder. This option also supports copying files from outside the project.

The object structure is as follows:

```typescript
{
    /**
     * a glob pattern string or file path, or an array of glob pattern strings and/or file paths.
     * These can be relative paths or absolute paths.
     * All non-absolute paths are resolved relative to the rootDir
     */
    src: Array<string|string[]>;
    /**
     * The relative path to the location in the output folder where the files should be placed, relative to the root of the output folder
     */
    dest: string|undefined
}
```
#### { src; dest } Object Rules
- if `src` is a non-glob path to a single file, then `dest` should include the filename and extension. For example:
`{ src: "lib/Promise/promise.brs", dest: "source/promise.brs"}`

 - if `src` is a glob pattern, then `dest` should be a path to the folder in the output directory. For example:
 `{ src: "lib/*.brs", dest: "source/lib"}`

 - if `src` is a glob pattern that includes `**`, then all files found in `src` after the `**` will retain their relative paths in `src` when copied to `dest`. For example:
 `{ src: "lib/**.brs", dest: "source/lib"}`

 - if `src` is a path to a folder, it will be ignored. If you want to copy a folder and its contents, use the glob syntax. The following example will copy all files from the `lib/vendor` folder recursively:
`{ src: "lib/vendor/**/*", dest: "vendor" }`

 - if `dest` is not specified, the root of the output folder is assumed

 ### Collision Handling
`roku-deploy` processes file entries in order, so if you want to override a file, just make sure the one you want to keep is later in the files array

For example, if you have a base project, and then a child project that wants to override specific files, you could do the following:
```jsonc
{
    "files": [
        {
            //copy all files from the base project
            "src": "../BaseProject/**/*"
        },
        //override "../BaseProject/themes/theme.brs" with "${rootDir}/themes/theme.brs"
        "themes/theme.brs"
    ]
}
```



## Available roku-deploy Options
Here are the available options for customizing to your developer-specific workflows. The defaults are shown to the right of the option name, but all can be overridden:

- **host:** string (*required*)
    The IP address or hostname of the target Roku device. Example: `"192.168.1.21"`.

- **password:** string (*required*)
    The password for logging in to the developer portal on the target Roku device.

- **signingPassword:** string (*required for signing*)
    The password used for creating signed packages.

- **pkg:** string (*required for rekeying*)
    Path to a copy of the signed package you want to use for rekeying.

- **devId:** string
    Dev ID we are expecting the device to have. If supplied we check that the dev ID returned after keying matches what we expected.

- **outDir?:** string = `"./out"`
    A full path to the folder where the zip/pkg package should be placed.

- **outFile?:** string = `"roku-deploy"`
    The base filename the zip/pkg file should be given (excluding the extension).

- **rootDir?:** string = `'./'`
    The root path to the folder holding your project. The manifest file should be directly underneath this folder. Use this option when your roku project is in a subdirectory of where roku-deploy is installed.

- **files?:** ( string | { src: string; dest: string; } ) [] =
    ```
    [
        "source/**/*.*",
        "components/**/*.*",
        "images/**/*.*",
        "locale/**/*",
        "fonts/**/*",
        "manifest",
        "!node_modules",
        "!**/*.{md,DS_Store,db}"
    ]
    ```
    An array of file paths, globs, or `{ src: string; dest: string }` objects that will be copied into the deployment package. You may use either forward slashes ( `/` ) or backslashes ( `\` ) as path separators — roku-deploy normalizes both internally, so patterns built with Node's `path.join` on Windows work as-is. Forward slashes are still recommended for portability.

    Because a backslash is also the glob escape character, prefer the character-class form to match a literal glob metacharacter in a filename: use `[*]` / `[?]` rather than `\*` / `\?`.

    **Folders or files with square brackets in their name** (e.g. `[ios]`, `[v2]`) are a common gotcha: unescaped square brackets are a glob _character class_ (`[abc]` means "one of `a`, `b`, `c`"), so `[v2]/*` will _not_ match a folder literally named `[v2]` — and may match unintended folders named `v` or `2`. Escape the brackets to match them literally:
    ```jsonc
    {
        "files": [
            //matches the folder literally named "[v2]"
            "\\[v2\\]/**/*"
        ]
    }
    ```
    roku-deploy preserves these `\[` / `\]` escapes even on Windows (where the backslash would otherwise look like a path separator). There is no character-class alternative for literal brackets, so the escape is required. See [how fast-glob handles patterns on Windows](https://www.npmjs.com/package/fast-glob?activeTab=readme#how-to-write-patterns-on-windows) for background.

    Using the {src;dest} objects will allow you to move files into different destination paths in the
    deployment package. This would be useful for copying environment-specific configs into a common config location
    (i.e. copy from `"ProjectRoot\configs\dev.config.json"` to `"roku-deploy.zip\config.json"`). Here's a sample:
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


    You can also provide negated globs (thanks to [glob-all](https://www.npmjs.com/package/glob-all)). So something like this would include all component files EXCEPT for specs.
    ```
    files: [
        'components/**/*.*',
        '!components/**/*.spec.*'
    ]
    ```

    *NOTE:* If you override this "files" property, you need to provide **all** config values, as your array will completely overwrite the default.

- **convertToSquashfs?:** boolean = `false`
   If true we convert to squashfs before creating the pkg file.

- **username?:** string = `"rokudev"`
    The username for the roku box. This will always be 'rokudev', but allow to be passed in
    just in case roku adds support for custom usernames in the future.

- **packagePort?:** number = `80`
    The port used for package-related requests. This is mainly used when your roku is behind a firewall with a port-forward.

- **ecpPort?:** number = `8060`
    The port used for sending ECP/remote control commands (like key presses). This is mainly used when your roku is behind a firewall with a port-forward.

- **screenshotDir?:** string = `"./tmp/roku-deploy/screenshots/"`
    The directory where screenshots should be saved. Will use the OS temp directory by default.

- **autoExtension?:** boolean = `false`
    When false (default), the screenshot filename is used exactly as provided. When true, the file extension is automatically handled based on the device response: matching extensions are kept, mismatched image extensions (.jpg/.png) are swapped, and missing extensions are appended.

- **timeout?:** number = `150000`
    The number of milliseconds at which point this request should timeout and return a rejected promise.

- **remoteDebug?:** boolean = `false`
     When publishing a side loaded channel this flag can be used to enable the socket based BrightScript debug protocol. This should always be `false` unless you're creating a plugin for an editor such as VSCode, Atom, Sublime, etc.
     More information on the BrightScript debug protocol can be found here: https://developer.roku.com/en-ca/docs/developer-program/debugging/socket-based-debugger.md

- **cwd?:** string = `process.cwd()`
    The current working directory, which all other paths will be set relative to. If left to default, it will be set as the process.cwd() method, which returns the current working directory of the Node.js process.

- **deleteDevChannel?:** boolean = `true`
    If true the previously installed dev channel will be deleted before installing the new one.

- **packageUploadOverrides?:**
    Overrides for values used during the zip upload process. You probably don't need to change these...

Click [here](https://github.com/rokucommunity/roku-deploy/blob/v4/src/RokuDeployOptions.ts) to see the typescript interface for these options


## User-agent
roku-deploy includes a User-Agent header to help you filter out unwanted network traffic from your network monitoring software of choice. The User-Agent header will be the name of the tool (`roku-deploy`) followed by the full version of the tool. If you're using a prerelease or temporary testing version, that information will also be included. Here are some examples:
```
User-Agent: roku-deploy/3.12.6
User-Agent: roku-deploy/4.0.0-alpha.12
User-Agent: roku-deploy/3.12.7-some-branch-name-123.3958293294854

```

If for some strange reason we were unable to find the version number, then the `User-Agent` will be:
```
User-Agent: roku-deploy/unknown
```

## Troubleshooting
 - if you see a `ESOCKETTIMEDOUT` error during deployment, this can be caused by an antivirus blocking network traffic, so consider adding a special exclusion for your Roku device.

## Changelog
Click [here](CHANGELOG.md) to view the changelog
