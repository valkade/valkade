/** Turning replies and times into the short plain text the assistant's single line shows. */

/** Spoken replies may carry a note for the voice, which is not part of the text. */
export function withoutVoiceNotes(markdown: string): string {
  return markdown.replace(/\[\[tts_mood:[^\]]*(?:\]\]|\]?$)/gi, '');
}

/** Reply markdown as plain running text: no marks, code blocks dropped, line breaks as spaces. */
export function plainText(markdown: string): string {
  return (
    withoutVoiceNotes(markdown)
      .replace(/\r/g, '')
      // Fenced blocks have no place in a spoken line; a block still streaming in has no end yet.
      .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[^\n]*(?=\n|$)|$)/gm, '\n')
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<(https?:[^>\s]+)>/g, '$1')
      .replace(/<\/?[a-z][^>\n]*>/gi, '')
      // Table rules and rows.
      .replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, '')
      .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_row, cells: string) => cells.split('|').map((c) => c.trim()).join(', ') + '.')
      .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
      // Headings and list items are sentences of their own, so they do not run into the next line.
      .replace(/^[ \t]*#{1,6}[ \t]+(.*?)[ \t]*#*$/gm, (_line, text: string) => endSentence(text))
      .replace(/^[ \t]*>[ \t]?/gm, '')
      .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/gm, (_line, text: string) => endSentence(text))
      .replace(/(`+)([^`]*?)\1/g, '$2')
      .replace(/(\*\*\*|\*\*|\*)(?=\S)([^*\n]*?\S)\1/g, '$2')
      .replace(/(^|[^\w])(___|__|_)(?=\S)([^_\n]*?\S)\2(?!\w)/g, '$1$3')
      .replace(/~~([^~\n]+)~~/g, '$1')
      // An unclosed mark at the end of a streaming reply; "2 * 3" keeps its star.
      .replace(/(?<!\s)[*`]+|[*`]+(?!\s)/g, '')
      .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function endSentence(text: string): string {
  const trimmed = text.trim();
  return !trimmed || /[.!?:;,…][*_`)"'”’\]]*$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Split at sentence ends; "v1.2", "e.g. this" and "file.ts" stay whole. */
export function sentences(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  const end = /[.!?…]+["'”’)\]]*(?=\s+\S)/g;
  for (let match = end.exec(text); match; match = end.exec(text)) {
    const stop = match.index + match[0].length;
    const next = text.slice(stop).trimStart();
    // Mid-sentence dots: abbreviations and anything followed by a lower-case word.
    if (/^[a-z]/.test(next) && match[0].startsWith('.')) continue;
    if (/\b(?:e\.g|i\.e|etc|vs|Mr|Mrs|Dr|approx|\d)\.$/.test(text.slice(from, stop)) && match[0] === '.') continue;
    out.push(text.slice(from, stop).trim());
    from = stop;
  }
  const rest = text.slice(from).trim();
  if (rest) out.push(rest);
  return out;
}

const MIN_SENTENCE_START = 12;

/**
 * The sentence a streaming reply is on. A sentence that only just began does not replace the one
 * before it, so the line never flashes a lone word.
 */
export function currentSentence(markdown: string): string {
  const all = sentences(plainText(markdown));
  const last = all.at(-1) ?? '';
  const previous = all.at(-2);
  return previous && last.length < MIN_SENTENCE_START && !/[.!?…]$/.test(last) ? previous : last;
}

/** Main keeps longer replies as something to open (`shownForTurn`), so nothing falls between the two. */
const WHOLE_REPLY_MAX = 140;

/** What the line keeps once a reply is done: all of a short one, else its closing question or opening. */
export function restingLine(markdown: string): string {
  const text = plainText(markdown);
  if (text.length <= WHOLE_REPLY_MAX) return text;
  const all = sentences(text);
  const last = all.at(-1) ?? '';
  return last.endsWith('?') ? last : (all[0] ?? '');
}

export function quoted(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  return trimmed ? `“${trimmed}”` : '';
}

export function greeting(now: Date): string {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return 'Good morning.';
  if (hour >= 12 && hour < 18) return 'Good afternoon.';
  return 'Good evening.';
}

function dayNumber(date: Date): number {
  return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

/** "Today, 9:14 AM", "Yesterday, 5:50 PM", "Mon, Dec 14, 9:14 AM". */
export function momentLabel(iso: string, now: Date, locale?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  const days = dayNumber(now) - dayNumber(at);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  const day = at.toLocaleDateString(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  return `${day}, ${time}`;
}
