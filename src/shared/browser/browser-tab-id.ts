/**
 * Identity of an integrated-browser tab. Main and IPC payloads use the bare uuid; the renderer's
 * editor grid uses `browser:<uuid>` as both the tab id and the model key.
 */
export const BROWSER_TAB_ID_PREFIX = 'browser:';

export const BROWSER_TAB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isBrowserTabUuid(value: unknown): value is string {
  return typeof value === 'string' && BROWSER_TAB_UUID_RE.test(value);
}

/** Editor-grid tab id for a browser tab uuid. */
export function browserTabId(uuid: string): string {
  return `${BROWSER_TAB_ID_PREFIX}${uuid}`;
}

/** The uuid inside a `browser:<uuid>` id, or null when it is not one. */
export function browserTabUuid(id: string): string | null {
  if (!id.startsWith(BROWSER_TAB_ID_PREFIX)) return null;
  const uuid = id.slice(BROWSER_TAB_ID_PREFIX.length);
  return isBrowserTabUuid(uuid) ? uuid : null;
}

export function isBrowserTabId(id: string): boolean {
  return browserTabUuid(id) !== null;
}
