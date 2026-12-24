import { spawn } from 'child_process';
import { homedir } from 'os';
import { DEFAULT_CLAUDE_CLI_MODEL_ID, normalizeClaudeCliSettings, type LlmProviderConfig } from '../../shared';
import { buildClaudeCliEnv, getCachedClaudeCliModels, resolveClaudeCliExecutable } from '../claude-cli-status';
import { killProcessTree } from '../utils/kill-process-tree';

const TIMEOUT_MS = 120_000;
const MAX_ANSWER_CHARS = 200_000;

export interface ClaudeQuestion {
  system: string;
  user: string;
}

/**
 * One question to Claude Code outside any conversation: no session, no tools, no MCP servers. The same way
 * the main window's titles are made (`suggestClaudeCliConversationTitle`), with a small model when there
 * is one. Rejects when there is no answer.
 */
export async function askClaudeOnce(
  question: ClaudeQuestion,
  provider: LlmProviderConfig,
  signal: AbortSignal,
): Promise<string> {
  const cliPath = await resolveClaudeCliExecutable();
  if (!cliPath) {
    throw new Error('Claude Code is not installed.');
  }
  signal.throwIfAborted();
  const model =
    getCachedClaudeCliModels().find((m) => /haiku/i.test(m.id))?.id ??
    provider.models[0]?.model ??
    DEFAULT_CLAUDE_CLI_MODEL_ID;
  const args = ['-p', '--output-format', 'text', '--no-session-persistence', '--strict-mcp-config'];
  args.push('--tools', '', '--model', model, '--system-prompt', question.system);

  return new Promise<string>((resolve, reject) => {
    const child = spawn(cliPath, args, {
      cwd: homedir(),
      env: buildClaudeCliEnv(normalizeClaudeCliSettings(provider.claudeCli).configDir),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let answer = '';
    const giveUp = (reason: string): void => {
      killProcessTree(child);
      finish(() => reject(new Error(reason)));
    };
    const onAbort = (): void => giveUp('Cancelled.');
    const timer = setTimeout(() => giveUp('Claude Code took too long.'), TIMEOUT_MS);
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => finish(() => reject(err)));
    child.once('close', (code) =>
      finish(() => (code === 0 ? resolve(answer) : reject(new Error(`Claude Code exited with code ${code}.`)))),
    );
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      if (answer.length < MAX_ANSWER_CHARS) {
        answer += chunk;
      }
    });
    // It may exit before it has read everything; `close` then says why.
    child.stdin.on('error', () => undefined);
    child.stdin.end(question.user);
  });
}
