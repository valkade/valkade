import { TestBed } from '@angular/core/testing';
import type { ClaudeCliUpdateState } from '@shared/index';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeCliService } from './claude-cli.service';
import { ElectronService } from './electron.service';

const AVAILABLE: ClaudeCliUpdateState = {
  phase: 'idle',
  installKind: 'winget',
  currentVersion: '2.1.333',
  latestVersion: '2.1.354',
  updateAvailable: true,
  updateCommand: 'winget upgrade Anthropic.ClaudeCode',
  error: '',
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve));

function setup() {
  let push: (state: ClaudeCliUpdateState) => void = () => undefined;
  const electron = {
    claudeCliStatus: vi.fn(async () => ({ ok: true, status: { installed: true, loggedIn: true, models: [] } })),
    claudeCliCheckUpdate: vi.fn(async (): Promise<ClaudeCliUpdateState | null> => AVAILABLE),
    claudeCliRunUpdate: vi.fn(async () => AVAILABLE),
    onClaudeCliUpdateState: (cb: typeof push) => (push = cb),
  };
  TestBed.configureTestingModule({ providers: [{ provide: ElectronService, useValue: electron }] });
  return { service: TestBed.inject(ClaudeCliService), electron, push: (s: ClaudeCliUpdateState) => push(s) };
}

describe('ClaudeCliService updates', () => {
  it('checks for an update when the status loads, and forces it on Re-check', async () => {
    const { service, electron } = setup();
    await service.ensureLoaded();
    await settle();
    expect(electron.claudeCliCheckUpdate).toHaveBeenLastCalledWith({ refresh: false });
    expect(service.updateAvailable()).toBe(true);

    await service.refresh(true);
    expect(electron.claudeCliCheckUpdate).toHaveBeenLastCalledWith({ refresh: true });
  });

  it('re-reads the CLI status once an update finishes, but not when it fails', async () => {
    const { service, electron, push } = setup();
    await service.ensureLoaded();
    await settle();
    electron.claudeCliStatus.mockClear();

    push({ ...AVAILABLE, phase: 'updating' });
    expect(service.updating()).toBe(true);
    push({ ...AVAILABLE, error: 'locked' });
    expect(electron.claudeCliStatus).not.toHaveBeenCalled();

    electron.claudeCliCheckUpdate.mockResolvedValue({ ...AVAILABLE, currentVersion: '2.1.354', updateAvailable: false });
    push({ ...AVAILABLE, phase: 'updating' });
    push({ ...AVAILABLE, currentVersion: '2.1.354', updateAvailable: false });
    await settle();
    expect(electron.claudeCliStatus).toHaveBeenCalledTimes(1);
    expect(service.updateAvailable()).toBe(false);
  });
});
