import { afterEach, describe, expect, it } from 'vitest';
import {
  checkNavigation,
  checkNavigationSync,
  isAgentAllowedAddress,
  reserveLoopbackPort,
  resetNavigationPolicyForTests,
} from './navigation-policy';

afterEach(() => resetNavigationPolicyForTests());

const resolver = (answers: string[]) => async () => answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

describe('navigation policy: both actors', () => {
  it.each(['user', 'agent'] as const)('%s may open http(s) and about:blank', (actor) => {
    expect(checkNavigationSync('about:blank', actor)).toEqual({ allowed: true, url: 'about:blank' });
    expect(checkNavigationSync('https://8.8.8.8/', actor).allowed).toBe(true);
  });

  it.each([
    'file:///C:/secret.txt',
    'javascript:alert(1)',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com',
    'nemo-asset://workspace/?root=C:/x&path=a',
    'valkade-theme://x/y.png',
    'https://user:pw@example.com/',
  ])('nobody may open %s', (url) => {
    expect(checkNavigationSync(url, 'user').allowed).toBe(false);
    expect(checkNavigationSync(url, 'agent').allowed).toBe(false);
  });

  it('lets the user use data:/blob: only inside iframes', () => {
    expect(checkNavigationSync('data:text/html,hi', 'user', { subframe: true }).allowed).toBe(true);
    expect(checkNavigationSync('data:text/html,hi', 'user').allowed).toBe(false);
    expect(checkNavigationSync('data:text/html,hi', 'agent', { subframe: true }).allowed).toBe(false);
  });
});

describe('navigation policy: user', () => {
  it('may browse the LAN and localhost', () => {
    expect(checkNavigationSync('http://192.168.1.10/', 'user').allowed).toBe(true);
    expect(checkNavigationSync('http://printer/', 'user').allowed).toBe(true);
    reserveLoopbackPort(5123);
    expect(checkNavigationSync('http://127.0.0.1:5123/', 'user').allowed).toBe(true);
  });
});

describe('navigation policy: agent', () => {
  it.each([
    'http://localhost:3000/',
    'http://app.localhost/',
    'http://127.0.0.1:8080/',
    'http://[::1]:8080/',
  ])('may reach loopback dev servers: %s', (url) => {
    expect(checkNavigationSync(url, 'agent').allowed).toBe(true);
  });

  it.each([
    'http://10.0.0.1/',
    'http://172.16.4.2/',
    'http://192.168.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://printer/',
  ])('is kept off private networks: %s', (url) => {
    expect(checkNavigationSync(url, 'agent').allowed).toBe(false);
  });

  it('may not reach loopback ports the app owns', () => {
    reserveLoopbackPort(5123);
    expect(checkNavigationSync('http://127.0.0.1:5123/health', 'agent').allowed).toBe(false);
    expect(checkNavigationSync('http://localhost:5123/', 'agent').allowed).toBe(false);
    expect(checkNavigationSync('http://localhost:5124/', 'agent').allowed).toBe(true);
  });

  it('defers named hosts to DNS and checks every answer', async () => {
    expect(checkNavigationSync('https://example.com/', 'agent')).toMatchObject({ allowed: 'needs-dns', host: 'example.com', port: 443 });
    await expect(checkNavigation('https://example.com/', 'agent', { resolve: resolver(['93.184.215.14']) })).resolves.toMatchObject({ allowed: true });
    await expect(checkNavigation('https://evil.example/', 'agent', { resolve: resolver(['93.184.215.14', '10.0.0.5']) })).resolves.toMatchObject({ allowed: false });
    await expect(checkNavigation('https://rebind.example/', 'agent', { resolve: resolver(['127.0.0.1']) })).resolves.toMatchObject({ allowed: true });
    reserveLoopbackPort(443);
    await expect(checkNavigation('https://rebind.example/', 'agent', { resolve: resolver(['127.0.0.1']) })).resolves.toMatchObject({ allowed: false });
    await expect(checkNavigation('https://nx.example/', 'agent', { resolve: async () => { throw new Error('ENOTFOUND'); } })).resolves.toMatchObject({ allowed: false });
  });

  it('classifies addresses', () => {
    expect(isAgentAllowedAddress('127.0.0.5')).toBe(true);
    expect(isAgentAllowedAddress('::1')).toBe(true);
    expect(isAgentAllowedAddress('1.1.1.1')).toBe(true);
    expect(isAgentAllowedAddress('192.168.1.1')).toBe(false);
    expect(isAgentAllowedAddress('not-an-ip')).toBe(false);
  });
});
