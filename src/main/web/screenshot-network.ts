import { BlockList, isIP } from 'node:net';

const deniedV4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) deniedV4.addSubnet(network, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const deniedV6 = new BlockList();
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  deniedV6.addSubnet(network, prefix, 'ipv6');
}

export function isPublicCaptureAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !deniedV4.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !deniedV6.check(address, 'ipv6');
}

/** Check decoded text too: a model must not leak an email in a header. */
export function hasCaptureEmail(text: string): boolean {
  for (let i = 0; i < 16; i++) {
    if (/[^\s/@]+@[^\s/@]+\.[a-z]{2,}/i.test(text)) return true;
    try {
      const decoded = decodeURIComponent(text);
      if (decoded === text) return false;
      text = decoded;
    } catch { return false; }
  }
  // Fail closed on excessive nested encoding, rather than miss a concealed address.
  return true;
}

export function captureUserAgent(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512 ||
      /[^\x20-\x7e]/.test(raw) || hasCaptureEmail(raw)) {
    throw new Error('Screenshot User-Agent must be printable ASCII and contain no email addresses.');
  }
  return raw.trim();
}

export type CaptureResolver = (host: string) => Promise<{ address: string; family: number }[]>;
