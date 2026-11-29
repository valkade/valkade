import { promises as fs } from 'fs';
import { homedir, tmpdir } from 'os';
import path = require('path');
import { afterEach, describe, expect, it } from 'vitest';
import {
  isClaudeCliPlanFile,
  rememberClaudeCliPlanFile,
  resetClaudeCliPlanFilesForTests,
  resolveClaudeCliPlanFile,
} from './claude-cli-plan-files';

describe('claude-cli-plan-files', () => {
  afterEach(() => {
    resetClaudeCliPlanFilesForTests();
  });

  it('accepts markdown files directly inside the default plans folder only', () => {
    const plans = path.join(homedir(), '.claude', 'plans');
    expect(isClaudeCliPlanFile(path.join(plans, 'my-plan.md'))).toBe(true);
    expect(isClaudeCliPlanFile(path.join(plans, 'nested', 'my-plan.md'))).toBe(false);
    expect(isClaudeCliPlanFile(path.join(plans, 'my-plan.txt'))).toBe(false);
    expect(isClaudeCliPlanFile(path.join(plans, '..', 'settings.md'))).toBe(false);
    expect(isClaudeCliPlanFile(path.join(homedir(), '.claude', 'CLAUDE.md'))).toBe(false);
    expect(isClaudeCliPlanFile('relative/plan.md')).toBe(false);
  });

  it('trusts the folder of a plan a Claude Code turn reported', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'valkade-plans-'));
    const plan = path.join(dir, 'custom.md');
    await fs.writeFile(plan, '# Plan\n', 'utf-8');
    expect(isClaudeCliPlanFile(plan)).toBe(false);
    expect(await resolveClaudeCliPlanFile(plan)).toBeNull();

    rememberClaudeCliPlanFile(plan);
    expect(isClaudeCliPlanFile(path.join(dir, 'other.md'))).toBe(true);
    expect(await resolveClaudeCliPlanFile(plan)).toBe(await fs.realpath(plan));
    expect(await resolveClaudeCliPlanFile(path.join(dir, 'missing.md'))).toBeNull();
  });

  it('accepts a plan reported through an aliased folder (junction, symlink, or Windows short name)', async () => {
    const real = await fs.mkdtemp(path.join(tmpdir(), 'valkade-plans-real-'));
    const alias = `${real}-alias`;
    await fs.symlink(real, alias, 'junction');
    try {
      const plan = path.join(alias, 'aliased.md');
      await fs.writeFile(plan, '# Plan\n', 'utf-8');
      rememberClaudeCliPlanFile(plan);
      expect(await resolveClaudeCliPlanFile(plan)).toBe(await fs.realpath(plan));

      // Another folder's file is still refused, even next to the alias.
      const outside = path.join(path.dirname(real), 'outside.md');
      await fs.writeFile(outside, 'secret', 'utf-8');
      expect(await resolveClaudeCliPlanFile(outside)).toBeNull();
      await fs.rm(outside, { force: true });
    } finally {
      await fs.rm(alias, { recursive: true, force: true });
      await fs.rm(real, { recursive: true, force: true });
    }
  });
});
