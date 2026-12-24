import { mainState } from '../../state';
import type { RendererSend } from './chat-stream-payload';

/**
 * The renderer that sent each conversation's latest chat turn. Events that are not replies to a
 * stream (a sub-agent's, which can outlive the turn that spawned it) go to that renderer only, as
 * the stream's own replies do: with the dev browser bridge the app window and a bridge tab both run
 * a renderer, and both acting on one event would start two turns or save a transcript twice.
 */
const renderers = new Map<string, RendererSend>();

/** `conversationId` is the conversation whose renderer got the event (a parent's, for its sub-agents). */
export type ConversationEventListener = (conversationId: string, channel: string, args: readonly unknown[]) => void;

const eventListeners = new Set<ConversationEventListener>();

/** Watch what every conversation's renderer is sent (main keeps the assistant's work log this way). */
export function onConversationEvent(listener: ConversationEventListener): () => void {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

function observed(conversationId: string, send: RendererSend): RendererSend {
  return (channel, ...args) => {
    send(channel, ...args);
    for (const listener of eventListeners) {
      try {
        listener(conversationId, channel, args);
      } catch (err) {
        // A watcher must never cost the renderer the rest of its stream.
        console.error('[Chat] conversation event listener failed:', err);
      }
    }
  };
}

/** The main window's renderer (the bridge mirrors these sends to its tabs). */
export function sendToMainWindow(channel: string, ...args: unknown[]): void {
  const win = mainState.mainWindow;
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, ...args);
  }
}

/** Main-frame page loads per renderer, counted from the first turn it sent. */
const pageLoads = new WeakMap<Electron.WebContents, number>();

function pageLoadCount(wc: Electron.WebContents): number {
  if (!pageLoads.has(wc)) {
    pageLoads.set(wc, 0);
    wc.on('did-navigate', () => pageLoads.set(wc, (pageLoads.get(wc) ?? 0) + 1));
  }
  return pageLoads.get(wc) ?? 0;
}

/**
 * `event.reply` while the page that sent the turn is still loaded. After a reload `event.reply`
 * is silently dropped (the frame object survives, so it cannot tell), so the renderer's current
 * page gets `webContents.send` instead; it rejoins the turn when it opens the conversation. Once
 * the renderer is gone, the main window.
 */
export function replyToTurnRenderer(event: Electron.IpcMainEvent): RendererSend {
  const wc = event.sender;
  const loadAtTurnStart = wc && !wc.isDestroyed() ? pageLoadCount(wc) : 0;
  return (channel, ...args) => {
    if (!wc || wc.isDestroyed()) {
      sendToMainWindow(channel, ...args);
      return;
    }
    if (pageLoadCount(wc) !== loadAtTurnStart) {
      wc.send(channel, ...args);
      return;
    }
    try {
      event.reply(channel, ...args);
    } catch {
      wc.send(channel, ...args);
    }
  };
}

/** Remember the renderer of a chat turn (called for every `message` IPC); returns its send. */
export function rememberConversationRenderer(conversationId: string, event: Electron.IpcMainEvent): RendererSend {
  return registerConversationRenderer(conversationId, replyToTurnRenderer(event));
}

/** Deliver a conversation's events to `send`: a window's renderer, or main itself for the assistant. */
export function registerConversationRenderer(conversationId: string, send: RendererSend): RendererSend {
  const watched = observed(conversationId, send);
  renderers.set(conversationId, watched);
  return watched;
}

/** Where to deliver events about `conversationId`: its last turn's renderer, else the main window. */
export function conversationRenderer(conversationId: string): RendererSend {
  return renderers.get(conversationId) ?? observed(conversationId, sendToMainWindow);
}

export function forgetConversationRenderer(conversationId: string): void {
  renderers.delete(conversationId);
}
