import { describe, expect, it } from 'vitest';
import { plainError } from './plain-error';

describe('plainError', () => {
  it.each([
    ['Agent: OpenAIConnectionError: Connection error.', 'I can’t reach the model. Is it running?'],
    ['Error code: 401 - invalid_api_key', 'The model refused my key. Check it in Settings.'],
    ['Agent: RateLimitError: Error code: 429', 'The model is over its limit. Try again soon.'],
    ['Agent: ValueError: The file is locked.', 'That didn’t work. The file is locked.'],
    ['', 'That didn’t work.'],
  ])('%s', (raw, said) => expect(plainError(raw)).toBe(said));
});
