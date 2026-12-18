# Installation

Install roku-deploy from npm:

```bash
npm install roku-deploy
```

## Requirements

1. Your project must be structured the way that Roku expects. The source files can be in a subdirectory (using the `rootDir` config option), but wherever your Roku files exist, they must align with the following folder structure:

    ```
    components/
    images/
    source/
    manifest
    ```

2. You should create a `rokudeploy.json` file at the root of your project that contains all of the overrides to the default options. roku-deploy will auto-detect this file and use it when possible. (**note**: `rokudeploy.json` is JSONC, which means it supports comments.) See [Configuration](configuration.md) for details.

    sample `rokudeploy.json`:

    ```jsonc
    {
        "host": "192.168.1.101",
        "password": "securePassword"
    }
    ```
