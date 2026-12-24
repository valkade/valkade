/** Speech RMS below this is drawn as silence, at or above the top as full height. */
const FLOOR_DB = -42;
const TOP_DB = -12;

const ATTACK_MS = 40;
const RELEASE_MS = 180;
/** After a pause in drawing, do not jump. */
const MAX_STEP_MS = 100;

/** RMS to 0..1 on a decibel scale: normal speech (about -30 to -16 dB) lands around 0.4 to 0.87. */
export function loudness(rms: number): number {
  if (!(rms > 0)) {
    return 0;
  }
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db - FLOOR_DB) / (TOP_DB - FLOOR_DB)));
}

/** Fast up, slower down; independent of the frame rate. */
export class LevelEnvelope {
  private value = 0;
  private at: number | null = null;

  update(target: number, now: number): number {
    const dt = this.at === null ? 16 : Math.min(MAX_STEP_MS, Math.max(0, now - this.at));
    this.at = now;
    const time = target > this.value ? ATTACK_MS : RELEASE_MS;
    this.value += (target - this.value) * (1 - Math.exp(-dt / time));
    if (target === 0 && this.value < 0.005) {
      this.value = 0;
    }
    return this.value;
  }
}
