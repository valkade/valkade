import { describe, expect, it } from 'vitest';
import { spokenText, unsaidSentences } from './assistant-voice-text';

const REPLY = `[[tts_mood: calm, helpful]]
# Findings

I read **two files**, e.g. \`src/format.ts\`. The bug is in [the parser](https://example.com/a.b)! See:

\`\`\`ts
const x = 1. + 2; // Not this. Never.
\`\`\`

| a | b |
|---|---|
| Hidden. | Row. |

- First item
2. Second item. With more 🎉
Version 1.2 keeps snake_case names. Done?`;

const SPOKEN = [
  'Findings.',
  'I read two files, e.g. src/format.ts.',
  'The bug is in the parser!',
  'See:',
  'First item.',
  '2. Second item.',
  'With more.',
  'Version 1.2 keeps snake case names.',
  'Done?',
];

describe('spokenText', () => {
  it('strips markdown and leaves out code and tables', () => {
    expect(spokenText(REPLY, 'done')).toEqual({ sentences: SPOKEN, mood: 'calm, helpful' });
  });

  it('never takes back a sentence while the text streams in, character by character', () => {
    let last: string[] = [];
    for (let i = 1; i <= REPLY.length; i++) {
      const { sentences } = spokenText(REPLY.slice(0, i), 'streaming');
      expect(sentences.slice(0, last.length)).toEqual(last);
      last = sentences;
    }
    expect(last).toEqual(SPOKEN.slice(0, -1));
  });

  it('gives the first sentence as soon as the second begins', () => {
    expect(spokenText('It works. ', 'streaming').sentences).toEqual([]);
    expect(spokenText('It works. N', 'streaming').sentences).toEqual(['It works.']);
  });

  it('gives a finished last sentence during a pause, but not half of one', () => {
    expect(spokenText('Let me check that.', 'paused').sentences).toEqual(['Let me check that.']);
    expect(spokenText('Let me check', 'paused').sentences).toEqual([]);
    expect(spokenText('Let me check', 'done').sentences).toEqual(['Let me check.']);
  });

  it('leaves out a fence glued to a sentence and one that never closes', () => {
    expect(spokenText('Look here.```ts\nconst a = 1;\n```\nThen that.', 'done').sentences).toEqual([
      'Look here.',
      'Then that.',
    ]);
    expect(spokenText('Look here.\n```ts\nconst a = 1;', 'done').sentences).toEqual(['Look here.']);
  });

  it('says a bare address as a link', () => {
    expect(spokenText('Open http://localhost:4200/a?b=1. Then log in.', 'done').sentences).toEqual([
      'Open link.',
      'Then log in.',
    ]);
  });
});

describe('unsaidSentences', () => {
  it('returns what follows the sentences already said', () => {
    expect(unsaidSentences(['One.', 'Two.', 'Two.'], ['One.', 'Two.'])).toEqual(['Two.']);
  });

  it('does not repeat a reworded sentence, and says replaced text', () => {
    expect(
      unsaidSentences(['I have fixed the parser bug now.', 'Tests pass.'], ['I fixed the parser bug now.']),
    ).toEqual(['Tests pass.']);
    expect(unsaidSentences(['Something else.'], ['One.', 'Two.'])).toEqual(['Something else.']);
  });
});
