/**
 * `valkade-tty`: runs inside Claude Code's own shell in place of an approved Bash / PowerShell command
 * (Electron in Node mode: `ELECTRON_RUN_AS_NODE=1 <ValkAde> valkade-tty.js <callKey> <metaPath>`).
 *
 * It asks ValkAde (`VALKADE_TTY_URL` / `VALKADE_TTY_TOKEN`) to run the prepared call in a terminal the
 * user can see, prints the terminal's output as plain text and exits with the command's exit code, so
 * Claude sees an ordinary command result. When ValkAde cannot take it, it runs the same command script
 * itself with plain pipes — a ValkAde problem must never break Claude's command.
 *
 * Node built-ins only: this file is run on its own, outside the app bundle.
 */
import { spawn } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import * as http from 'node:http';
import type { ClaudeTtyRunMessage } from '../../../shared/claude-tty-ipc';

interface CallMeta {
  file: string;
  args: string[];
  scriptPath?: string;
}

const [callKey = '', metaPath = ''] = process.argv.slice(2);
let settled = false;

function helperEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (typeof value !== 'string' || upper === 'ELECTRON_RUN_AS_NODE' || upper.startsWith('VALKADE_TTY_')) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function finish(code: number): void {
  settled = true;
  process.exitCode = code;
}

function removeQuietly(file: string | undefined): void {
  if (!file) {
    return;
  }
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/** Run the command script with plain pipes, as Claude Code would have without ValkAde. */
function runPlain(reason: string): void {
  if (settled) {
    return;
  }
  settled = true;
  let meta: CallMeta;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8')) as CallMeta;
  } catch {
    process.stderr.write(`[ValkAde] Could not run this command (${reason}; its script is gone).\n`);
    process.exitCode = 1;
    return;
  }
  const child = spawn(meta.file, meta.args, { stdio: 'inherit', env: helperEnv(), windowsHide: true });
  child.on('error', (err) => {
    process.stderr.write(`[ValkAde] Could not start ${meta.file}: ${err.message}\n`);
    removeQuietly(meta.scriptPath);
    removeQuietly(metaPath);
    process.exitCode = 127;
  });
  child.on('exit', (code, signal) => {
    removeQuietly(meta.scriptPath);
    removeQuietly(metaPath);
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

function main(): void {
  const url = process.env['VALKADE_TTY_URL']?.trim() ?? '';
  const token = process.env['VALKADE_TTY_TOKEN']?.trim() ?? '';
  if (!url || !token || !callKey) {
    runPlain('no ValkAde connection');
    return;
  }
  const body = JSON.stringify({ callKey, cwd: process.cwd(), env: helperEnv() });
  let responded = false;
  const request = http.request(`${url}/run`, {
    method: 'POST',
    agent: false,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
  });
  request.on('error', () => {
    if (!responded) {
      runPlain('ValkAde is not reachable');
    } else if (!settled) {
      process.stderr.write('\n[ValkAde] Lost the connection to the terminal running this command.\n');
      finish(1);
    }
  });
  request.on('response', (response) => {
    responded = true;
    if (response.statusCode !== 200) {
      response.resume();
      runPlain(`ValkAde answered ${response.statusCode ?? 'nothing'}`);
      return;
    }
    response.setEncoding('utf8');
    let buf = '';
    const handle = (line: string): void => {
      if (!line.trim() || settled) {
        return;
      }
      let message: ClaudeTtyRunMessage;
      try {
        message = JSON.parse(line) as ClaudeTtyRunMessage;
      } catch {
        return;
      }
      if (message.type === 'out') {
        process.stdout.write(message.text);
      } else if (message.type === 'result') {
        if (message.note) {
          process.stdout.write(`\n${message.note}\n`);
        }
        finish(message.exitCode);
      } else if (message.type === 'fallback') {
        runPlain(message.reason);
      }
    };
    response.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        handle(line);
      }
    });
    // A dropped connection (ValkAde quit or crashed) closes the response without `end` and without a
    // request error: without this the helper would exit 0 with half the output.
    const lost = (): void => {
      handle(buf);
      buf = '';
      if (!settled) {
        process.stderr.write('\n[ValkAde] The terminal stopped reporting before the command finished.\n');
        finish(1);
      }
    };
    response.on('end', lost);
    response.on('close', lost);
    response.on('error', lost);
  });
  request.end(body);
}

main();
