import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import type * as needle from 'needle';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { applyHttpsProxy, getHttpsProxyUrl } from './proxy';
import { request } from './request';
import { RceManagementClient } from './RceManagementClient';

const proxyEnvVars = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'];

describe('proxy', () => {
    let savedEnv: Record<string, string | undefined>;

    beforeEach(() => {
        savedEnv = {};
        for (const name of proxyEnvVars) {
            savedEnv[name] = process.env[name];
            delete process.env[name];
        }
    });

    afterEach(() => {
        for (const name of proxyEnvVars) {
            if (savedEnv[name] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = savedEnv[name];
            }
        }
    });

    describe('getHttpsProxyUrl', () => {
        const url = 'https://api.rce.roku.com/api/v1/devices/82';

        it('returns undefined when no proxy is configured', () => {
            expect(getHttpsProxyUrl(url, {})).to.be.undefined;
            expect(getHttpsProxyUrl(url, { HTTPS_PROXY: '  ' })).to.be.undefined;
        });

        it('reads HTTPS_PROXY in either case', () => {
            expect(getHttpsProxyUrl(url, { HTTPS_PROXY: 'http://proxy:3128' })).to.equal('http://proxy:3128');
            expect(getHttpsProxyUrl(url, { 'https_proxy': 'http://lower:3128' })).to.equal('http://lower:3128');
        });

        it('falls back to HTTP_PROXY', () => {
            expect(getHttpsProxyUrl(url, { 'http_proxy': 'http://proxy:8080' })).to.equal('http://proxy:8080');
        });

        it('prefers HTTPS_PROXY over HTTP_PROXY', () => {
            expect(getHttpsProxyUrl(url, { HTTPS_PROXY: 'http://secure:1', HTTP_PROXY: 'http://plain:2' })).to.equal('http://secure:1');
        });

        it('adds http:// to a proxy given without a scheme', () => {
            expect(getHttpsProxyUrl(url, { HTTPS_PROXY: 'proxy:3128' })).to.equal('http://proxy:3128');
            expect(getHttpsProxyUrl(url, { HTTPS_PROXY: 'https://proxy:3128' })).to.equal('https://proxy:3128');
        });

        it('defaults the default env to process.env', () => {
            process.env.HTTPS_PROXY = 'http://from-process:1';
            expect(getHttpsProxyUrl(url)).to.equal('http://from-process:1');
        });

        describe('NO_PROXY', () => {
            function isBypassed(target: string, noProxy: string) {
                return getHttpsProxyUrl(target, { HTTPS_PROXY: 'http://proxy:3128', NO_PROXY: noProxy }) === undefined;
            }

            it('bypasses everything for *', () => {
                expect(isBypassed(url, '*')).to.be.true;
            });

            it('matches a host and its subdomains', () => {
                expect(isBypassed(url, 'api.rce.roku.com')).to.be.true;
                expect(isBypassed(url, 'roku.com')).to.be.true;
                expect(isBypassed(url, 'ROKU.COM')).to.be.true;
                expect(isBypassed(url, 'oku.com')).to.be.false;
                expect(isBypassed(url, 'example.com')).to.be.false;
            });

            it('matches .suffix and *.suffix entries', () => {
                expect(isBypassed(url, '.roku.com')).to.be.true;
                expect(isBypassed(url, '*.roku.com')).to.be.true;
            });

            it('honors a port on an entry, defaulting the target to 443', () => {
                expect(isBypassed(url, 'roku.com:443')).to.be.true;
                expect(isBypassed(url, 'roku.com:8443')).to.be.false;
                expect(isBypassed('https://host.test:8443/x', 'host.test:8443')).to.be.true;
            });

            it('handles ipv6 entries with and without brackets', () => {
                expect(isBypassed('https://[::1]/x', '::1')).to.be.true;
                expect(isBypassed('https://[::1]/x', '[::1]')).to.be.true;
                expect(isBypassed('https://[::1]:8443/x', '[::1]:8443')).to.be.true;
                expect(isBypassed('https://[::1]/x', '[::1]:8443')).to.be.false;
            });

            it('reads a list with empty entries and either separator', () => {
                expect(isBypassed(url, ',localhost, example.com roku.com')).to.be.true;
                expect(isBypassed(url, 'localhost,,example.com')).to.be.false;
            });

            it('reads the lowercase variable', () => {
                expect(getHttpsProxyUrl(url, { HTTPS_PROXY: 'http://proxy:3128', 'no_proxy': 'roku.com' })).to.be.undefined;
            });
        });
    });

    describe('applyHttpsProxy', () => {
        it('leaves plain http requests to needle', () => {
            const options: needle.NeedleOptions = { agent: false };
            applyHttpsProxy('http://192.168.1.2:8060/query/device-info', options, false, { HTTP_PROXY: 'http://proxy:3128' });
            expect(options).to.eql({ agent: false });
        });

        it('turns off needle env proxying for https and connects directly when no proxy applies', () => {
            const options: needle.NeedleOptions = { agent: false };
            applyHttpsProxy('https://api.rce.roku.com/x', options, false, {});
            expect(options).to.eql({ agent: false, 'use_proxy_from_env_var': false });
        });

        it('installs a CONNECT tunneling agent for https when a proxy applies', () => {
            const options: needle.NeedleOptions = { agent: false };
            applyHttpsProxy('https://api.rce.roku.com/x', options, false, { HTTPS_PROXY: 'http://proxy:3128' });
            expect(options.use_proxy_from_env_var).to.equal(false);
            expect(options.agent).to.be.instanceOf(HttpsProxyAgent);
            const agent = options.agent as HttpsProxyAgent<string>;
            expect(agent.proxy.href).to.equal('http://proxy:3128/');
            expect(agent.keepAlive).to.equal(false);
        });

        it('passes keepAlive through to the agent and reads process.env by default', () => {
            process.env.HTTPS_PROXY = 'http://proxy:3128';
            const options: needle.NeedleOptions = {};
            applyHttpsProxy('https://api.rce.roku.com/x', options, true);
            expect((options.agent as HttpsProxyAgent<string>).keepAlive).to.equal(true);
        });

        it('defaults keepAlive to false', () => {
            process.env.HTTPS_PROXY = 'http://proxy:3128';
            const options: needle.NeedleOptions = {};
            applyHttpsProxy('https://api.rce.roku.com/x', options);
            expect((options.agent as HttpsProxyAgent<string>).keepAlive).to.equal(false);
        });
    });

    /**
     * End to end against a local proxy that, like most sandbox/corporate egress proxies, only accepts
     * CONNECT tunnels and rejects absolute-form requests.
     */
    describe('through a CONNECT-only proxy', () => {
        let proxy: http.Server;
        let connectTargets: string[];
        let absoluteFormRequests: string[];

        beforeEach(async () => {
            connectTargets = [];
            absoluteFormRequests = [];
            proxy = http.createServer((req, res) => {
                absoluteFormRequests.push(`${req.method} ${req.url}`);
                res.writeHead(405).end('this proxy only accepts HTTPS CONNECT tunnels');
            });
            //record the tunnel request, then refuse it so the client fails fast without real TLS
            proxy.on('connect', (req: http.IncomingMessage, socket) => {
                connectTargets.push(req.url);
                socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            });
            await new Promise<void>((resolve) => {
                proxy.listen(0, '127.0.0.1', resolve);
            });
            process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
        });

        afterEach(async () => {
            await new Promise<void>((resolve) => {
                proxy.close(() => resolve());
            });
        });

        async function expectRejection(promise: Promise<unknown>) {
            let error: unknown;
            try {
                await promise;
            } catch (e) {
                error = e;
            }
            expect(error).to.exist;
        }

        it('tunnels RCE management api requests', async () => {
            const client = new RceManagementClient({ token: 'secret', baseUrl: 'https://rce.example.test/api/v1', timeout: 5000 });
            await expectRejection(client.getDevice({ deviceId: 82 }));
            expect(connectTargets).to.eql(['rce.example.test:443']);
            expect(absoluteFormRequests).to.eql([]);
        });

        it('tunnels the developer settings combo request', async () => {
            const client = new RceManagementClient({ token: 'secret', timeout: 5000 });
            await expectRejection(client.sendDeveloperSettingsCombo({ instanceUrl: 'https://instance.example.test:8443' }));
            expect(connectTargets).to.eql(['instance.example.test:8443']);
            expect(absoluteFormRequests).to.eql([]);
        });

        it('tunnels https requests sent through the http transport', async () => {
            //the transport resolves on any status; the agent surfaces the proxy's refusal as the response
            const response = await request.get({ url: 'https://instance.example.test/api/v0/ports/8060/http/query/device-info', timeout: 5000 });
            expect(response.statusCode).to.equal(403);
            expect(connectTargets).to.eql(['instance.example.test:443']);
            expect(absoluteFormRequests).to.eql([]);
        });
    });
});
