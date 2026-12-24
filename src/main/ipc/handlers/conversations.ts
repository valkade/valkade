import { ipcMain } from 'electron';
import { assertTrustedMainRenderer, assertTrustedMainRendererOrThrow } from '../assert-trusted-renderer';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import {
  ASSISTANT_CONVERSATION_ID,
  findLlmModelLocation,
  normalizeConversationComposer,
  type ConversationFile,
} from '../../../shared';
import { endBrowserAgentSession } from '../../browser';
import { clearClaudeCliConversationState, suggestClaudeCliConversationTitle } from '../../claude-cli-runner';
import { loadConfig } from '../../config/load-save';
import { FIRST_THEME_ID } from '../../constants';
import { forgetEngineState, notePythonHas } from '../../engine-handoff';
import { mainState } from '../../state';
import {
  getMainWindowView,
  noteMainWindowConversationsChanged,
  noteMainWindowView,
  parseMainWindowComposer,
} from '../../main-window-view';
import { ensurePythonReady } from '../../python/server';
import { pythonControlFetch } from '../../python/http-client';
import { getWorkspaceConversationsDir } from '../../paths';
import { syncConversationWorkspaceContext } from '../../workspace/watcher';
import {
  deleteConversationById,
  getConversationById,
  getConversationMetas,
  listChildConversationIds,
  markConversationsDeleted,
  updateAutoConversationTitle,
  updateConversationComposer,
  updateConversationTheme,
  updateConversationTitleAndLock,
  upsertConversation,
} from '../../conversations-db';
import { keptCheckpointContextTokens, pythonHistoryFromMessages } from '../../python-history';
import { abortChatStream, hasActiveChatStream } from './chat-stream-state';
import { forgetConversationRenderer } from './conversation-renderers';

function assistantMessageCount(messages: ConversationFile['messages']): number {
  return messages.filter((m) => m.role === 'assistant').length;
}

/** Keep in sync with `valkade_backend.conversation_title_cadence.should_refresh_auto_title`. */
function shouldRunAutoTitle(assistantCount: number): boolean {
  return assistantCount === 1 || (assistantCount > 0 && assistantCount % 25 === 0);
}

function effectiveWorkspaceId(workspaceId?: string | null): string | null {
  return typeof workspaceId === 'string' && workspaceId.length > 0 ? workspaceId : null;
}

/**
 * Conversation persistence (SQLite), Python session sync (`/load`), and theme tweaks.
 */
export function registerConversationsIpc(): void {
  ipcMain.handle('get-conversations', async (event, workspaceId?: string | null) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return [];
    }
    const ws = effectiveWorkspaceId(workspaceId);
    if (ws) {
      await fs.mkdir(getWorkspaceConversationsDir(ws), { recursive: true });
    }
    return getConversationMetas(ws);
  });

  ipcMain.handle('read-conversation-from-disk', async (event, id: string, _workspaceId?: string | null) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      throw new Error('Untrusted IPC sender');
    }
    const conv = getConversationById(id);
    if (!conv) {
      throw new Error('Conversation not found');
    }
    return conv;
  });

  ipcMain.handle(
    'load-conversation',
    async (
      event,
      id: string,
      _workspaceId?: string | null,
      options?: { skipPythonResync?: boolean },
    ) => {
      try {
        assertTrustedMainRenderer(event);
      } catch {
        throw new Error('Untrusted IPC sender');
      }
      // `/load` stops a running turn. Another window (or a bridge tab) opening a conversation
      // that is streaming does not know about that stream, so the check lives here.
      const skipPythonResync = Boolean(options?.skipPythonResync) || hasActiveChatStream(id);
      const conv = getConversationById(id);
      if (!conv) {
        throw new Error('Conversation not found');
      }
      if (conv.parentConversationId) {
        // A sub-agent conversation is only viewed. Its parent stays the active conversation, so
        // workspace and prompt syncs keep going to the session that can still take a turn, and
        // Python (which owns the sub-agent's live session) is not resynced.
        noteMainWindowView(event, { workspaceId: conv.workspaceId ?? null, conversationId: id });
        return conv;
      }

      mainState.activeConversationId = id;
      noteMainWindowView(event, { workspaceId: conv.workspaceId ?? null, conversationId: id });
      const sw = mainState.settingsWindow;
      if (sw && !sw.isDestroyed()) {
        sw.webContents.send('active-conversation-changed', id);
      }

      if (!skipPythonResync) {
        try {
          await syncConversationWorkspaceContext(conv);
        } catch (err) {
          console.error('Failed to sync workspace context:', err);
        }
      }

      if (!skipPythonResync) {
        try {
          await ensurePythonReady();
          const res = await pythonControlFetch('/load', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // The transcript is unchanged since its last turn (a restore goes through its own
            // resync), so Python keeps a checkpoint that still matches it, or how it begins: the
            // model gets the turns' tool calls and results back, not only the text.
            body: JSON.stringify({
              session_id: id,
              messages: pythonHistoryFromMessages(conv.messages),
              keep_matching_checkpoint: true,
            }),
          });
          if (res.ok) {
            notePythonHas(id, conv.messages);
          }
          const contextTokens = res.ok ? keptCheckpointContextTokens(await res.json()) : 0;
          if (contextTokens > 0) {
            conv.contextTokens = contextTokens;
          }
        } catch (err) {
          console.error('Failed to sync history with Python:', err);
        }
      }

      return conv;
    },
  );

  ipcMain.handle('save-conversation', async (event, conv: ConversationFile) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return;
    }
    if (conv.id === ASSISTANT_CONVERSATION_ID) {
      // Main writes the assistant's conversation itself.
      return;
    }
    if (conv.workspaceId) {
      await fs.mkdir(getWorkspaceConversationsDir(conv.workspaceId), { recursive: true });
    }
    upsertConversation(conv);
    noteMainWindowConversationsChanged(event);
  });

  ipcMain.handle('delete-conversation', async (event, id: string, _workspaceId?: string | null) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return;
    }
    if (id === ASSISTANT_CONVERSATION_ID) {
      return;
    }
    // Its sub-agent conversations go with it. Tombstone first so a save or a sub-agent row the
    // stream is still finishing cannot bring any of them back.
    const ids = [id, ...listChildConversationIds(id)];
    markConversationsDeleted(ids);
    if (hasActiveChatStream(id)) {
      await abortChatStream(id);
    }
    for (const sessionId of ids) {
      try {
        await ensurePythonReady();
        await pythonControlFetch('/dispose', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: sessionId }),
        });
      } catch (err) {
        console.error('Failed to dispose Python session:', err);
      }
    }
    deleteConversationById(id);
    for (const deletedId of ids) {
      forgetConversationRenderer(deletedId);
      forgetEngineState(deletedId);
      clearClaudeCliConversationState(deletedId);
      endBrowserAgentSession(deletedId);
    }
    noteMainWindowConversationsChanged(event);
  });

  ipcMain.handle('rename-conversation', async (event, id: string, title: string, _workspaceId?: string | null) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return;
    }
    console.log('[Main] rename-conversation called:', { id, title, workspaceId: _workspaceId });
    const updatedAt = new Date().toISOString();
    updateConversationTitleAndLock(id, title, updatedAt);
    console.log('[Main] Rename successful (SQLite)');
    noteMainWindowConversationsChanged(event);
  });

  ipcMain.handle('maybe-auto-title-conversation', async (event, id: string) => {
    try {
      assertTrustedMainRendererOrThrow(event);
    } catch {
      return { ok: false as const, reason: 'fetch_failed' as const };
    }
    const conv = getConversationById(id);
    if (!conv) {
      return { ok: false as const, reason: 'not_found' as const };
    }
    if (conv.customTitle || conv.parentConversationId) {
      // Sub-agent conversations keep the name the main agent gave them.
      return { ok: false as const, reason: 'locked' as const };
    }
    const n = assistantMessageCount(conv.messages);
    if (!shouldRunAutoTitle(n)) {
      return { ok: false as const, reason: 'not_due' as const };
    }
    try {
      let rawTitle = '';
      let appConfig: Awaited<ReturnType<typeof loadConfig>> | null = null;
      try {
        appConfig = await loadConfig();
      } catch {
        appConfig = null;
      }
      const targetModelId = conv.composer?.modelId || appConfig?.activeLlmModelId || '';
      const targetLoc =
        appConfig && targetModelId ? findLlmModelLocation(appConfig.llmProviders, targetModelId) : null;

      if (targetLoc?.provider.provider === 'claude-cli') {
        rawTitle = await suggestClaudeCliConversationTitle({
          messages: conv.messages,
          provider: targetLoc.provider,
          modelOverride: conv.composer?.claudeModel,
        });
      } else {
        const res = await pythonControlFetch('/conversation/suggest-title', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: id }),
        });
        if (!res.ok) {
          console.error('[Main] maybe-auto-title: Python returned', res.status);
          return { ok: false as const, reason: 'python_error' as const };
        }
        const data = (await res.json()) as { title?: string };
        rawTitle = data.title ?? '';
      }

      const raw = rawTitle.trim().replace(/\s+/g, ' ');
      const safe = raw.replace(/[\r\n]+/g, ' ').slice(0, 120);
      if (!safe) {
        return { ok: false as const, reason: 'empty_title' as const };
      }
      const updatedAt = new Date().toISOString();
      const changed = updateAutoConversationTitle(id, safe, updatedAt);
      if (!changed) {
        return { ok: false as const, reason: 'locked' as const };
      }
      noteMainWindowConversationsChanged(event);
      return { ok: true as const, title: safe, updatedAt };
    } catch (err) {
      console.error('[Main] maybe-auto-title failed:', err);
      return { ok: false as const, reason: 'fetch_failed' as const };
    }
  });

  ipcMain.handle('new-conversation', async (event, workspaceId: string | null, rawComposer?: unknown) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      throw new Error('Untrusted IPC sender');
    }
    const id = randomUUID();
    mainState.activeConversationId = id;
    mainState.activeConversationWorkspaceId = workspaceId;

    const settingsWin = mainState.settingsWindow;
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.webContents.send('active-conversation-changed', id);
    }

    const now = new Date().toISOString();
    const conv: ConversationFile = {
      id,
      title: 'New Conversation',
      createdAt: now,
      updatedAt: now,
      messages: [],
      workspaceId,
      themeId: FIRST_THEME_ID,
      customTitle: false,
    };
    // What the composer starts as (the renderer carries over the mode, Auto Run and thinking).
    const composer = normalizeConversationComposer(rawComposer);
    if (composer) {
      conv.composer = composer;
    }

    if (workspaceId) {
      await fs.mkdir(getWorkspaceConversationsDir(workspaceId), { recursive: true });
    }
    upsertConversation(conv);
    // After the row exists, so a joined bridge tab that relists finds it.
    noteMainWindowView(event, { workspaceId, conversationId: id }, { conversationsChanged: true });

    // Persist first and return so the renderer spinner is not gated on Python.
    // After managed llama-server starts, the sidecar can sit on control routes until
    // undici's 60s headers timeout (`Failed to clear Python history` / New Conversation
    // overlay never clears). Skip POST /clear: this id is new (`get_session` creates an
    // empty session), and a late /clear can race the first chat turn and wipe it.
    void syncConversationWorkspaceContext(conv).catch((err) => {
      console.error('Failed to sync workspace context for new conversation:', err);
    });

    return conv;
  });

  ipcMain.handle('set-conversation-theme', async (event, id: string, themeId: string) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return;
    }
    try {
      updateConversationTheme(id, themeId, new Date().toISOString());
    } catch (err) {
      console.error('Failed to update conversation theme:', err);
    }
  });

  ipcMain.handle('update-conversation-composer', async (event, id: unknown, rawComposer: unknown) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return false;
    }
    const composer = normalizeConversationComposer(rawComposer);
    if (typeof id !== 'string' || !id || !composer) {
      return false;
    }
    try {
      return updateConversationComposer(id, composer);
    } catch (err) {
      console.error('Failed to store the conversation composer:', err);
      return false;
    }
  });

  ipcMain.handle('get-active-conversation-id', async (event) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return null;
    }
    return mainState.activeConversationId;
  });

  ipcMain.on('note-main-window-composer', (event, raw: unknown) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return;
    }
    const composer = parseMainWindowComposer(raw);
    if (composer) {
      noteMainWindowView(event, { composer });
    }
  });

  ipcMain.handle('get-main-window-view', (event) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return null;
    }
    return getMainWindowView();
  });
}
