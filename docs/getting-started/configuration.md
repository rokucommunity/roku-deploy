# Configuration

roku-deploy reads its settings from a config file at the root of your project, so you don't have to pass the same options on every call.

## rokudeploy.json

Create a `rokudeploy.json` file at the root of your project with any options you want to override. roku-deploy auto-detects this file and uses it when possible. It's JSONC, so comments are allowed.

```jsonc
{
    "host": "192.168.1.101",
    "password": "securePassword"
}
```

See [roku-deploy Options](../reference/options.md) for every available setting, and the [Files Array](../guides/files-array.md) for controlling which files are included.

## bsconfig.json

Another common config file is [bsconfig.json](https://github.com/rokucommunity/brighterscript#bsconfigjson-options), used by the [BrighterScript](https://github.com/rokucommunity/brighterscript) project and the [BrightScript extension for VSCode](https://github.com/rokucommunity/vscode-brightscript-language). Since many of the config settings are shared between `rokudeploy.json` and `bsconfig.json`, roku-deploy supports reading from that file as well. Here is the loading order:

- if `rokudeploy.json` is found, those settings are used.
- if `rokudeploy.json` is not found, look for `bsconfig.json` and use those settings.

> [!NOTE]
> When roku-deploy is called from within a Node.js script, the options passed into the roku-deploy methods will override any options found in `rokudeploy.json` and `bsconfig.json`.
