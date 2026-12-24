import { getMonoPcm, maxChannelRms } from '../speech/pcm-wav';

export interface MicFrame {
  samples: Float32Array;
  ms: number;
  rms: number;
}

export interface Mic {
  readonly sampleRate: number;
  /** The browser says it removes the speakers' sound from the mic. */
  readonly echoCancelled: boolean;
  close(): void;
}

/** Short enough to interrupt within a quarter second, long enough not to drop audio on a busy page. */
const MAX_BUFFER_MS = 47;

/** Largest allowed ScriptProcessor size that stays within {@link MAX_BUFFER_MS}. */
export function micBufferSize(sampleRate: number): number {
  let size = 256;
  while (size < 16_384 && ((size * 2) / sampleRate) * 1000 <= MAX_BUFFER_MS) {
    size *= 2;
  }
  return size;
}

/**
 * Open the microphone. Null when `cancelled` turned true meanwhile; everything opened is released then,
 * and when it throws. `onLost` is called once if the device goes away.
 *
 * A ScriptProcessor, like talk mode: an AudioWorklet loads its code as a module, which the CSP blocks
 * from blob and data URLs, and loading a file from the packaged app's file:// page is not proven.
 */
export async function openMic(
  deviceId: string,
  cancelled: () => boolean,
  onFrame: (frame: MicFrame) => void,
  onLost: () => void,
): Promise<Mic | null> {
  const stream = await openStream(deviceId, cancelled);
  if (!stream) {
    return null;
  }
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let gain: GainNode | null = null;
  const track = stream.getAudioTracks()[0];
  let closed = false;

  const lost = (): void => {
    if (!closed) {
      onLost();
    }
  };
  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    track?.removeEventListener('ended', lost);
    if (processor) {
      processor.onaudioprocess = null;
      processor.disconnect();
    }
    source?.disconnect();
    gain?.disconnect();
    for (const t of stream.getTracks()) {
      t.stop();
    }
    void context?.close().catch(() => {});
  };

  try {
    context = new AudioContext();
    if (context.state === 'suspended') {
      await context.resume();
    }
    if (cancelled()) {
      close();
      return null;
    }
    const size = micBufferSize(context.sampleRate);
    const ms = (size / context.sampleRate) * 1000;
    source = context.createMediaStreamSource(stream);
    processor = context.createScriptProcessor(size, 1, 1);
    // A processor only runs when connected to the output; the gain keeps it silent.
    gain = context.createGain();
    gain.gain.value = 0;
    processor.onaudioprocess = (event) => {
      if (!closed) {
        const buffer = event.inputBuffer;
        onFrame({ samples: getMonoPcm(buffer), ms, rms: maxChannelRms(buffer) });
      }
    };
    source.connect(processor);
    processor.connect(gain);
    gain.connect(context.destination);
    track?.addEventListener('ended', lost);
    return {
      sampleRate: context.sampleRate,
      echoCancelled: !!track?.getSettings().echoCancellation,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

async function openStream(deviceId: string, cancelled: () => boolean): Promise<MediaStream | null> {
  const processing = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId && deviceId !== 'default' ? { ...processing, deviceId: { exact: deviceId } } : processing,
    });
  } catch (error) {
    const missing = ['OverconstrainedError', 'NotFoundError'].includes((error as Error | null)?.name ?? '');
    if (!missing || !deviceId || deviceId === 'default') {
      throw error;
    }
    if (cancelled()) {
      return null;
    }
    // The chosen microphone is unplugged: the system one is better than none.
    stream = await navigator.mediaDevices.getUserMedia({ audio: processing });
  }
  if (cancelled()) {
    for (const track of stream.getTracks()) {
      track.stop();
    }
    return null;
  }
  return stream;
}
