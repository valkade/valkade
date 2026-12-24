import type { AssistantLogEntry, AssistantSnapshot } from '@shared/types/assistant';
import { ASSISTANT_CONVERSATION_ID } from '@shared/types/assistant';
import { activeAgents, workingWords } from './assistant-agents';
import type { AssistantVoiceState } from './assistant-voice.service';
import { currentSentence, greeting, quoted, restingLine } from './assistant-text';

/** `you` is ivory and quoted, `assistant` plain, `quiet` muted, `problem` something to act on. */
export type LineTone = 'you' | 'assistant' | 'quiet' | 'problem';

export interface AssistantLine {
  text: string;
  tone: LineTone;
  /** A button next to the line: what to do about it. */
  action: 'open-main' | null;
  /** The line is one part of a reply; the rest can be opened. */
  fromReply: boolean;
}

export interface LineInput {
  snapshot: AssistantSnapshot | null;
  /** What the user just said or typed; shown until the assistant has something of its own. */
  justSaid: string | null;
  /** Why the last action failed, or what is wrong with the microphone. */
  problem: string | null;
  voice: AssistantVoiceState;
  /** The last reply is from before the mic was turned on: repeating it would hide that it is on. */
  replyBeforeMic: boolean;
  timelineOpen: boolean;
  moment: AssistantLogEntry | null;
  /** A question fills the component. */
  asking: boolean;
  /** Questions waiting behind it. */
  moreQuestions: number;
  /** Nothing was ever said (new install). */
  firstTime: boolean;
  now: Date;
}

/** The assistant's own turn is running. Another conversation's question does not count. */
export function turnRunning(snapshot: AssistantSnapshot | null): boolean {
  if (!snapshot) return false;
  return (
    snapshot.phase === 'thinking' ||
    snapshot.phase === 'replying' ||
    (snapshot.phase === 'waiting' && snapshot.approval?.conversationId === ASSISTANT_CONVERSATION_ID)
  );
}

function line(text: string, tone: LineTone, extra: Partial<AssistantLine> = {}): AssistantLine {
  return { text, tone, action: null, fromReply: false, ...extra };
}

/** The one line of speech, from everything that could be said right now. */
export function lineFor(input: LineInput): AssistantLine {
  const { snapshot, moment } = input;
  if (input.asking) {
    const more = input.moreQuestions;
    return line(more > 0 ? `Waiting for your answer, then ${more} more` : 'Waiting for your answer', 'quiet');
  }
  if (input.timelineOpen && moment) {
    if (moment.who === 'you') return line(quoted(moment.text), 'you');
    return line(moment.text.replace(/\s+/g, ' ').trim(), moment.who === 'work' ? 'quiet' : 'assistant');
  }
  if (!snapshot || snapshot.phase === 'starting') return line('Starting up. This takes a moment.', 'quiet');
  if (snapshot.phase === 'offline') return line('I can’t run right now. Quit ValkAde and start it again.', 'problem');
  if (input.voice === 'hearing') return line('Listening', 'you');
  if (input.voice === 'transcribing') return line('Got it, one moment', 'quiet');
  if (input.problem) return line(input.problem, 'problem');
  if (snapshot.phase === 'replying') {
    const sentence = currentSentence(snapshot.reply);
    if (sentence) return line(sentence, 'assistant', { fromReply: true });
  }
  if (input.justSaid) return line(quoted(input.justSaid), 'you');
  if (turnRunning(snapshot)) {
    return line(snapshot.activity.trim() || 'Thinking', 'quiet');
  }
  if (snapshot.error) return line(snapshot.error, 'problem');
  if (input.voice === 'starting') return line('Turning on the microphone', 'quiet');
  if (input.voice !== 'off' && input.replyBeforeMic) return line('I’m listening.', 'quiet');
  const resting = restingLine(snapshot.reply);
  if (resting) return line(resting, 'quiet', { fromReply: true });
  if (input.voice !== 'off') return line('I’m listening.', 'quiet');
  // The points under the wave and the button say it all the time; words only where nothing else is said.
  const working = activeAgents(snapshot.agents).length;
  if (working > 0) return line(workingWords(working), 'quiet');
  // It can talk without a project, so this never covers a reply.
  if (snapshot.projects.length === 0) {
    return line('Open ValkAde and add a project, then we can start.', 'quiet', { action: 'open-main' });
  }
  return line(input.firstTime ? 'Hi. Type something, or turn on the mic and talk.' : greeting(input.now), 'quiet');
}
