/** Failures a user can act on, in the words the assistant says them with. Short: they go in its one line. */
const KNOWN: readonly [RegExp, string][] = [
  [/connection error|connecterror|econnrefused|connection attempts failed|fetch failed/i, 'I can’t reach the model. Is it running?'],
  [/\b401\b|\b403\b|invalid[ _-]?api[ _-]?key|authentication/i, 'The model refused my key. Check it in Settings.'],
  [/\b429\b|rate.?limit|quota/i, 'The model is over its limit. Try again soon.'],
  [/timed? ?out/i, 'The model took too long to answer.'],
];

/** A turn's failure as the assistant would say it, without class names or internal labels. */
export function plainError(raw: string): string {
  const known = KNOWN.find(([pattern]) => pattern.test(raw));
  if (known) {
    return known[1];
  }
  const detail = raw
    .trim()
    .replace(/^(?:(?:agent|error)\s*:\s*)+/i, '')
    .replace(/^\w+(?:Error|Exception)\s*:\s*/, '');
  return detail ? `That didn’t work. ${detail}` : 'That didn’t work.';
}
