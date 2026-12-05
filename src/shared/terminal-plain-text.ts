/**
 * Terminal output as plain text for the model (TypeScript port of
 * `python/valkade_backend/tools/terminal_text.py`).
 *
 * A real terminal sends colors, cursor moves and carriage-return redraws (progress bars, spinners).
 * The model only needs the text a person would read: escapes cost tokens on every line, and redraws
 * repeat a line many times over.
 */

/** OSC strings (titles, OSC 7 cwd reports), CSI sequences (colors, cursor moves) and two-character escapes. */
const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g;

/** An escape that may still be completed by the next chunk (`ESC`, `ESC [ 3 1`, `ESC ] 0 ; title`…). */
const INCOMPLETE_ESCAPE_TAIL_RE = /\x1b(?:\][^\x07\x1b]*|\[[0-?]*[ -/]*)?$/;

/** Longest unfinished line kept while waiting for its newline; a longer one is flushed as is. */
const MAX_PENDING_LINE_CHARS = 16_384;

function plainLine(line: string, keepTrailingSpace = false): string {
  let shown = line;
  if (shown.includes('\r')) {
    const segments = shown.split('\r');
    shown = '';
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i]) {
        shown = segments[i];
        break;
      }
    }
  }
  let out = '';
  for (const ch of shown) {
    if (ch === '\t' || ch.charCodeAt(0) >= 32) {
      out += ch;
    }
  }
  return keepTrailingSpace ? out : out.trimEnd();
}

/**
 * `raw` without escape sequences, one entry per line, each line as a terminal last drew it: a carriage
 * return without a newline overwrites its line, so only the last non-empty segment stays; other control
 * characters except tab are dropped and trailing whitespace is trimmed.
 */
export function plainTerminalLines(raw: string): string[] {
  if (!raw) {
    return [];
  }
  const text = raw.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n');
  return text.split('\n').map((line) => plainLine(line));
}

/** {@link plainTerminalLines} joined with `\n`. */
export function plainTerminalText(raw: string): string {
  return plainTerminalLines(raw).join('\n');
}

/** Chunked {@link plainTerminalText}: finished lines come out as soon as their newline arrives. */
export interface PlainTextStream {
  /** Feed raw terminal output; returns the plain text of every line it finished (each ending in `\n`). */
  push(chunk: string): string;
  /** Flush the unfinished last line (no trailing newline). */
  end(): string;
  /** The unfinished last line as a terminal currently shows it, trailing spaces kept (prompt detection). */
  currentLine(): string;
}

export function createPlainTextStream(): PlainTextStream {
  let pending = '';

  const finishedLines = (block: string): string => {
    // `block` ends in `\n`: drop it so the split does not add an empty last line.
    return `${plainTerminalLines(block.slice(0, -1)).join('\n')}\n`;
  };

  return {
    push(chunk: string): string {
      if (!chunk) {
        return '';
      }
      const buf = pending + chunk;
      const lastNl = buf.lastIndexOf('\n');
      if (lastNl < 0) {
        pending = buf;
        if (pending.length > MAX_PENDING_LINE_CHARS) {
          // Keep only what the terminal would still show: the text after the last carriage return.
          const lastCr = pending.lastIndexOf('\r', pending.length - 2);
          if (lastCr > 0) {
            pending = pending.slice(lastCr + 1);
          }
          if (pending.length > MAX_PENDING_LINE_CHARS) {
            const out = `${plainLine(pending.replace(ANSI_ESCAPE_RE, ''))}\n`;
            pending = '';
            return out;
          }
        }
        return '';
      }
      // A `\r` right before the cut may be the first half of `\r\n`: keep it with the rest.
      const complete = buf.slice(0, lastNl + 1);
      pending = buf.slice(lastNl + 1);
      return finishedLines(complete);
    },
    end(): string {
      const rest = pending;
      pending = '';
      if (!rest) {
        return '';
      }
      return plainTerminalLines(rest.replace(INCOMPLETE_ESCAPE_TAIL_RE, '')).join('\n');
    },
    currentLine(): string {
      return plainLine(pending.replace(ANSI_ESCAPE_RE, '').replace(INCOMPLETE_ESCAPE_TAIL_RE, ''), true);
    },
  };
}
