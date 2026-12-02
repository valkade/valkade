/** Editor-grid helpers for integrated-browser tabs (pure; layouts are immutable). */
import { sanitizeBrowserSiteName, sanitizeBrowserTitle } from '@shared/browser/browser-url';
import { persistableBrowserTabUrl } from '@shared/types/app-config';
import { chatFileTabId, type ChatFileTab, type ChatFileTabBrowser } from '../app-chat-file-tabs';
import { allSlots, slotIdsContainingTabId, updateTabsEverywhere, type EditorGridLayout } from './editor-grid-layout';

/**
 * Copy main's committed URL/title/site name onto grid browser tabs (labels + persistence). Returns the same
 * layout object when nothing changed so effects and persistence stay quiet. A URL that would not
 * survive a reload (non-http(s), over-long) keeps the tab's last good URL, or its origin.
 */
export function syncBrowserTabMeta(
  layout: EditorGridLayout,
  meta: ReadonlyMap<string, { url: string; title: string; siteName?: string }>,
): EditorGridLayout {
  let changed = false;
  const next = updateTabsEverywhere(layout, (tabs) => {
    let slotChanged = false;
    const out = tabs.map((tab): ChatFileTab => {
      const live = tab.browser ? meta.get(tab.browser.id) : undefined;
      if (!tab.browser || !live) return tab;
      const title = sanitizeBrowserTitle(live.title);
      const siteName = sanitizeBrowserSiteName(live.siteName);
      const url = persistableBrowserTabUrl(live.url) ?? tab.browser.url;
      if (url === tab.browser.url && title === (tab.browser.title ?? '') && siteName === (tab.browser.siteName ?? '')) return tab;
      slotChanged = true;
      const browser = { ...tab.browser, url };
      if (title) browser.title = title;
      else delete browser.title;
      if (siteName) browser.siteName = siteName;
      else delete browser.siteName;
      return { ...tab, browser };
    });
    if (!slotChanged) return tabs as ChatFileTab[];
    changed = true;
    return out;
  });
  return changed ? next : layout;
}

/** Every browser tab in the grid, in slot order. */
export function browserTabsIn(layout: EditorGridLayout): ChatFileTabBrowser[] {
  const out: ChatFileTabBrowser[] = [];
  for (const slot of allSlots(layout)) {
    for (const tab of slot.tabs) if (tab.browser) out.push(tab.browser);
  }
  return out;
}

/** Ids of every browser tab in the grid. */
export function browserTabIdsIn(layout: EditorGridLayout): Set<string> {
  return new Set(browserTabsIn(layout).map((b) => b.id));
}

/** Insert `tab` into `slotId` right after `afterTabId` (or at the end) without activating it. */
export function insertBackgroundTab(layout: EditorGridLayout, slotId: string, tab: ChatFileTab, afterTabId?: string): EditorGridLayout {
  return {
    ...layout,
    columns: layout.columns.map((c) => ({
      ...c,
      slots: c.slots.map((s) => {
        if (s.id !== slotId) return s;
        const tabs = [...s.tabs];
        const after = afterTabId ? tabs.findIndex((t) => chatFileTabId(t) === afterTabId) : -1;
        tabs.splice(after >= 0 ? after + 1 : tabs.length, 0, tab);
        return { ...s, tabs, activeTabId: s.activeTabId ?? chatFileTabId(tab) };
      }),
    })),
  };
}

/** Slot holding the tab with id `tabId`, if any. */
export function slotIdOfTab(layout: EditorGridLayout, tabId: string): string | null {
  return slotIdsContainingTabId(layout, tabId)[0] ?? null;
}
