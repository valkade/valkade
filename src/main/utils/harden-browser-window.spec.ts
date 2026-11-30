import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
}));

import { framelessWindowShapeOptions, secureWebPreferences } from './harden-browser-window';

describe('framelessWindowShapeOptions', () => {
  it('disables Win11 DWM rounding so frameless chrome stays square', () => {
    expect(framelessWindowShapeOptions('win32')).toEqual({ roundedCorners: false });
  });

  it('leaves other platforms unchanged', () => {
    expect(framelessWindowShapeOptions('darwin')).toEqual({});
    expect(framelessWindowShapeOptions('linux')).toEqual({});
  });
});

describe('secureWebPreferences', () => {
  it('enables renderer sandboxing and context isolation for bundled preloads', () => {
    expect(secureWebPreferences('/app/dist/preload/preload.bundle.js')).toEqual({
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      preload: '/app/dist/preload/preload.bundle.js',
    });
  });
});
