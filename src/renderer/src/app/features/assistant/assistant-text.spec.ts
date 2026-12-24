import { describe, expect, it } from 'vitest';
import { currentSentence, momentLabel, plainText, quoted, restingLine, sentences } from './assistant-text';

describe('plainText', () => {
  it('drops markdown marks and keeps the words', () => {
    expect(plainText('**Done.** I changed `src/a_b.ts` and [the docs](https://x.dev/a).')).toBe(
      'Done. I changed src/a_b.ts and the docs.',
    );
    expect(plainText('Use snake_case_names, 2 * 3 * 4, and _this_ one.')).toBe(
      'Use snake_case_names, 2 * 3 * 4, and this one.',
    );
  });

  it('leaves out code blocks, also one that is still streaming in', () => {
    expect(plainText('Run this:\n```bash\nnpm test\n```\nThen commit.')).toBe('Run this: Then commit.');
    expect(plainText('Here it is:\n```ts\nconst a = 1;')).toBe('Here it is:');
  });

  it('makes headings and list items sentences of their own', () => {
    expect(plainText('## Changes\n- First thing\n- [x] Second thing\n1. Third.')).toBe(
      'Changes. First thing. Second thing. Third.',
    );
  });

  it('never shows an unclosed mark or a note meant for the voice', () => {
    expect(plainText('This is **impor')).toBe('This is impor');
    expect(plainText('[[tts_mood: calm]] Hello there.')).toBe('Hello there.');
    expect(plainText('Hello. [[tts_mood: ca')).toBe('Hello.');
  });
});

describe('sentences', () => {
  it('keeps file names, versions and abbreviations whole', () => {
    expect(sentences('I read app.ts, e.g. the top. Version 1.2 is out! Next?')).toEqual([
      'I read app.ts, e.g. the top.',
      'Version 1.2 is out!',
      'Next?',
    ]);
  });
});

describe('currentSentence', () => {
  it('follows the reply without flashing a lone word', () => {
    expect(currentSentence('The tests pass. N')).toBe('The tests pass.');
    expect(currentSentence('The tests pass. Now I am looking')).toBe('Now I am looking');
    expect(currentSentence('Sure')).toBe('Sure');
  });
});

describe('restingLine', () => {
  it('keeps a short reply whole, and of a long one its closing question or opening', () => {
    expect(restingLine('All *done*.')).toBe('All done.');
    const filler = 'This part explains what changed in quite some detail. '.repeat(4);
    expect(restingLine(`I fixed it. ${filler}Want me to commit?`)).toBe('Want me to commit?');
    expect(restingLine(`I fixed it. ${filler}`)).toBe('I fixed it.');
  });
});

describe('momentLabel', () => {
  const now = new Date(2026, 11, 22, 9, 30);
  const at = (...parts: [number, number, number, number, number]): string => new Date(...parts).toISOString();

  it('names today and yesterday, and dates the rest', () => {
    expect(momentLabel(at(2026, 11, 22, 9, 14), now, 'en-US')).toMatch(/^Today, 9:14\sAM$/);
    expect(momentLabel(at(2026, 11, 21, 23, 59), now, 'en-US')).toMatch(/^Yesterday, 11:59\sPM$/);
    expect(momentLabel(at(2026, 11, 14, 8, 0), now, 'en-US')).toMatch(/^Mon, Dec 14, 8:00\sAM$/);
    expect(momentLabel(at(2025, 11, 14, 8, 0), now, 'en-US')).toContain('2025');
    expect(momentLabel('nonsense', now)).toBe('');
  });
});

it('quotes what was said on one line', () => {
  expect(quoted(' one\n two ')).toBe('“one two”');
  expect(quoted('  ')).toBe('');
});
