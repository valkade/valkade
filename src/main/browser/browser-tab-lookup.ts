import type { WebContents } from 'electron';
import type { BrowserActor } from '../../shared/browser/browser-ipc';

/** What session-level hooks need to know about the tab that owns a webContents. */
export interface BrowserTabRef {
  tabId: string;
  /** Who currently drives the tab. */
  actor: BrowserActor;
}

/** Implemented by the tab manager; session hooks only see webContents. */
export interface BrowserTabLookup {
  tabForWebContents(contents: WebContents | null | undefined): BrowserTabRef | null;
}
