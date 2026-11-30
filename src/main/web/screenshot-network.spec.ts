import { describe, expect, it } from 'vitest';

import { captureUserAgent, isPublicCaptureAddress } from './screenshot-network';

describe('public network boundary', () => {
  it.each([
    '127.0.0.1', '0.0.0.0', '10.2.3.4', '100.100.100.200', '169.254.169.254',
    '172.20.0.1', '192.168.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1',
    '203.0.113.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1',
    'fc00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '2001:db8::1', '2002:7f00:1::',
    'not-an-ip',
  ])('blocks non-public or special-use address %s', (ip) => {
    expect(isPublicCaptureAddress(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111'])('accepts public IP %s', (ip) => {
    expect(isPublicCaptureAddress(ip)).toBe(true);
  });

  it.each(['bad\r\nX-Header: injected', 'Contact user@example.com', '', 'x'.repeat(513), 'UA/λ'])('rejects unsafe UA %s', (ua) => {
    expect(() => captureUserAgent(ua)).toThrow();
  });
});
