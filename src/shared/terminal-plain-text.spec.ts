import { describe, expect, it } from 'vitest';
import { createPlainTextStream, plainTerminalLines, plainTerminalText } from './terminal-plain-text';

describe('plainTerminalText (same cases as python/tests/test_terminal_text.py)', () => {
  it.each([
    ['', ''],
    ['plain text', 'plain text'],
    ['\x1b[32m.\x1b[0m\x1b[32m.\x1b[0m\x1b[31mF\x1b[0m', '..F'],
    ['\x1b[1m\x1b[32m3 passed\x1b[0m in 0.1s', '3 passed in 0.1s'],
    ['\x1b[38;5;208mwarn\x1b[0m', 'warn'],
    ['\x1b[38;2;255;0;0mred\x1b[0m\x1b[2K', 'red'],
    ['\x1b]0;title\x07after', 'after'],
    ['\x1b]7;file:///c:/work\x1b\\after', 'after'],
    ['a\r\nb\r\n', 'a\nb\n'],
    ['col1\tcol2', 'col1\tcol2'],
    ['Downloading  10%\rDownloading  55%\rDownloading 100%\ndone', 'Downloading 100%\ndone'],
    ['bell\x07 here   ', 'bell here'],
  ])('%j → %j', (raw, expected) => {
    expect(plainTerminalText(raw)).toBe(expected);
  });

  it('keeps blank lines between text', () => {
    expect(plainTerminalLines('a\n\n\x1b[31mb\x1b[0m')).toEqual(['a', '', 'b']);
  });
});

describe('createPlainTextStream', () => {
  it('emits each line once its newline arrives', () => {
    const s = createPlainTextStream();
    expect(s.push('hel')).toBe('');
    expect(s.push('lo\r\nwor')).toBe('hello\n');
    expect(s.push('ld\n')).toBe('world\n');
    expect(s.end()).toBe('');
  });

  it('joins escapes split across chunks', () => {
    const s = createPlainTextStream();
    expect(s.push('\x1b[3')).toBe('');
    expect(s.push('2mgreen\x1b[0')).toBe('');
    expect(s.push('m\n')).toBe('green\n');
  });

  it('keeps a CRLF split between chunks together', () => {
    const s = createPlainTextStream();
    expect(s.push('one\r')).toBe('');
    expect(s.push('\ntwo\n')).toBe('one\ntwo\n');
  });

  it('replays carriage-return redraws within a line', () => {
    const s = createPlainTextStream();
    s.push('10%\r');
    s.push('50%\r');
    expect(s.push('100%\n')).toBe('100%\n');
  });

  it('flushes the unfinished last line on end, dropping a dangling escape', () => {
    const s = createPlainTextStream();
    s.push('Name: \x1b[');
    expect(s.end()).toBe('Name:');
  });

  it('shows the current prompt line with its trailing space', () => {
    const s = createPlainTextStream();
    s.push('first\n\x1b[1m? Project name:\x1b[0m ');
    expect(s.currentLine()).toBe('? Project name: ');
  });

  it('does not grow without bound on a line that never ends', () => {
    const s = createPlainTextStream();
    let out = '';
    for (let i = 0; i < 2000; i += 1) {
      out += s.push(`progress ${i}%\r`);
    }
    expect(s.currentLine().length).toBeLessThan(40);
    expect(out).toBe('');
  });
});
