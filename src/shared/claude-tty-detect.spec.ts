import { describe, expect, it } from 'vitest';
import {
  FULLSCREEN_QUIET_MS,
  PROMPT_QUIET_MS,
  createInputWaitDetector,
  isPromptLine,
  isTerminalAutoReply,
  predictInteractiveCommand,
} from './claude-tty-detect';

describe('predictInteractiveCommand', () => {
  it.each([
    'npm init',
    'pnpm create vite',
    'npx create-next-app@latest',
    'npm create vite@latest my-app',
    'gh auth login',
    'docker login ghcr.io',
    'ssh deploy@example.com',
    'sudo apt install jq',
    'git commit',
    'git rebase -i HEAD~3',
    'git add -p',
    'python',
    'python3 -i script.py',
    'node',
    'psql mydb',
    'cd app && npm init',
    'FOO=1 npm init',
    '$name = Read-Host "Name"',
    'read -p "Continue? " ok',
    'vercel login',
    'wrangler login',
    'aws sso login --profile dev',
    'aws configure',
    'aws configure --profile dev',
  ])('%s → interactive', (command) => {
    expect(predictInteractiveCommand(command)).toBe(true);
  });

  it.each([
    '',
    'ls -la',
    'npm test',
    'npm init -y',
    'npx create-next-app@latest --yes',
    'npm install',
    'git commit -m "fix"',
    'git commit -am "fix"',
    'git commit --no-edit',
    'git status',
    'python script.py',
    'python -c "print(1)"',
    'node build.js',
    'psql -c "select 1" mydb',
    'ssh -o BatchMode=yes host uptime',
    'sudo -n true',
    'Get-ChildItem',
    'echo "please read the docs"',
    'vercel deploy --prod',
    'wrangler deploy',
    'supabase db push',
    'fly status',
    'firebase deploy --only hosting',
    'heroku logs --tail',
    'aws configure get region',
    'aws configure list',
  ])('%s → not interactive', (command) => {
    expect(predictInteractiveCommand(command)).toBe(false);
  });
});

describe('isPromptLine', () => {
  it.each([
    'Package name: ',
    'Continue? ',
    'Overwrite existing file? [y/N] ',
    'Are you sure (yes/no)?',
    'Password:',
    "Enter passphrase for key '/home/me/.ssh/id_ed25519': ",
    '>>> ',
    '... ',
    'mysql>',
    'irb(main):001:0>',
    'postgres=# ',
    'PS C:\\work>',
    '$ ',
    '? Select a framework › ',
    'Press any key to continue',
  ])('%j is a prompt', (line) => {
    expect(isPromptLine(line)).toBe(true);
  });

  it.each([
    '',
    'Compiling (3/9)',
    'Fetching <pkg>',
    'Downloading 45%',
    'Loading...',
    'Building project',
    'Done in 2.3s',
  ])('%j is not a prompt', (line) => {
    expect(isPromptLine(line)).toBe(false);
  });
});

describe('createInputWaitDetector', () => {
  it('reports a prompt-shaped unfinished line once output has been quiet', () => {
    const d = createInputWaitDetector();
    d.output('Installing…\r\n', 1_000);
    d.output('package name: (demo) ', 1_100);
    expect(d.poll(1_100 + PROMPT_QUIET_MS - 1)).toBeNull();
    expect(d.poll(1_100 + PROMPT_QUIET_MS)).toBe('prompt');
  });

  it('does not report a finished line, even one ending with a colon', () => {
    const d = createInputWaitDetector();
    d.output('Running tests:\r\n', 1_000);
    expect(d.poll(10_000)).toBeNull();
  });

  it('stops reporting once the user answers, until a new prompt appears', () => {
    const d = createInputWaitDetector();
    d.output('Name: ', 1_000);
    expect(d.poll(2_000)).toBe('prompt');
    d.input(2_100);
    expect(d.poll(5_000)).toBeNull();
    d.output('demo\r\nVersion: ', 5_100);
    expect(d.poll(5_100 + PROMPT_QUIET_MS)).toBe('prompt');
  });

  it('reports full-screen programs (alternate screen) and lets go when they leave it', () => {
    const d = createInputWaitDetector();
    d.output('\x1b[?1049h\x1b[Hmenu', 1_000);
    expect(d.poll(1_000 + FULLSCREEN_QUIET_MS)).toBe('fullscreen');
    d.output('\x1b[?1049lbye\r\n', 2_000);
    expect(d.poll(9_000)).toBeNull();
  });

  it('sees a mode switch split across chunks', () => {
    const d = createInputWaitDetector();
    d.output('\x1b[?20', 1_000);
    d.output('04h> ', 1_001);
    expect(d.poll(1_001 + FULLSCREEN_QUIET_MS)).toBe('fullscreen');
  });

  it('stays quiet before any output', () => {
    expect(createInputWaitDetector().poll(50_000)).toBeNull();
  });
});

describe('isTerminalAutoReply', () => {
  it.each([
    ['cursor position report', '\x1b[12;40R'],
    ['device attributes', '\x1b[?1;2c'],
    ['secondary device attributes', '\x1b[>0;276;0c'],
    ['mode report', '\x1b[?2004;1$y'],
    ['status report', '\x1b[0n'],
    ['focus in and out', '\x1b[I\x1b[O'],
    ['colour report', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\'],
    ['several replies at once', '\x1b[?1;2c\x1b[1;1R'],
  ])('%s → automatic', (_name, data) => {
    expect(isTerminalAutoReply(data)).toBe(true);
  });

  it.each([
    ['text', 'y\r'],
    ['enter', '\r'],
    ['an arrow key', '\x1b[A'],
    ['ctrl+c', '\x03'],
    ['a paste', '\x1b[200~hello\x1b[201~'],
    ['a reply followed by typing', '\x1b[1;1Ry'],
    ['nothing', ''],
  ])('%s → the user', (_name, data) => {
    expect(isTerminalAutoReply(data)).toBe(false);
  });
});
