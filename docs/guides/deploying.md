# Deploying

The main entry points package your project and deploy it to a Roku device in developer mode.

## Deploy a zip to a device

From a Node.js script:

```javascript
const rokuDeploy = require('roku-deploy');

//deploy a .zip package of your project to a roku device
rokuDeploy.deploy({
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal'
    //other options if necessary
}).then(function() {
    //it worked
}, function(error) {
    //it failed
    console.error(error);
});
```

## Deploy and sign a package

```javascript
//create a signed package of your project
rokuDeploy.deployAndSignPackage({
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal',
    signingPassword: 'signing password'
    //other options if necessary
}).then(function(pathToSignedPackage) {
    console.log('Signed package created at ', pathToSignedPackage);
}, function(error) {
    //it failed
    console.error(error);
});
```

## Deploying an existing zip

If you've already created a zip using some other tool, you can use roku-deploy to sideload the zip.

```typescript
//sideload an existing zip to the device
rokuDeploy.publish({
    host: 'ip-of-roku',
    password: 'password for roku dev admin portal',
    outDir: 'folder/where/your/zip/resides/',
    outFile: 'filename-of-your-app.zip'
    //...other options if necessary
}).then(function() {
    //the app has been sideloaded
}, function(error) {
    //it failed
    console.error(error);
});
```
