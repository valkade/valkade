import { nativeImage, type Session } from 'electron';
import type { BrowserActor } from '../../shared/browser/browser-ipc';
import { checkNavigation } from './navigation-policy';

const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 5000;

/** Read a Fetch response body with a strict byte cap so chunked responses cannot OOM main. */
export async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer | null> {
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.length > 0 && bytes.length <= maxBytes ? bytes : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return total > 0 ? Buffer.concat(chunks, total) : null;
}

/**
 * Fetch a favicon through the tab's own session (same profile and request policy) and
 * re-encode it as a 32 px PNG data URL, so the renderer never decodes remote image bytes.
 */
export async function fetchFaviconDataUrl(
  ses: Session,
  url: string,
  actor: BrowserActor = 'user',
): Promise<string | null> {
  const verdict = await checkNavigation(url, actor);
  if (!verdict.allowed) return null;
  try {
    const response = await ses.fetch(verdict.url, { signal: AbortSignal.timeout(TIMEOUT_MS), credentials: 'include' });
    if (!response.ok) return null;
    const type = response.headers.get('content-type') ?? '';
    if (type && !type.startsWith('image/')) return null;
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > MAX_BYTES) return null;
    const bytes = await readBoundedBody(response, MAX_BYTES);
    if (!bytes) return null;
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return null;
    return image.resize({ width: 32, height: 32, quality: 'good' }).toDataURL();
  } catch {
    return null;
  }
}
