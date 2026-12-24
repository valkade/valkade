import type { MainWindowPresence } from '../../shared/types/assistant';

/** Whether the main window is visible, hidden while its agents finish, or gone. */
let presence: MainWindowPresence = 'closed';
const listeners = new Set<(presence: MainWindowPresence) => void>();

export function getMainWindowPresence(): MainWindowPresence {
  return presence;
}

/** Called by the main window's lifecycle code only. */
export function setMainWindowPresence(next: MainWindowPresence): void {
  if (presence === next) {
    return;
  }
  presence = next;
  for (const listener of listeners) {
    listener(next);
  }
}

export function onMainWindowPresenceChange(listener: (presence: MainWindowPresence) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
