import { describe, expect, it } from 'vitest';
import type { LspDashboardStatus } from '@shared/index';
import { buildLspStatusBarVm, withRestartingServer } from './lsp-status-bar-vm';

function dashboard(partial: Partial<LspDashboardStatus['servers']> = {}): LspDashboardStatus {
  return {
    sessionId: 's1',
    servers: {
      python: { initialized: false, phase: 'idle' },
      typescript: { initialized: false, phase: 'idle' },
      gdscript: { initialized: false, phase: 'idle' },
      java: { initialized: false, phase: 'idle' },
      ...partial,
    },
  };
}

describe('buildLspStatusBarVm', () => {
  it('hides idle servers and shows LSP idle', () => {
    const vm = buildLspStatusBarVm(dashboard(), '', false);
    expect(vm.chips).toEqual([]);
    expect(vm.idleText).toBe('LSP idle');
    expect(vm.visible).toBe(true);
  });

  it('shows indexing and running chips only', () => {
    const vm = buildLspStatusBarVm(
      dashboard({
        python: { initialized: true, phase: 'running', scope: 'workspace' },
        java: { initialized: true, phase: 'indexing', languageStatus: 'Starting: Init' },
      }),
      '',
      false,
    );
    expect(vm.chips.map((chip) => chip.text)).toEqual(['Python · running', 'Java · indexing']);
    expect(vm.chips[0].tone).toBe('ok');
    expect(vm.chips[1].tone).toBe('pending');
    expect(vm.chips[1].title).toContain('Starting: Init');
  });

  it('shows shutting down with a pending tone', () => {
    const vm = buildLspStatusBarVm(
      dashboard({
        typescript: { initialized: false, phase: 'shuttingDown' },
      }),
      '',
      false,
    );
    expect(vm.chips).toHaveLength(1);
    expect(vm.chips[0].text).toBe('TS/JS · shutting down');
    expect(vm.chips[0].tone).toBe('pending');
  });

  it('shows crashed as an error chip', () => {
    const vm = buildLspStatusBarVm(
      dashboard({
        python: { initialized: false, phase: 'crashed' },
      }),
      '',
      false,
    );
    expect(vm.chips).toHaveLength(1);
    expect(vm.chips[0].text).toBe('Python · crashed');
    expect(vm.chips[0].tone).toBe('error');
  });

  it('surfaces fetch errors instead of idle', () => {
    const vm = buildLspStatusBarVm(null, 'backend down', false);
    expect(vm.chips).toHaveLength(1);
    expect(vm.chips[0].tone).toBe('error');
    expect(vm.chips[0].text).toContain('backend down');
    expect(vm.visible).toBe(true);
  });

  it('hides the indicator when the chat has no workspace', () => {
    const vm = buildLspStatusBarVm(null, '', false, null, false);
    expect(vm.visible).toBe(false);
    expect(vm.chips).toEqual([]);
  });

  it('hides instead of showing a no-workspace fetch error', () => {
    const vm = buildLspStatusBarVm(
      null,
      '{"detail":"This conversation does not have a workspace attached."}',
      false,
    );
    expect(vm.visible).toBe(false);
    expect(vm.chips).toEqual([]);
  });

  it('shows a starting chip while warming an idle server', () => {
    const vm = buildLspStatusBarVm(dashboard(), '', false, 'java');
    expect(vm.chips.map((chip) => chip.text)).toEqual(['Java · starting']);
    expect(vm.chips[0].tone).toBe('pending');
  });

  it('keeps dashboard initializing instead of overlaying starting', () => {
    const vm = buildLspStatusBarVm(
      dashboard({
        java: { initialized: false, phase: 'initializing' },
      }),
      '',
      false,
      'java',
    );
    expect(vm.chips.map((chip) => chip.text)).toEqual(['Java · initializing']);
  });

  it('puts initialize timeout text on a crashed chip title', () => {
    const vm = buildLspStatusBarVm(
      dashboard({
        java: {
          initialized: false,
          phase: 'crashed',
          lastError: "LSP request timed out for 'initialize' after 90.0s",
        },
      }),
      '',
      false,
    );
    expect(vm.chips[0].text).toBe('Java · crashed');
    expect(vm.chips[0].title).toContain('timed out');
  });

  it('says on the chip which setting stopped a server from starting', () => {
    const lastError =
      'Project JDK JavaSE-17 has no Java executable at C:\\jdk-17.0.2\\bin\\java.exe. Check Project JDKs in Settings → LSP → Java.';
    const vm = buildLspStatusBarVm(
      dashboard({ java: { initialized: false, phase: 'crashed', lastError, setupError: true } }),
      '',
      false,
    );
    expect(vm.chips[0].text).toBe('Java · Project JDK JavaSE-17 has no Java executable at C:\\jdk-17.0.2\\bin\\java.exe');
    expect(vm.chips[0].tone).toBe('error');
    expect(vm.chips[0].title).toContain('Check Project JDKs in Settings → LSP → Java.');
    // A restart would hit the same setting again.
    expect(vm.chips[0].restartable).toBeUndefined();
    expect(vm.chips[0].title).not.toContain('Click to restart.');
  });

  it('offers a restart on a crashed server', () => {
    const vm = buildLspStatusBarVm(
      dashboard({
        python: { initialized: false, phase: 'crashed', lastError: 'LSP client closed (exit_code=1)' },
        typescript: { initialized: true, phase: 'running' },
      }),
      '',
      false,
    );
    const python = vm.chips.find((chip) => chip.id === 'python');
    const typescript = vm.chips.find((chip) => chip.id === 'typescript');
    expect(python?.restartable).toBe(true);
    expect(python?.title).toContain('exit_code=1');
    expect(python?.title).toContain('Click to restart.');
    expect(typescript?.restartable).toBeUndefined();
  });
});

describe('withRestartingServer', () => {
  it('shows the restarting server as starting until the backend reports it starting', () => {
    const crashed = dashboard({
      python: { initialized: false, phase: 'crashed', lastError: 'LSP client closed (exit_code=1)' },
    });
    const python = buildLspStatusBarVm(withRestartingServer(crashed, 'python'), '', false).chips[0];
    expect(python.text).toBe('Python · starting');
    expect(python.tone).toBe('pending');
    expect(python.restartable).toBeUndefined();
    expect(python.title).not.toContain('exit_code=1');

    // Between shutdown and spawn the backend briefly reports ``idle``.
    expect(withRestartingServer(dashboard(), 'python')?.servers.python.phase).toBe('starting');
  });

  it('leaves later phases and other servers alone', () => {
    const running = dashboard({ python: { initialized: true, phase: 'running' } });
    expect(withRestartingServer(running, 'python')).toBe(running);
    expect(withRestartingServer(running, null)).toBe(running);
    expect(withRestartingServer(running, 'rust')).toBe(running);
    expect(withRestartingServer(null, 'python')).toBeNull();
  });
});
