import { describe, expect, it } from 'vitest';
import { claudePlanSteps, planTitleWithoutPrefix } from './claude-plan-steps';

describe('claudePlanSteps', () => {
  it('takes the numbered list under a steps-like heading and skips context and verification lists', () => {
    const plan = [
      '# Add retries',
      '',
      '## Context',
      '1. Fetch fails on flaky networks',
      '2. Users lose their work',
      '',
      '## Implementation steps',
      '1. **Wrap `fetch`** in `src/api.ts` with a retry helper',
      '   - nested detail that is not a step',
      '2. Add tests in [api.spec.ts](src/api.spec.ts)',
      '3. Update the docs',
      '',
      '## Verification',
      '1. Run `npm test`',
    ].join('\n');
    expect(claudePlanSteps(plan)).toEqual([
      'Wrap fetch in src/api.ts with a retry helper',
      'Add tests in api.spec.ts',
      'Update the docs',
    ]);
  });

  it('uses sub-headings of a steps section when it has no list', () => {
    const plan = '# Plan\n\n## Approach\n\n### 1. Data model\nText\n\n### 2. Storage\nText\n\n### 3. UI\nText';
    expect(claudePlanSteps(plan)).toEqual(['Data model', 'Storage', 'UI']);
  });

  it('falls back to Step N headings anywhere, then the first numbered list outside skipped sections', () => {
    expect(claudePlanSteps('# T\n\n## Step 1: Split main.rs\n\n## Step 2 — Add serde\n')).toEqual([
      'Split main.rs',
      'Add serde',
    ]);
    expect(claudePlanSteps('# T\n\n## Context\n1. a\n2. b\n\n## Details\n1. First thing\n2. Second thing')).toEqual([
      'First thing',
      'Second thing',
    ]);
  });

  it('reads real Claude Code layouts: numbered work headings under Approach, or one section per area', () => {
    const numbered = [
      '# Plan: A more robust Todo app',
      '## Context',
      'Why.',
      '## Approach',
      '### 1. Split into modules (no behaviour change first)',
      '### 2. Data model (`model.rs`)',
      '### 3. Docs',
      '## Files',
      '## Verification',
      '1. `cargo build` is clean',
      '2. `cargo test` passes',
    ].join('\n');
    expect(claudePlanSteps(numbered)).toEqual([
      'Split into modules (no behaviour change first)',
      'Data model (model.rs)',
      'Docs',
    ]);

    const byArea = [
      '# Richer todos',
      '## Context',
      '## Dependencies (`Cargo.toml`)',
      '## Data model',
      '## UI changes',
      '1. Input area: a second row',
      '2. Filter row: a Sort box',
      '## Verification',
      '1. `cargo test` passes',
    ].join('\n');
    expect(claudePlanSteps(byArea)).toEqual(['Dependencies (Cargo.toml)', 'Data model', 'UI changes']);
  });

  it('ignores lists inside code fences and returns [] when nothing looks like steps', () => {
    expect(claudePlanSteps('# T\n\n```\n1. not a step\n2. nor this\n```\n\nJust prose.')).toEqual([]);
    expect(claudePlanSteps('')).toEqual([]);
  });

  it('shortens very long steps', () => {
    const long = 'x'.repeat(400);
    const [step] = claudePlanSteps(`## Steps\n1. ${long}\n2. short`);
    expect(step!.length).toBe(160);
    expect(step!.endsWith('…')).toBe(true);
  });
});

describe('planTitleWithoutPrefix', () => {
  it('drops a leading "Plan" the label already says, and keeps other titles', () => {
    expect(planTitleWithoutPrefix('Plan: Rust folder view')).toBe('Rust folder view');
    expect(planTitleWithoutPrefix('plan - add retries')).toBe('Add retries');
    expect(planTitleWithoutPrefix('Implementation plan — Storage')).toBe('Storage');
    expect(planTitleWithoutPrefix('Plan for adding undo')).toBe('Adding undo');
    expect(planTitleWithoutPrefix('Planning the migration')).toBe('Planning the migration');
    expect(planTitleWithoutPrefix('Richer todos')).toBe('Richer todos');
    expect(planTitleWithoutPrefix('Plan')).toBe('Plan');
  });
});
