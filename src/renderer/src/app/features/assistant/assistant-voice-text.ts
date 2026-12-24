/**
 * How far a reply's text can be trusted: `streaming` (more may follow at any moment), `paused` (nothing
 * new for a while, e.g. a tool runs) or `done`.
 */
export type ReplyTextPhase = 'streaming' | 'paused' | 'done';

export interface SpokenText {
  sentences: string[];
  /** From a `[[tts_mood: ...]]` tag, '' when none. */
  mood: string;
}

const MOOD_TAG = /\[\[tts_mood:\s*([^\]]+)\]\]/gi;
const FENCE = /^\s*(`{3,}(?!.*`)|~{3,})/;
const SENTENCE_END = /[.!?…]+["'”’»)\]]*(?=\s)|[。！？]+[”’」』）]*/g;
const ENDS_SENTENCE = /[.!?…:。！？]["'”’»)\]]*$/;
/** A dot after these does not end the sentence. */
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|vs|etc|approx|fig|mr|mrs|ms|dr|prof|st|jr|sr|[a-z])\.$/i;

/**
 * A markdown reply as the sentences to say. While it streams, anything whose meaning may still change
 * (an open code fence, link, tag or the last unfinished sentence) is left out, so sentences already
 * returned stay the same as text is appended.
 */
export function spokenText(markdown: string, phase: ReplyTextPhase): SpokenText {
  let mood = '';
  const text = markdown
    .replace(/\r\n?/g, '\n')
    // A fence glued to the end of a sentence still opens a code block.
    .replace(/([^\s`])[ \t]*(```[\w+#.-]*)(?=\n)/g, '$1\n$2')
    .replace(MOOD_TAG, (_tag, value: string) => {
      mood = value.trim() || mood;
      return '';
    })
    .replace(/<details\b[\s\S]*?(?:<\/details>|$)/gi, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '');

  const sentences: string[] = [];
  const lines = text.split('\n');
  let fence: string | null = null;
  lines.forEach((line, i) => {
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) {
        fence = null;
      }
      return;
    }
    if (mark) {
      fence = mark;
      return;
    }
    const open = i === lines.length - 1 && phase !== 'done';
    sentences.push(...lineSentences(open ? withoutOpenMarkup(line) : line, open ? phase : 'done'));
  });
  return { sentences, mood };
}

function lineSentences(line: string, phase: ReplyTextPhase): string[] {
  // Tables and rules make no sense read aloud.
  if (/^\s*\|/.test(line) || /^\s*([-*_=]\s*){3,}$/.test(line)) {
    return [];
  }
  const spoken = plainLine(line);
  const out: string[] = [];
  let start = 0;
  for (const match of spoken.matchAll(SENTENCE_END)) {
    const end = match.index + match[0].length;
    const next = spoken.slice(end).trimStart();
    const soFar = spoken.slice(start, end).trim();
    if (match[0] === '.' && (ABBREVIATION.test(soFar) || /^\d+\.$/.test(soFar) || /^\p{Ll}/u.test(next))) {
      continue;
    }
    // "e.g." is only recognisable once the next word is there.
    if (!next && phase === 'streaming') {
      break;
    }
    out.push(soFar);
    start = end;
  }
  const rest = spoken.slice(start).trim();
  if (phase === 'done' || (phase === 'paused' && ENDS_SENTENCE.test(rest))) {
    // Headings and list items often end without a stop; the voice needs one to pause.
    out.push(ENDS_SENTENCE.test(rest) || /[,;]$/.test(rest) ? rest : `${rest}.`);
  }
  return out.filter((s) => /[\p{L}\p{N}]/u.test(s));
}

/** Cut the last, still growing line before markup that is not closed yet. */
function withoutOpenMarkup(line: string): string {
  let cut = line.length;
  const tick = line.lastIndexOf('`');
  if (tick >= 0 && (line.split('`').length - 1) % 2 === 1) {
    cut = Math.min(cut, tick);
  }
  const bracket = line.lastIndexOf('[');
  if (bracket >= 0 && !/^\[[^\]]*\](?:\([^)]*\)|[^(])/.test(line.slice(bracket))) {
    cut = Math.min(cut, line[bracket - 1] === '[' ? bracket - 1 : bracket);
  }
  const tag = /<\/?[a-z!][^>]*$/i.exec(line);
  if (tag) {
    cut = Math.min(cut, tag.index);
  }
  return line.slice(0, cut);
}

function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:>\s*)*/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\bhttps?:\/\/[^\s)>\]]*[^\s)>\].,;:!?]/gi, 'link')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/[`*~]+/g, '')
    .replace(/(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])/gu, ' ')
    .replace(/_+/g, '')
    .replace(/\p{Emoji_Presentation}|\p{Extended_Pictographic}|‍|️/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Which sentences are still to say, given the ones already said. Text may have been replaced instead
 * of appended: what was said is matched in order and loosely, so a reworded sentence is not repeated.
 */
export function unsaidSentences(sentences: readonly string[], said: readonly string[]): string[] {
  const rest: string[] = [];
  let from = 0;
  for (const sentence of sentences) {
    let match = -1;
    for (let i = from; i < said.length && match < 0; i++) {
      if (sameSentence(sentence, said[i])) {
        match = i;
      }
    }
    if (match < 0) {
      rest.push(sentence);
    } else {
      from = match + 1;
    }
  }
  return rest;
}

function sameSentence(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  const wordsA = words(a);
  const wordsB = words(b);
  const shared = [...wordsA].filter((w) => wordsB.has(w)).length;
  return shared > 0 && shared / Math.max(wordsA.size, wordsB.size) >= 0.7;
}

function words(sentence: string): Set<string> {
  return new Set(sentence.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}
