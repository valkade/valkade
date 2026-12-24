import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronService } from '../../core/electron.service';
import { AssistantState, JUST_SAID_MS } from './assistant-state';
import { agent, commandApproval, edits, fakeElectron, fakeVoice, moment, reply, snapshot } from './assistant-testing';
import { AssistantVoiceService } from './assistant-voice.service';

describe('AssistantState', () => {
  let electron: ReturnType<typeof fakeElectron>;
  let voice: ReturnType<typeof fakeVoice>;
  let state: AssistantState;

  beforeEach(() => {
    vi.useFakeTimers();
    electron = fakeElectron();
    voice = fakeVoice();
    TestBed.configureTestingModule({
      providers: [
        AssistantState,
        { provide: ElectronService, useValue: electron },
        { provide: AssistantVoiceService, useValue: voice },
      ],
    });
    state = TestBed.inject(AssistantState);
  });

  afterEach(() => vi.useRealTimers());

  const settle = () => vi.advanceTimersByTimeAsync(0);
  let revision = 10;
  const push = (over: Parameters<typeof snapshot>[0]) =>
    state.applySnapshot(snapshot({ revision: ++revision, ...over }));

  describe('the line', () => {
    it('drops a snapshot older than the one shown', () => {
      push({ phase: 'thinking', activity: 'Reading a.ts', turnId: 't1' });
      state.applySnapshot(snapshot({ revision: 2, phase: 'offline' }));
      expect(state.line().text).toBe('Reading a.ts');
    });

    it('goes from what was said, to the activity, to the reply, to rest', async () => {
      push({});
      void state.send('Show me the strip.', false);
      push({ phase: 'thinking', turnId: 't1' });
      expect(state.line()).toMatchObject({ text: '“Show me the strip.”', tone: 'you' });
      await vi.advanceTimersByTimeAsync(JUST_SAID_MS);
      expect(state.line()).toMatchObject({ text: 'Thinking', tone: 'quiet' });
      push({ phase: 'thinking', turnId: 't1', activity: 'Reading src/format.ts' });
      expect(state.line().text).toBe('Reading src/format.ts');
      push({ phase: 'replying', turnId: 't1', reply: 'Here it is. Want **weekdays** instead' });
      expect(state.line()).toMatchObject({ text: 'Want weekdays instead', tone: 'assistant' });
      push({ turnId: 't1', reply: 'Here it is. Want **weekdays** instead?' });
      expect(state.line()).toMatchObject({ text: 'Here it is. Want weekdays instead?', tone: 'quiet' });
    });

    it('explains starting, offline, a failed turn and a missing project', () => {
      expect(state.line().text).toContain('Starting up');
      push({ phase: 'offline' });
      expect(state.line()).toMatchObject({ tone: 'problem', action: null });
      expect(state.line().text).toContain('start it again');
      push({ projects: [], project: null });
      expect(state.line()).toMatchObject({ action: 'open-main' });
      expect(state.line().text).toContain('add a project');
      push({ error: 'The model did not answer.' });
      expect(state.line()).toMatchObject({ text: 'The model did not answer.', tone: 'problem' });
    });

    it('says that agents work only where it has nothing else to say', () => {
      push({ agents: [agent('a'), agent('b'), agent('c', { state: 'done' })], otherAgents: 1 });
      expect(state.line()).toMatchObject({ text: '2 agents are working', tone: 'quiet' });
      push({ agents: [agent('a')], reply: 'I handed it over.' });
      expect(state.line().text).toBe('I handed it over.');
      push({ agents: [agent('a')], error: 'The model did not answer.' });
      expect(state.line().tone).toBe('problem');
    });

    it('greets a new user differently', async () => {
      push({});
      expect(state.line().text).toMatch(/^Good /);
      await state.loadLog();
      expect(state.line().text).toContain('Type something');
    });

    it('shows a microphone problem until the user moves on', async () => {
      push({ reply: 'Done.' });
      voice.problem.set('I can’t hear you: the microphone is blocked.');
      expect(state.line()).toMatchObject({ tone: 'problem' });
      await state.send('typed instead', false);
      await vi.advanceTimersByTimeAsync(JUST_SAID_MS);
      expect(state.line().text).toBe('Done.');
    });

    it('offers the project only while nothing goes on', () => {
      push({});
      expect(state.projectLabel()).toBe('weather');
      push({ project: null });
      expect(state.projectLabel()).toBe('Choose a project');
      push({ phase: 'thinking', turnId: 't1' });
      expect(state.projectLabel()).toBeNull();
    });
  });

  describe('expanding and shelving', () => {
    const finish = (turnId: string, shown: ReturnType<typeof snapshot>['shown']) => {
      push({ phase: 'thinking', turnId });
      push({ turnId, shown, reply: 'Done.' });
    };

    it('opens what a turn left to show, changes first, and moves to the reply', () => {
      push({});
      finish('t1', [reply('t1'), edits('t1')]);
      expect(state.view()).toMatchObject({ kind: 'shown', item: { kind: 'edits' }, other: { kind: 'reply' } });
      expect(state.shelf()).toBeNull();
      state.showOther();
      expect(state.view()).toMatchObject({ item: { kind: 'reply' }, other: { kind: 'edits' } });
    });

    it('waits shelved when the window opens onto an old turn', () => {
      push({ turnId: 't0', shown: [reply('t0')] });
      expect(state.view()).toBeNull();
      expect(state.shelf()).toBe('Reply t0');
      state.unshelve();
      expect(state.view()).toMatchObject({ kind: 'shown' });
    });

    it('shelves on Escape and when the next message goes out, and keeps one edge only', async () => {
      push({});
      finish('t1', [reply('t1')]);
      expect(state.escape()).toBe(true);
      expect(state.shelf()).toBe('Reply t1');
      state.unshelve();
      await state.send('next', false);
      expect(state.view()).toBeNull();
      expect(state.shelf()).toBe('Reply t1');
      finish('t2', [edits('t2')]);
      state.shelve();
      expect(state.shelf()).toBe('Changed t2');
      finish('t3', []);
      expect(state.shelf()).toBeNull();
    });

    it('does not take over from the timeline or a half-typed message', async () => {
      push({});
      await state.toggleTimeline();
      finish('t1', [reply('t1')]);
      expect(state.view()?.kind).toBe('timeline');
      state.shelve();
      state.startTyping();
      finish('t2', [reply('t2')]);
      expect(state.view()).toBeNull();
      expect(state.shelf()).toBe('Reply t2');
    });

    it('does not take over from an agent the user looks at', () => {
      push({ agents: [agent('a')] });
      state.openAgent('a');
      push({ phase: 'thinking', turnId: 't1', agents: [agent('a')] });
      push({ turnId: 't1', shown: [reply('t1')], agents: [agent('a', { state: 'done' })] });
      expect(state.view()).toEqual({ kind: 'agent', id: 'a' });
    });

    it('leaves the half reply of a stopped or replaced turn on the shelf', async () => {
      push({});
      push({ phase: 'replying', turnId: 't1', reply: 'Long' });
      await state.stop();
      push({ turnId: 't1', shown: [reply('t1')] });
      expect(state.view()).toBeNull();
      push({ phase: 'replying', turnId: 't2', reply: 'Long' });
      const sent = state.send('no, this', false);
      push({ turnId: 't2', shown: [reply('t2')] });
      await sent;
      expect(state.view()).toBeNull();
      expect(state.shelf()).toBe('Reply t2');
    });

    it('opens the whole reply behind the line, live', () => {
      push({ phase: 'replying', turnId: 't1', reply: 'One. Two is longer' });
      state.openText();
      push({ phase: 'replying', turnId: 't1', reply: 'One. Two is longer. Three.' });
      expect(state.view()).toEqual({ kind: 'text', text: 'One. Two is longer. Three.', markdown: true });
    });
  });

  describe('typing', () => {
    it('sends the draft and closes the field', async () => {
      push({});
      state.startTyping();
      state.draft.set('  fix it\nplease ');
      await state.sendDraft();
      expect(electron.named('send')).toEqual([['fix it\nplease', { spoken: false }]]);
      expect(state.typing()).toBe(false);
      expect(state.draft()).toBe('');
    });

    it('keeps the words and says why when they could not be sent', async () => {
      push({ reply: 'Done.' });
      electron.result = { ok: false, error: 'ValkAde is still starting.' };
      state.draft.set('fix it');
      await state.sendDraft();
      expect(state.draft()).toBe('fix it');
      expect(state.line()).toMatchObject({ text: 'ValkAde is still starting.', tone: 'problem' });
    });

    it('drops an empty draft, and Escape leaves the field before anything else', () => {
      push({ turnId: 't0', shown: [reply('t0')] });
      state.unshelve();
      state.startTyping();
      state.draft.set('half');
      state.escape();
      expect(state.typing()).toBe(false);
      expect(state.draft()).toBe('');
      expect(state.view()).not.toBeNull();
      void state.sendDraft();
      expect(electron.named('send')).toEqual([]);
    });
  });

  describe('voice', () => {
    it('sends what was said, marked as spoken, and reads the reply out once', () => {
      push({});
      state.toggleMic();
      voice.onUtterance?.('Show me the strip');
      expect(electron.named('send')).toEqual([['Show me the strip', { spoken: true }]]);
      push({ phase: 'thinking', turnId: 't1' });
      push({ phase: 'replying', turnId: 't1', reply: 'Here' });
      push({ turnId: 't1', reply: 'Here it is.' });
      push({ turnId: 't1', reply: 'Here it is.' });
      expect(voice.named('follow')).toEqual([
        ['t1', '', false],
        ['t1', 'Here', false],
        ['t1', 'Here it is.', true],
      ]);
    });

    it('stops the turn and its speech when talked over', async () => {
      state.toggleMic();
      push({ phase: 'replying', turnId: 't1', reply: 'Here' });
      voice.onInterrupt?.();
      expect(electron.named('stop')).toHaveLength(1);
      push({ phase: 'replying', turnId: 't1', reply: 'Here it is' });
      push({ turnId: 't1', reply: 'Here it is' });
      expect(voice.named('follow')).toHaveLength(1);
    });

    it('says it is listening instead of repeating a reply from before the mic was on', () => {
      push({ turnId: 't1', reply: 'Done.' });
      expect(state.line().text).toBe('Done.');
      state.toggleMic();
      expect(state.line().text).toBe('I’m listening.');
      push({ turnId: 't2', reply: 'It is 14 degrees.' });
      expect(state.line().text).toBe('It is 14 degrees.');
    });

    it('takes the microphone from the main window, and gives it up again', () => {
      state.toggleMic();
      expect(electron.named('claimVoice')).toHaveLength(1);
      expect(state.micOn()).toBe(true);
      electron.voiceClaimedElsewhere$.next();
      expect(state.micOn()).toBe(false);
    });

    it('shows a reply rather than the hint to add a project', () => {
      push({ projects: [], project: null, reply: '' });
      expect(state.line().action).toBe('open-main');
      push({ projects: [], project: null, turnId: 't1', reply: 'Done.' });
      expect(state.line()).toMatchObject({ text: 'Done.', action: null });
    });

    it('only silences a reply that is already finished', () => {
      push({ turnId: 't1', reply: 'Done.' });
      voice.onInterrupt?.();
      expect(voice.named('silence')).toHaveLength(1);
      expect(electron.named('stop')).toEqual([]);
    });

    it('shows that it listens', () => {
      push({ reply: 'Done.' });
      voice.state.set('hearing');
      expect(state.line()).toMatchObject({ text: 'Listening', tone: 'you' });
    });
  });

  describe('questions', () => {
    it('puts a question in front of everything and is answered once', async () => {
      push({ phase: 'waiting', turnId: 't1', approval: commandApproval(), approvalCount: 3 });
      expect(state.view()).toMatchObject({ kind: 'approval' });
      expect(state.line().text).toBe('Waiting for your answer, then 2 more');
      expect(state.running()).toBe(true);
      expect(state.escape()).toBe(false);
      const answer = { conversationId: 'c', requestId: 'r1', kind: 'command', action: 'confirm' } as const;
      await Promise.all([state.answer(answer), state.answer(answer)]);
      expect(electron.named('answer')).toEqual([[answer]]);
      expect(state.view()).toBeNull();
    });

    it('keeps the question open and says why when the answer did not go through', async () => {
      push({ phase: 'waiting', approval: commandApproval(), approvalCount: 1 });
      electron.result = { ok: false, error: 'It is no longer waiting.' };
      await state.answer({ conversationId: 'c', requestId: 'r1', kind: 'command', action: 'confirm' });
      expect(state.view()?.kind).toBe('approval');
      expect(state.answerProblem()).toBe('It is no longer waiting.');
    });

    it('does not offer to stop its own turn for another conversation’s question', () => {
      push({ phase: 'waiting', approval: commandApproval({ conversationId: 'other', fromTitle: 'Fix login' }), approvalCount: 1 });
      expect(state.running()).toBe(false);
    });

    it('asks before quitting; Escape keeps working', () => {
      push({});
      state.askToClose(2);
      expect(state.view()).toEqual({ kind: 'closing', runningAgents: 2 });
      state.escape();
      expect(electron.named('answerClose')).toEqual([[false]]);
      expect(state.view()).toBeNull();
    });
  });

  describe('timeline', () => {
    it('starts at the newest moment and follows it', async () => {
      electron.log = [moment('a'), moment('b', { who: 'you', text: 'Hi' })];
      push({});
      await state.toggleTimeline();
      expect(state.line()).toMatchObject({ text: '“Hi”', tone: 'you' });
      state.addEntry(moment('c'));
      expect(state.selected()?.id).toBe('c');
      state.select('a');
      state.addEntry(moment('d'));
      expect(state.selected()?.id).toBe('a');
      expect(state.line().text).toBe('Text of a');
    });

    it('loads older moments before the oldest and stops at the first one', async () => {
      electron.log = Array.from({ length: 60 }, (_, i) => moment(`n${i}`));
      await state.loadLog();
      electron.log = [moment('old'), moment('n0')];
      await state.loadOlder();
      expect(electron.named('log').at(-1)).toEqual([60, 'n0']);
      expect(state.entries()).toHaveLength(61);
      expect(state.entries()[0].id).toBe('old');
      await state.loadOlder();
      expect(electron.named('log')).toHaveLength(2);
    });

    it('keeps a moment that arrived while the log was loading, without doubling it', async () => {
      electron.log = [moment('a'), moment('b')];
      const loading = state.loadLog();
      state.addEntry(moment('b'));
      await loading;
      await settle();
      expect(state.entries().map((e) => e.id)).toEqual(['a', 'b']);
    });

    it('brings back what a moment left to show', async () => {
      electron.log = [moment('a', { shown: [reply('t1'), edits('t1')] }), moment('b')];
      push({});
      await state.toggleTimeline();
      state.bringBack();
      expect(state.view()?.kind).toBe('timeline');
      state.select('a');
      state.bringBack();
      expect(state.view()).toMatchObject({ kind: 'shown', item: { kind: 'edits' } });
      state.shelve();
      expect(state.shelf()).toBe('Changed t1');
    });
  });

  it('switches the project only when it is another one', async () => {
    push({});
    await state.chooseProject('p1');
    await state.chooseProject('p2');
    expect(electron.named('project')).toEqual([['p2']]);
  });
});
