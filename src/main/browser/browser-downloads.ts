/**
 * Downloads from browser tabs. User downloads go straight to the OS Downloads folder under a
 * unique, sanitized name (no native save dialog over a hidden window); agent-controlled tabs
 * may not download at all. Paths stay in main; the renderer only ever sees an opaque id.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { app, shell, type DownloadItem, type WebContents } from 'electron';
import type { BrowserDownloadEvent, BrowserNotice } from '../../shared/browser/browser-ipc';
import type { BrowserTabLookup } from './browser-tab-lookup';

const MAX_TRACKED = 50;

/** File name safe on every platform; never a path. */
export function safeDownloadName(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, '/'));
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f<>:"/\\|?*\u007f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 180);
  const reserved = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(cleaned);
  return !cleaned || reserved ? `download${cleaned ? `-${cleaned}` : ''}` : cleaned;
}

/** `dir/name`, or `dir/name (n).ext` when taken. */
export function uniqueDownloadPath(dir: string, name: string, exists: (p: string) => boolean = existsSync): string {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = path.join(dir, name);
  for (let n = 1; exists(candidate) && n < 1000; n++) {
    candidate = path.join(dir, `${stem} (${n})${ext}`);
  }
  return candidate;
}

export class DownloadController {
  private readonly paths = new Map<string, string>();
  /** Save paths of in-progress downloads: Chromium writes a temp file until done, so the name is not on disk yet. */
  private readonly reserved = new Set<string>();
  private readonly activeByTab = new Map<string, number>();

  constructor(
    private readonly tabs: BrowserTabLookup,
    private readonly push: (event: BrowserDownloadEvent) => void,
    private readonly notify: (notice: BrowserNotice) => void,
    private readonly onActivityChange?: (tabId: string) => void,
  ) {}

  /** True while `tabId` has at least one in-progress download. */
  hasActiveForTab(tabId: string): boolean {
    return (this.activeByTab.get(tabId) ?? 0) > 0;
  }

  /** `session.on('will-download')` body. */
  handle(item: DownloadItem, contents: WebContents | null | undefined): void {
    const tab = this.tabs.tabForWebContents(contents);
    if (!tab) {
      item.cancel();
      return;
    }
    if (tab.actor === 'agent') {
      item.cancel();
      this.notify({ tabId: tab.tabId, level: 'warning', message: 'Blocked a download started while the agent was driving.' });
      return;
    }
    const downloadId = randomUUID();
    const savePath = uniqueDownloadPath(
      app.getPath('downloads'),
      safeDownloadName(item.getFilename()),
      (p) => this.reserved.has(p) || existsSync(p),
    );
    this.reserved.add(savePath);
    item.setSavePath(savePath);
    this.paths.set(downloadId, savePath);
    if (this.paths.size > MAX_TRACKED) this.paths.delete(this.paths.keys().next().value as string);
    this.activeByTab.set(tab.tabId, (this.activeByTab.get(tab.tabId) ?? 0) + 1);
    this.onActivityChange?.(tab.tabId);
    const emit = (state: BrowserDownloadEvent['state']) => this.push({
      downloadId,
      tabId: tab.tabId,
      filename: path.basename(savePath),
      state,
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes(),
    });
    emit('progressing');
    let lastEmit = 0;
    item.on('updated', (_event, state) => {
      const now = Date.now();
      if (state === 'interrupted') return emit('interrupted');
      if (now - lastEmit < 250) return;
      lastEmit = now;
      emit('progressing');
    });
    item.once('done', (_event, state) => {
      this.reserved.delete(savePath);
      const remaining = (this.activeByTab.get(tab.tabId) ?? 1) - 1;
      if (remaining > 0) this.activeByTab.set(tab.tabId, remaining);
      else this.activeByTab.delete(tab.tabId);
      this.onActivityChange?.(tab.tabId);
      emit(state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted');
    });
  }

  /** Reveal a finished download in the OS file manager. */
  show(downloadId: string): boolean {
    const savePath = this.paths.get(downloadId);
    if (!savePath || !existsSync(savePath)) return false;
    shell.showItemInFolder(savePath);
    return true;
  }
}
