# Running as an npm script

You can run roku-deploy from an npm script in `package.json`. (Requires `rokudeploy.json` to exist at the root level where this is being run.)

```jsonc
{
    "scripts": {
        "deploy": "roku-deploy"
    }
}
```

## Modifying staged files before zipping

You can provide a callback in any of the higher-level methods, which allows you to modify the copied contents before the package is zipped. An info object is passed in with the following attributes:

- **manifestData:** `{ [key: string]: string }` — contains all the parsed values from the manifest file
- **stagingDir:** `string` — path to the staging folder, so you only need to know the relative path to what you're trying to modify

```javascript
let options = {
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal'
    //other options if necessary
};

rokuDeploy.deploy(options, (info) => {
    //modify staging dir before it's zipped.
    //At this point, all files have been copied to the staging directory.
    manipulateFilesInStagingFolder(info.stagingDir)
    //this function can also return a promise,
    //which will be awaited before roku-deploy starts deploying.
}).then(function() {
    //it worked
}, function() {
    //it failed
});
```
