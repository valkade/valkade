import path = require('path');
const syncFs = require('fs');
import type {
  ConversationFile,
  Workspace,
  WorkspaceFilesChangedPayload,
} from '../../shared';
import {
  WORKSPACE_CHANGE_HISTORY_LIMIT,
  WORKSPACE_CONTEXT_IGNORED_NAMES,
  WORKSPACE_CONTEXT_IGNORED_SUFFIXES,
  WORKSPACE_WATCH_DEBOUNCE_MS,
} from '../constants';
import { getWorkspaceStagingDir } from '../paths';
import { mainState } from '../state';
import { loadConfig } from '../config/load-save';
import { syncWorkspaceContextToPython, workspaceContextBody } from '../python/workspace-sync';
import { ensureWorkspaceSystemPrompt } from './system-prompt';
import { pushWorkspaceFilesChangedToRenderer } from './emit-files-changed';
import {
  isAlwaysIgnoredWorkspaceEntry,
  isAtomicWriteTempPath,
  loadWorkspaceIgnoreRules,
  normalizeContextPath,
  shouldIgnoreWorkspaceEntry,
} from './ignore-rules';
import { batchedChangeKind, type WorkspaceWatcherState } from './watcher-state';
import type { WorkspaceChangeKind, WorkspaceContextSyncExtras } from '../../shared';

export type { WorkspaceWatcherState };

type WatchSource = 'workspace' | 'staging';

/** Optional confirmation flag on workspaceTools (future settings UI); defaults false. */
function readExposeAllConfirmedFromConfig(config: import('../../shared').AppConfig): boolean {
  const wt = config.workspaceTools as { exposeAllConfirmed?: unknown };
  return wt.exposeAllConfirmed === true;
}

/** Effective expose-all requires both the config toggle and an explicit confirmation. */
function resolveExposeAllWorkspaceFiles(config: import('../../shared').AppConfig): {
  exposeAllWorkspaceFiles: boolean;
  exposeAllConfirmed: boolean;
} {
  const exposeAllRequested = !!(config.workspaceTools.exposeAllWorkspaceFiles ?? false);
  const exposeAllConfirmed = readExposeAllConfirmedFromConfig(config);
  return {
    exposeAllWorkspaceFiles: exposeAllRequested && exposeAllConfirmed,
    exposeAllConfirmed,
  };
}

export function clearWorkspaceWatcher(): void {
  const w = mainState.activeWorkspaceWatcher;
  if (!w) return;
  if (w.debounceTimer) {
    clearTimeout(w.debounceTimer);
  }
  for (const watcher of w.watchers) {
    watcher.close();
  }
  mainState.activeWorkspaceWatcher = null;
}

function isRootGitignoreWatchPath(relativePath: string): boolean {
  const n = normalizeContextPath(relativePath)
    .replace(/^[/\\]+/, '')
    .replace(/^\.\/+/, '');
  const segments = n.split('/').filter((s) => s && s !== '.');
  return segments.length === 1 && segments[0] === '.gitignore';
}

async function syncWatchedWorkspaceTree(
  watcherState: WorkspaceWatcherState,
  changePayload?: WorkspaceFilesChangedPayload,
): Promise<void> {
  const syncVersion = ++watcherState.syncVersion;
  const changedAt = new Date().toISOString();

  try {
    if (changePayload?.paths.some((p) => !p.startsWith('[staging] ') && isRootGitignoreWatchPath(p))) {
      watcherState.ignoreRules = await loadWorkspaceIgnoreRules(watcherState.workspacePath);
    }

    if (mainState.activeWorkspaceWatcher !== watcherState || watcherState.syncVersion !== syncVersion) {
      return;
    }

    watcherState.lastSyncedAt = changedAt;

    if (changePayload && (changePayload.paths.length > 0 || changePayload.kinds.length > 0)) {
      watcherState.recentChanges.unshift({
        changedAt,
        paths: [...changePayload.paths],
        kinds: [...changePayload.kinds],
      });
      watcherState.recentChanges = watcherState.recentChanges.slice(0, WORKSPACE_CHANGE_HISTORY_LIMIT);
    }

    if (
      mainState.activeConversationId &&
      mainState.activeConversationWorkspaceId === watcherState.workspaceId
    ) {
      try {
        const contextChanges =
          changePayload && (changePayload.paths.length > 0 || changePayload.kinds.length > 0)
            ? filterChangePayloadForContextSync(
                watcherState.workspacePath,
                changePayload,
                watcherState.ignoreRules,
                watcherState.exposeAllWorkspaceFiles,
              )
            : { paths: [] as string[], kinds: [] as WorkspaceChangeKind[] };
        const cfg = await loadConfig();
        const wsRec = cfg.workspaces.find((w) => w.id === watcherState.workspaceId);
        const pyId = (wsRec?.pythonInterpreterId ?? '').trim();
        await syncWorkspaceContextToPython(
          mainState.activeConversationId,
          watcherState.workspacePath,
          '',
          workspaceContextSyncExtras(
            mainState.activeConversationId,
            watcherState.workspaceId,
            watcherState.workspacePath,
            {
              workspaceFileChanges:
                contextChanges.paths.length > 0 || contextChanges.kinds.length > 0
                  ? { paths: contextChanges.paths, kinds: contextChanges.kinds }
                  : undefined,
              ...(pyId ? { pythonInterpreterId: pyId } : {}),
            },
          ),
        );
      } catch (err) {
        console.error('Failed to sync watched workspace context:', err);
      }
    }

  } catch (err) {
    console.error('Failed to sync watched workspace state:', err);
  }
}

function queueWorkspaceWatcherSync(watcherState: WorkspaceWatcherState): void {
  if (watcherState.debounceTimer) {
    clearTimeout(watcherState.debounceTimer);
  }

  watcherState.debounceTimer = setTimeout(() => {
    watcherState.debounceTimer = null;
    const paths = Array.from(watcherState.pendingChanges.keys()).sort();
    const kinds = paths.map((p) => watcherState.pendingChanges.get(p) ?? 'unknown');
    watcherState.pendingChanges.clear();
    const changePayload: WorkspaceFilesChangedPayload = {
      workspaceId: watcherState.workspaceId,
      workspacePath: watcherState.workspacePath,
      paths,
      kinds,
    };
    // Sidebar refresh must not wait on (or be dropped by) LLM context rebuild during heavy builds.
    pushWorkspaceFilesChangedToRenderer(changePayload);
    void syncWatchedWorkspaceTree(watcherState, changePayload);
  }, WORKSPACE_WATCH_DEBOUNCE_MS);
}

function resolveWatchChangeKind(
  eventType: string,
  watchRootPath: string,
  relativePath: string,
): WorkspaceChangeKind {
  if (eventType === 'change') {
    return 'updated';
  }
  if (eventType !== 'rename') {
    return 'unknown';
  }

  const normalizedRelative = relativePath ? normalizeContextPath(relativePath) : '';
  if (!normalizedRelative || normalizedRelative === '.') {
    return 'unknown';
  }

  const fullPath = path.join(normalizeContextPath(watchRootPath), normalizedRelative);
  try {
    syncFs.accessSync(fullPath);
    return 'created';
  } catch {
    return 'deleted';
  }
}

function formatWatchedPath(source: WatchSource, relativePath: string): string {
  const normalizedRelativePath = relativePath ? normalizeContextPath(relativePath) : '.';
  return source === 'staging' ? `[staging] ${normalizedRelativePath}` : normalizedRelativePath;
}

/** Whether a path belongs in the LLM workspace context tree (not the sidebar file tree). */
export function shouldIncludeWorkspacePathInContextSync(
  workspacePath: string,
  relativePath: string,
  ignoreRules: string[],
  exposeAllWorkspaceFiles: boolean,
): boolean {
  const normalizedRelativePath = normalizeContextPath(relativePath).replace(/^\/+/, '');
  if (!normalizedRelativePath || normalizedRelativePath === '.') {
    return true;
  }

  const pathSegments = normalizedRelativePath.split('/').filter(Boolean);
  const entryName = pathSegments[pathSegments.length - 1] ?? '';

  // Secrets denylist: deny even when exposeAll is on.
  if (isAlwaysIgnoredWorkspaceEntry(entryName, normalizedRelativePath)) {
    return false;
  }

  if (exposeAllWorkspaceFiles) {
    return true;
  }

  // Every level, as the tree builder prunes a folder and never lists what is under it.
  const normalizedWorkspacePath = normalizeContextPath(workspacePath);
  return pathSegments.every((name, index) => {
    if (WORKSPACE_CONTEXT_IGNORED_NAMES.has(name) || WORKSPACE_CONTEXT_IGNORED_SUFFIXES.some((s) => name.endsWith(s))) {
      return false;
    }
    const rootRelativePath = path.relative(
      normalizedWorkspacePath,
      path.join(normalizedWorkspacePath, ...pathSegments.slice(0, index + 1)),
    );
    return !shouldIgnoreWorkspaceEntry(name, rootRelativePath, ignoreRules, exposeAllWorkspaceFiles);
  });
}

function filterChangePayloadForContextSync(
  workspacePath: string,
  payload: WorkspaceFilesChangedPayload,
  ignoreRules: string[],
  exposeAllWorkspaceFiles: boolean,
): { paths: string[]; kinds: WorkspaceChangeKind[] } {
  const paths: string[] = [];
  const kinds: WorkspaceChangeKind[] = [];
  for (let i = 0; i < payload.paths.length; i++) {
    const p = payload.paths[i] ?? '';
    if (p.startsWith('[staging] ')) {
      paths.push(p);
      kinds.push(payload.kinds[i] ?? 'unknown');
      continue;
    }
    if (shouldIncludeWorkspacePathInContextSync(workspacePath, p, ignoreRules, exposeAllWorkspaceFiles)) {
      paths.push(p);
      kinds.push(payload.kinds[i] ?? 'unknown');
    }
  }
  return { paths, kinds };
}

function createDirectoryWatcher(
  watcherState: WorkspaceWatcherState,
  rootPath: string,
  source: WatchSource,
): import('fs').FSWatcher {
  return syncFs.watch(
    rootPath,
    { recursive: true },
    (eventType: string, filename: string | Buffer | undefined) => {
      const aw = mainState.activeWorkspaceWatcher;
      if (!aw || aw !== watcherState) {
        return;
      }

      const relativePath = filename ? filename.toString() : '';
      if (isAtomicWriteTempPath(relativePath)) {
        return;
      }
      const changeKind = resolveWatchChangeKind(eventType, rootPath, relativePath);
      const watchedPath = formatWatchedPath(source, relativePath);
      aw.pendingChanges.set(watchedPath, batchedChangeKind(aw.pendingChanges.get(watchedPath), changeKind));
      queueWorkspaceWatcherSync(aw);
    },
  );
}

/** Rebuild workspace tree context when Settings → Tools changes file visibility. */
export async function applyWorkspaceExposeAllFromConfig(config: import('../../shared').AppConfig): Promise<void> {
  const aw = mainState.activeWorkspaceWatcher;
  if (!aw) {
    return;
  }
  const { exposeAllWorkspaceFiles: exposeAll, exposeAllConfirmed } = resolveExposeAllWorkspaceFiles(config);
  aw.exposeAllConfirmed = exposeAllConfirmed;
  // Confirmation required before clearing ignore filters; denylist still applies via shouldIgnore.
  if (aw.exposeAllWorkspaceFiles === exposeAll) {
    return;
  }
  aw.exposeAllWorkspaceFiles = exposeAll;
  if (!exposeAll) {
    try {
      aw.ignoreRules = await loadWorkspaceIgnoreRules(aw.workspacePath);
    } catch {
      aw.ignoreRules = [];
    }
  } else {
    // exposeAll + confirmed: drop gitignore/builtin filters, but always-ignored denylist remains.
    aw.ignoreRules = [];
  }
  void syncWatchedWorkspaceTree(aw);
}

export async function startWorkspaceWatcher(workspace: Workspace): Promise<void> {
  clearWorkspaceWatcher();

  await ensureWorkspaceSystemPrompt(workspace.path, workspace.id).catch((err) => {
    console.warn('[system-prompt] Failed to seed workspace system prompt:', err);
  });

  const stagingPath = getWorkspaceStagingDir();
  syncFs.mkdirSync(stagingPath, { recursive: true });

  const config = await loadConfig();
  const { exposeAllWorkspaceFiles, exposeAllConfirmed } = resolveExposeAllWorkspaceFiles(config);

  let ignoreRules: string[];
  try {
    ignoreRules = exposeAllWorkspaceFiles ? [] : await loadWorkspaceIgnoreRules(workspace.path);
  } catch {
    ignoreRules = [];
  }

  try {
    const watcherState: WorkspaceWatcherState = {
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      stagingPath,
      ignoreRules,
      exposeAllWorkspaceFiles,
      exposeAllConfirmed,
      watchers: [],
      debounceTimer: null,
      pendingChanges: new Map(),
      syncVersion: 0,
      lastSyncedAt: null,
      recentChanges: [],
    };

    const workspaceWatcher = createDirectoryWatcher(watcherState, workspace.path, 'workspace');
    workspaceWatcher.on('error', (err: Error) => {
      console.error('Workspace watcher error:', err);
    });

    const stagingWatcher = createDirectoryWatcher(watcherState, stagingPath, 'staging');
    stagingWatcher.on('error', (err: Error) => {
      console.error('Workspace staging watcher error:', err);
    });

    watcherState.watchers = [workspaceWatcher, stagingWatcher];
    mainState.activeWorkspaceWatcher = watcherState;

    void syncWatchedWorkspaceTree(mainState.activeWorkspaceWatcher);
  } catch (err) {
    console.error('Failed to start workspace watcher:', err);
    mainState.activeWorkspaceWatcher = null;
  }
}

/** (Re)attach watcher when the current workspace changes; no-op if path unchanged. */
export async function refreshWorkspaceWatcherForCurrentConfig(config?: import('../../shared').AppConfig): Promise<void> {
  const resolvedConfig = config ?? (await loadConfig());
  const workspace = resolvedConfig.currentWorkspaceId
    ? resolvedConfig.workspaces.find((item) => item.id === resolvedConfig.currentWorkspaceId) ?? null
    : null;

  if (!workspace) {
    clearWorkspaceWatcher();
    return;
  }

  const aw = mainState.activeWorkspaceWatcher;
  if (aw && aw.workspaceId === workspace.id && aw.workspacePath === workspace.path) {
    return;
  }

  await startWorkspaceWatcher(workspace);
}

/** After load/new conversation, push tree + state summary to Python for the active session. */
function workspaceContextSyncExtras(
  sessionId: string,
  workspaceId: string,
  workspacePath: string,
  partial?: Omit<WorkspaceContextSyncExtras, 'skipEnvBootstrap'>,
): WorkspaceContextSyncExtras {
  const prev = mainState.sessionWorkspaceContextSync.get(sessionId);
  const sameWorkspace =
    prev !== undefined &&
    prev.workspaceId === workspaceId &&
    prev.workspacePath === workspacePath;
  mainState.sessionWorkspaceContextSync.set(sessionId, { workspaceId, workspacePath });
  return {
    ...partial,
    workspaceId,
    ...(sameWorkspace ? { skipEnvBootstrap: true } : {}),
  };
}

export async function syncConversationWorkspaceContext(conv: ConversationFile): Promise<void> {
  mainState.activeConversationWorkspaceId = conv.workspaceId;
  await syncSessionWorkspace(conv.id, conv.workspaceId);
}

function interpreterOf(workspace: Workspace): Pick<WorkspaceContextSyncExtras, 'pythonInterpreterId'> {
  const pyId = (workspace.pythonInterpreterId ?? '').trim();
  return pyId ? { pythonInterpreterId: pyId } : {};
}

/** What {@link syncSessionWorkspace} posts for a session Python opens in `workspace` by itself. */
export function workspaceSyncBody(workspace: Workspace): Promise<Record<string, unknown>> {
  return workspaceContextBody(workspace.path, '', { workspaceId: workspace.id, ...interpreterOf(workspace) });
}

/**
 * Point one Python session at a workspace (none when it is null or unknown). Unlike
 * {@link syncConversationWorkspaceContext} it leaves the main window's active workspace alone.
 */
export async function syncSessionWorkspace(sessionId: string, workspaceId: string | null): Promise<void> {
  if (workspaceId) {
    const config = await loadConfig();
    const workspace = config.workspaces.find((item) => item.id === workspaceId);
    if (workspace) {
      await syncWorkspaceContextToPython(
        sessionId,
        workspace.path,
        '',
        workspaceContextSyncExtras(sessionId, workspace.id, workspace.path, interpreterOf(workspace)),
      );
      return;
    }
  }

  mainState.sessionWorkspaceContextSync.delete(sessionId);
  await syncWorkspaceContextToPython(sessionId, '', '');
}
