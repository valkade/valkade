/** Hook for content/tracker blocking in browser sessions. PR1 ships only the no-op. */
export interface TrackerBlockContext {
  url: string;
  resourceType: string;
  /** Origin of the page that issued the request, when known. */
  initiatorOrigin?: string;
}

export interface TrackerBlocker {
  readonly name: string;
  /** Whether requests other than `mainFrame` need inspecting (widens the webRequest filter). */
  readonly inspectsSubresources: boolean;
  shouldBlock(ctx: TrackerBlockContext): boolean;
}

export const NOOP_TRACKER_BLOCKER: TrackerBlocker = {
  name: 'none',
  inspectsSubresources: false,
  shouldBlock: () => false,
};
