/**
 * Claude terminals in Electron main: the {@link ClaudeTtyManager} singleton with its real
 * dependencies, the helper's loopback broker, and the dock's IPC.
 */
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { ipcMain } from 'electron';
import type { ClaudeTtyStateEvent } from '../../shared';
import { assertTrustedMainRenderer } from '../ipc/assert-trusted-renderer';
import {
  attachExternalPtySession,
  killWorkspacePtySession,
  spawnPtyProcess,
} from '../ipc/handlers/workspace-pty';
import { mainState } from '../state';
import { getMainWindowPresence } from '../windows/main-window-presence';
import { createClaudeTtyBroker } from './broker';
import { ClaudeTtyManager, type ClaudeTtyTurnOptions } from './manager';
import { resolveShell } from './shell';

/** The compiled helper; unpacked from the asar in a packaged app (Electron in Node mode runs it). */
export function claudeTtyHelperPath(): string | null {
  const compiled = path.join(__dirname, 'helper', 'valkade-tty.js');
  const unpacked = compiled.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  if (existsSync(unpacked)) {
    return unpacked;
  }
  return existsSync(compiled) ? compiled : null;
}

function sendToMainRenderer(channel: string, payload: unknown): void {
  const win = mainState.mainWindow;
  if (!win || win.isDestroyed()) {
    return;
  }
  try {
    win.webContents.send(channel, payload);
  } catch {
    /* window tearing down */
  }
}

/** Windows already flashing with a pending `focus` listener. */
const flashingWindows = new WeakSet<object>();

/**
 * A command waits for the user: flash the taskbar / dock icon until the window is focused. With the
 * main window closed or hidden, the assistant window is where the user is told.
 */
function drawAttention(): void {
  const win = getMainWindowPresence() === 'open' ? mainState.mainWindow : mainState.assistantWindow;
  if (!win || win.isDestroyed() || win.isFocused()) {
    return;
  }
  try {
    win.flashFrame(true);
    // One listener per window however often commands ask while it stays in the background.
    if (flashingWindows.has(win)) {
      return;
    }
    flashingWindows.add(win);
    win.once('focus', () => {
      flashingWindows.delete(win);
      if (!win.isDestroyed()) {
        win.flashFrame(false);
      }
    });
  } catch {
    /* not supported on this platform */
  }
}

let manager: ClaudeTtyManager | null = null;

export function claudeTtyManager(): ClaudeTtyManager {
  if (!manager) {
    manager = new ClaudeTtyManager({
      spawn: spawnPtyProcess,
      attach: attachExternalPtySession,
      kill: killWorkspacePtySession,
      notify: (event: ClaudeTtyStateEvent) => sendToMainRenderer('claude-tty-state', event),
      attention: drawAttention,
      now: () => Date.now(),
      tmpDir: () => tmpdir(),
      execPath: () => process.execPath,
      helperPath: claudeTtyHelperPath,
      resolveShell: (kind) => resolveShell(kind),
      setInterval: (fn, ms) => {
        const handle = setInterval(fn, ms);
        handle.unref?.();
        return handle;
      },
      clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
      setTimeout: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      },
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    });
  }
  return manager;
}

const broker = createClaudeTtyBroker(claudeTtyManager);

/**
 * Route a Claude Code turn's approved commands to terminals. Returns the turn key and the environment
 * Claude Code needs (its shell passes it on to the helper), or `null` when terminals are unavailable.
 */
export async function beginClaudeTtyTurn(
  opts: ClaudeTtyTurnOptions,
): Promise<{ turnKey: string; env: Record<string, string> } | null> {
  if (!claudeTtyHelperPath()) {
    console.warn('[claude-tty] helper script missing; Claude Code runs commands itself');
    return null;
  }
  try {
    await broker.start();
  } catch (err) {
    console.warn('[claude-tty] could not start the terminal broker:', err);
    return null;
  }
  const turnKey = claudeTtyManager().beginTurn(opts);
  return { turnKey, env: { VALKADE_TTY_URL: broker.endpoint, VALKADE_TTY_TOKEN: broker.token } };
}

export function endClaudeTtyTurn(turnKey: string | null | undefined): void {
  if (turnKey) {
    manager?.endTurn(turnKey);
  }
}

export function shutdownClaudeTty(): void {
  manager?.shutdown();
}

function sessionIdArg(value: unknown): string {
  return typeof value === 'string' && /^cpty-[0-9a-f]+$/.test(value) ? value : '';
}

/** Dock IPC: list / replay live sessions, mark visible, forget, and kill. */
export function registerClaudeTtyIpc(): void {
  ipcMain.handle('claude-tty-list', (event) => {
    assertTrustedMainRenderer(event);
    return manager?.list() ?? [];
  });
  ipcMain.handle('claude-tty-replay', (event, sessionId: unknown) => {
    assertTrustedMainRenderer(event);
    const id = sessionIdArg(sessionId);
    return id ? (manager?.replay(id) ?? '') : '';
  });
  ipcMain.handle('claude-tty-mark-visible', (event, sessionId: unknown) => {
    assertTrustedMainRenderer(event);
    const id = sessionIdArg(sessionId);
    if (id) {
      manager?.markVisible(id);
    }
  });
  ipcMain.handle('claude-tty-forget', (event, sessionId: unknown) => {
    assertTrustedMainRenderer(event);
    const id = sessionIdArg(sessionId);
    if (id) {
      manager?.forget(id);
    }
  });
  ipcMain.handle('claude-tty-kill', (event, sessionId: unknown) => {
    assertTrustedMainRenderer(event);
    const id = sessionIdArg(sessionId);
    // The dock's Stop button: Claude is told the user stopped it.
    return id ? (manager?.kill(id, true) ?? false) : false;
  });
}
