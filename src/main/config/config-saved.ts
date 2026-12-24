const listeners = new Set<() => void>();

/** Called after config.json was written, whoever wrote it. Read the config again to see what changed. */
export function onConfigSaved(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyConfigSaved(): void {
  for (const listener of listeners) {
    listener();
  }
}
