import { describe, expect, it, vi } from 'vitest';
import { fetchManifestNames, parseSiteMetaProbe, pickSiteName, readSiteName } from './site-name';

vi.mock('electron', () => ({}));

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { 'content-type': 'application/manifest+json', ...init.headers } });
}

describe('site short names', () => {
  it('picks the first usable candidate', () => {
    expect(pickSiteName(['', 'x'.repeat(41), 42, ' GitHub ', 'Other'])).toBe('GitHub');
    expect(pickSiteName([undefined, null])).toBe('');
  });

  it('parses only well-formed probe results', () => {
    expect(parseSiteMetaProbe(null)).toEqual({ manifest: '', names: [] });
    expect(parseSiteMetaProbe({ manifest: 5, names: 'x' })).toEqual({ manifest: '', names: [] });
    expect(parseSiteMetaProbe({ manifest: 'https://a.example/m.json', names: ['A', 'B', 'C', 'D'] })).toEqual({
      manifest: 'https://a.example/m.json',
      names: ['A', 'B', 'C'],
    });
  });

  it('refuses private-network manifests for agent-driven tabs before fetching', async () => {
    const fetch = vi.fn();
    expect(await fetchManifestNames({ fetch } as never, 'http://169.254.169.254/manifest.json', 'agent')).toEqual({ shortName: '', name: '' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads manifest names without credentials and ignores oversized or invalid bodies', async () => {
    const fetch = vi.fn(async () => jsonResponse({ short_name: 'Ex', name: 'Example Site' }));
    expect(await fetchManifestNames({ fetch } as never, 'http://127.0.0.1:9/manifest.json', 'user')).toEqual({ shortName: 'Ex', name: 'Example Site' });
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:9/manifest.json', expect.objectContaining({ credentials: 'omit' }));

    const big = vi.fn(async () => jsonResponse({}, { headers: { 'content-length': String(1024 * 1024) } }));
    expect(await fetchManifestNames({ fetch: big } as never, 'http://127.0.0.1:9/m.json', 'user')).toEqual({ shortName: '', name: '' });
    const bad = vi.fn(async () => new Response('not json'));
    expect(await fetchManifestNames({ fetch: bad } as never, 'http://127.0.0.1:9/m.json', 'user')).toEqual({ shortName: '', name: '' });
  });

  it('prefers manifest short_name, then page metadata, then the manifest name', async () => {
    const wc = (probe: unknown) => ({ executeJavaScriptInIsolatedWorld: vi.fn(async () => probe) }) as never;
    const ses = (body: unknown) => ({ fetch: vi.fn(async () => jsonResponse(body)) }) as never;
    const probe = { manifest: 'http://127.0.0.1:9/m.json', names: ['', 'Meta Name', 'OG Name'] };
    expect(await readSiteName(wc(probe), ses({ short_name: 'Short', name: 'Long Name' }), 'user')).toBe('Short');
    expect(await readSiteName(wc(probe), ses({ name: 'Long Name' }), 'user')).toBe('Meta Name');
    expect(await readSiteName(wc({ ...probe, names: [] }), ses({ name: 'Long Name' }), 'user')).toBe('Long Name');
    const failing = { executeJavaScriptInIsolatedWorld: vi.fn(async () => { throw new Error('gone'); }) } as never;
    expect(await readSiteName(failing, ses({}), 'user')).toBe('');
  });
});
