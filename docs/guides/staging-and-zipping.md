# Staging and zipping

roku-deploy builds a package in two steps you can also run individually: copy the files you want into a staging folder, then zip that folder.

## Copying the files to staging

If you'd like to use roku-deploy to copy files to a staging folder, you can do the following:

```typescript
rokuDeploy.prepublishToStaging({
    rootDir: "folder/with/your/source/code",
    stagingDir: 'path/to/staging/folder',
    files: [
        "source/**/*",
        "components/**/*",
        "images/**/*",
        "locale/**/*",
        "manifest"
    ],
    //...other options if necessary
}).then(function() {
    //the files have been copied to staging
}, function(error) {
    //it failed
    console.error(error);
});
```

See the [Files Array](files-array.md) for everything the `files` option can do.

## Creating a zip from an already-populated staging folder

Use this logic if you'd like to create a zip from your application folder.

```typescript
//create a zip from your staging folder
rokuDeploy.zipPackage({
    outDir: 'folder/to/put/zip',
    stagingDir: 'path/to/files/to/zip',
    outFile: 'filename-of-your-app.zip'
    //...other options if necessary
}).then(function() {
    //the zip has been created
}, function(error) {
    //it failed
    console.error(error);
});
```
