# roku-deploy

roku-deploy packages and publishes Roku projects to a Roku device from Node.js. It can zip your project (optionally staging a filtered copy of your files first), sideload it to a device, convert it to squashfs, and create signed packages, the same things you'd otherwise do by hand in the Roku development dashboard.

It's used as a library (from a build script or another tool) and on the command line, and it powers the publish step for other RokuCommunity tooling.

## What it does

- **Stage** — copy just the files your app needs (driven by a glob-based `files` array) into a clean staging folder.
- **Zip** — produce a Roku-ready `.zip` from the staged files.
- **Sideload** — upload that zip to a Roku device in developer mode.
- **Package & sign** — convert a sideloaded app into a signed `.pkg` for distribution.
- **Configure once** — keep your host, password and file list in a `rokudeploy.json` file that roku-deploy auto-detects.

## Installation

```bash
npm install roku-deploy
```

## A quick look

Deploy a zip of your project to a device:

```javascript
const rokuDeploy = require('roku-deploy');

rokuDeploy.deploy({
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal'
    //other options if necessary
}).then(() => {
    //it worked
}, (error) => {
    //it failed
    console.error(error);
});
```

Or build a signed package:

```javascript
rokuDeploy.deployAndSignPackage({
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal',
    signingPassword: 'signing password'
    //other options if necessary
}).then((pathToSignedPackage) => {
    console.log('Signed package created at ', pathToSignedPackage);
});
```

## Configure with rokudeploy.json

Put a `rokudeploy.json` file at the root of your project and roku-deploy picks it up automatically. It's JSONC, so comments are allowed:

```jsonc
{
    "host": "192.168.1.101",
    "password": "securePassword"
}
```

## Learn more

- [Installation](getting-started/installation.md) and [Configuration](getting-started/configuration.md)
- [Deploying](guides/deploying.md) to a device, and [staging and zipping](guides/staging-and-zipping.md) a package
- The [Files Array](guides/files-array.md) for controlling what gets packaged
- The full list of [roku-deploy Options](reference/options.md)
- [Changelog](https://github.com/rokucommunity/roku-deploy/blob/master/CHANGELOG.md)

## Get help

- Ask questions in the [Roku Developers Slack](https://join.slack.com/t/rokudevelopers/shared_invite/zt-4vw7rg6v-NH46oY7hTktpRIBM_zGvwA).
- Report bugs and request features in [GitHub issues](https://github.com/rokucommunity/roku-deploy/issues).
