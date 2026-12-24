import { describe, expect, it } from 'vitest';
import { endpointSilenceMs, VoiceEndpointer, type VoiceEvent } from './assistant-voice-endpointer';

const MS = 40;

function run(ep: VoiceEndpointer, ms: number, rms: number, playbackRms = 0): { events: VoiceEvent[]; at: number[] } {
  const events: VoiceEvent[] = [];
  const at: number[] = [];
  for (let t = MS; t <= ms; t += MS) {
    const event = ep.push({
      samples: new Float32Array([rms]),
      ms: MS,
      rms,
      playbackRms,
      assistantSpeaking: playbackRms > 0,
    });
    if (event) {
      events.push(event);
      at.push(t);
    }
  }
  return { events, at };
}

describe('endpointSilenceMs', () => {
  it('caps the configured silence for conversation and honours shorter ones', () => {
    expect(endpointSilenceMs(2)).toBe(900);
    expect(endpointSilenceMs(undefined)).toBe(900);
    expect(endpointSilenceMs(0.6)).toBe(600);
    expect(endpointSilenceMs(0.1)).toBe(500);
  });
});

describe('VoiceEndpointer', () => {
  it('reports one utterance with the audio from before the onset', () => {
    const ep = new VoiceEndpointer(true);
    run(ep, 1000, 0.002);
    const spoken = run(ep, 800, 0.08);
    expect(spoken.events).toEqual([{ type: 'begin', overAssistant: false }]);
    expect(spoken.at[0]).toBeLessThanOrEqual(160);

    const silence = run(ep, 2000, 0.002);
    expect(silence.events.map((e) => e.type)).toEqual(['end']);
    expect(silence.at[0]).toBeGreaterThanOrEqual(900);
    expect(silence.at[0]).toBeLessThan(1000);
    const chunks = (silence.events[0] as { chunks: Float32Array[] }).chunks;
    const firstLoud = chunks.findIndex((c) => c[0] > 0.05);
    expect(firstLoud * MS).toBeGreaterThanOrEqual(280);
    expect(chunks.filter((c) => c[0] > 0.05)).toHaveLength(20);
  });

  it('keeps an utterance together across a pause between words', () => {
    const ep = new VoiceEndpointer(true);
    run(ep, 400, 0.08);
    expect(run(ep, 600, 0.002).events).toEqual([]);
    expect(run(ep, 400, 0.08).events).toEqual([]);
    expect(run(ep, 1000, 0.002).events.map((e) => e.type)).toEqual(['end']);
  });

  it('ignores clicks and discards sounds shorter than a word', () => {
    const ep = new VoiceEndpointer(true);
    expect(run(ep, 80, 0.2).events).toEqual([]);
    expect(run(ep, 1000, 0.002).events).toEqual([]);
    run(ep, 200, 0.2);
    expect(run(ep, 1000, 0.002).events).toEqual([{ type: 'discard' }]);
    expect(ep.hearing).toBe(false);
  });

  it('ends an endless utterance', () => {
    const ep = new VoiceEndpointer(true);
    // Dips as in real speech, so it is not learned as room noise.
    let ends = 0;
    for (let t = 0; t < 65_000; t += 400) {
      ends += run(ep, 360, 0.1).events.filter((e) => e.type === 'end').length;
      ends += run(ep, 40, 0.004).events.filter((e) => e.type === 'end').length;
    }
    expect(ends).toBe(1);
  });

  it('stops hearing a steady noise that switched on', () => {
    const ep = new VoiceEndpointer(true);
    run(ep, 20_000, 0.03);
    expect(ep.hearing).toBe(false);
    expect(run(ep, 10_000, 0.03).events).toEqual([]);
    expect(run(ep, 400, 0.12).events.map((e) => e.type)).toEqual(['begin']);
  });

  it('interrupts within a quarter second, keeping what was said so far', () => {
    const ep = new VoiceEndpointer(true);
    run(ep, 2000, 0.008, 0.1);
    const over = run(ep, 400, 0.09, 0.1);
    expect(over.events).toEqual([{ type: 'begin', overAssistant: true }]);
    expect(over.at[0]).toBeLessThanOrEqual(210);
    const end = run(ep, 1200, 0.002).events;
    expect(end.map((e) => e.type)).toEqual(['end']);
    expect((end[0] as { chunks: Float32Array[] }).chunks.filter((c) => c[0] === Math.fround(0.09))).toHaveLength(10);
  });

  it('keeps a single word that interrupted', () => {
    const ep = new VoiceEndpointer(true);
    run(ep, 2000, 0.008, 0.1);
    run(ep, 200, 0.09, 0.1);
    expect(run(ep, 1500, 0.002).events.map((e) => e.type)).toEqual(['end']);
  });

  it('does not take the assistant’s echo for the user', () => {
    const cancelled = new VoiceEndpointer(true);
    // Before the canceller has settled the echo is nearly as loud as the speakers.
    expect(run(cancelled, 960, 0.08, 0.1).events).toEqual([]);
    expect(run(cancelled, 20_000, 0.02, 0.1).events).toEqual([]);
    // The last of it arrives after playback ended.
    expect(run(cancelled, 160, 0.02).events).toEqual([]);

    expect(run(new VoiceEndpointer(false), 20_000, 0.08, 0.1).events).toEqual([]);
  });
});
