# User-agent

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
