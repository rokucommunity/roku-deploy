import type * as needle from 'needle';
import { HttpsProxyAgent } from 'https-proxy-agent';

/**
 * Route an `https:` request through the environment's proxy (if any) using a `CONNECT` tunnel.
 *
 * needle's own env-proxy support sends an https request to the proxy in absolute form
 * (`GET https://host/path HTTP/1.1`) over plain http, instead of opening a `CONNECT` tunnel. Proxies
 * that only accept tunnels (most corporate and sandboxed CI egress proxies) reject that, and the
 * request headers (bearer tokens included) would cross the hop to the proxy unencrypted. So for https
 * urls roku-deploy turns needle's env-proxy handling off and, when a proxy applies, supplies a
 * tunneling agent instead. Plain `http:` requests (LAN devices, ECP) are left to needle unchanged.
 *
 * @param url the full request url
 * @param needleOptions the request's needle options, modified in place
 * @param keepAlive whether the tunneling agent should keep its sockets open between requests
 * @param env the environment to read the proxy variables from
 */
export function applyHttpsProxy(url: string, needleOptions: needle.NeedleOptions, keepAlive = false, env: NodeJS.ProcessEnv = process.env): void {
    if (!/^https:/i.test(url)) {
        return;
    }
    // eslint-disable-next-line camelcase
    needleOptions.use_proxy_from_env_var = false;
    const proxyUrl = getHttpsProxyUrl(url, env);
    if (proxyUrl) {
        needleOptions.agent = new HttpsProxyAgent(proxyUrl, { keepAlive: keepAlive });
    }
}

/**
 * Get the proxy url an https request to `url` should tunnel through, or undefined to connect directly.
 * Reads `HTTPS_PROXY`, falling back to `HTTP_PROXY` (either case; needle used both for https), and
 * honors `NO_PROXY`. A proxy given without a scheme is treated as `http://`.
 */
export function getHttpsProxyUrl(url: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const proxy = readEnv(env, 'HTTPS_PROXY') ?? readEnv(env, 'HTTP_PROXY');
    if (!proxy || isNoProxyMatch(url, readEnv(env, 'NO_PROXY'))) {
        return undefined;
    }
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
    const value = (env[name] ?? env[name.toLowerCase()])?.trim();
    return value ? value : undefined;
}

/**
 * Whether `url` matches a `NO_PROXY` list: comma/space separated entries, each `*` (everything), a host
 * (matching that host and its subdomains), a `.host` or `*.host` suffix, optionally with a `:port`.
 */
function isNoProxyMatch(url: string, noProxy: string | undefined): boolean {
    if (!noProxy) {
        return false;
    }
    const target = new URL(url);
    const hostname = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const port = target.port || '443';
    return noProxy.split(/[\s,]+/).some((rawEntry) => {
        const entry = rawEntry.toLowerCase();
        if (!entry) {
            return false;
        }
        if (entry === '*') {
            return true;
        }
        let host = entry;
        let entryPort: string | undefined;
        const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
        if (bracketed) {
            host = bracketed[1];
            entryPort = bracketed[2];
        } else if (entry.split(':').length === 2) {
            //exactly one colon is host:port; more than one is a bare ipv6 address
            [host, entryPort] = entry.split(':');
        }
        if (entryPort && entryPort !== port) {
            return false;
        }
        host = host.replace(/^\*?\./, '');
        return hostname === host || hostname.endsWith(`.${host}`);
    });
}
