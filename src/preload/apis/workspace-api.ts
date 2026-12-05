import type { PreloadIpc } from '../preload-ipc';
import type {
  WorkspaceContextSyncExtras,
  WorkspaceFileWriteOptions,
  EnsureWorkspaceChecksResult,
  EnsureWorkspaceSystemPromptResult,
} from '../../shared';

/** Workspace file tree, Monaco unsaved paths, and Python interpreter IPC. */
export const createWorkspaceApi = (ipcRenderer: PreloadIpc) => ({
  writeWorkspaceFile: (
    workspaceRoot: string,
    relativePath: string,
    content: string,
    options?: WorkspaceFileWriteOptions,
  ) => ipcRenderer.invoke('write-workspace-file', workspaceRoot, relativePath, content, options),
  createWorkspaceFile: (workspaceRoot: string, absoluteParentDir: string, fileName: string) =>
    ipcRenderer.invoke('create-workspace-file', workspaceRoot, absoluteParentDir, fileName),
  createWorkspaceFolder: (workspaceRoot: string, absoluteParentDir: string, folderName: string) =>
    ipcRenderer.invoke('create-workspace-folder', workspaceRoot, absoluteParentDir, folderName),
  deleteWorkspaceEntry: (workspaceRoot: string, absolutePath: string) =>
    ipcRenderer.invoke('delete-workspace-entry', workspaceRoot, absolutePath),
  renameWorkspaceEntry: (workspaceRoot: string, absolutePath: string, newName: string) =>
    ipcRenderer.invoke('rename-workspace-entry', workspaceRoot, absolutePath, newName),
  moveWorkspaceEntry: (workspaceRoot: string, sourceAbsolutePath: string, destParentAbsolutePath: string) =>
    ipcRenderer.invoke('move-workspace-entry', workspaceRoot, sourceAbsolutePath, destParentAbsolutePath),
  importPathsIntoWorkspace: (
    workspaceRoot: string,
    destParentAbsolutePath: string,
    sourceAbsolutePaths: string[],
  ) => ipcRenderer.invoke('import-paths-into-workspace', workspaceRoot, destParentAbsolutePath, sourceAbsolutePaths),
  readWorkspaceFile: (workspaceRoot: string, relativePath: string) =>
    ipcRenderer.invoke('read-workspace-file', workspaceRoot, relativePath),
  readWorkspaceImageBase64: (workspaceRoot: string, relativePath: string) =>
    ipcRenderer.invoke('read-workspace-image-base64', workspaceRoot, relativePath),
  workspaceFileExists: (workspaceRoot: string, relativePath: string) =>
    ipcRenderer.invoke('workspace-file-exists', workspaceRoot, relativePath),
  writeEditorDetachedSnapshot: (content: string) =>
    ipcRenderer.invoke('write-editor-detached-snapshot', content),
  deleteEditorDetachedSnapshot: (absolutePath: string) =>
    ipcRenderer.invoke('delete-editor-detached-snapshot', absolutePath),
  promptSaveEditorFile: (workspaceRoot: string, defaultRelativePath: string, content: string) =>
    ipcRenderer.invoke('prompt-save-editor-file', workspaceRoot, defaultRelativePath, content),
  writeAbsoluteFile: (absolutePath: string, content: string) =>
    ipcRenderer.invoke('write-absolute-file', absolutePath, content),
  readAbsoluteFile: (absolutePath: string) => ipcRenderer.invoke('read-absolute-file', absolutePath),
  openDirectoryDialog: () => ipcRenderer.invoke('open-directory-dialog'),
  openFileDialog: (options?: { filters?: { name: string; extensions: string[] }[] }) =>
    ipcRenderer.invoke('open-file-dialog', options),
  readDirectory: (dirPath: string) => ipcRenderer.invoke('read-directory', dirPath),
  readDirectoryRecursive: (dirPath: string) => ipcRenderer.invoke('read-directory-recursive', dirPath),
  workspacePathIsDirectory: (absolutePath: string) =>
    ipcRenderer.invoke('workspace-path-is-directory', absolutePath) as Promise<boolean>,
  showWorkspacePathInFileManager: (absolutePath: string) =>
    ipcRenderer.invoke('show-workspace-path-in-file-manager', absolutePath) as Promise<{ ok: boolean; error?: string }>,
  setWorkspaceContext: (
    sessionId: string,
    workspacePath: string,
    workspaceContext: string,
    extras?: WorkspaceContextSyncExtras,
  ) => ipcRenderer.invoke('set-workspace-context', sessionId, workspacePath, workspaceContext, extras),
  listPythonInterpreters: (sessionId: string) => ipcRenderer.invoke('list-python-interpreters', sessionId),
  applyWorkspacePythonInterpreter: (payload: {
    workspaceId: string;
    sessionId: string;
    interpreterId: string;
  }) => ipcRenderer.invoke('apply-workspace-python-interpreter', payload),
  ensureWorkspaceSystemPrompt: (
    workspaceId: string,
    sessionId?: string | null,
  ): Promise<EnsureWorkspaceSystemPromptResult> =>
    ipcRenderer.invoke('ensure-workspace-system-prompt', workspaceId, sessionId),
  ensureWorkspaceChecks: (workspaceId: string): Promise<EnsureWorkspaceChecksResult> =>
    ipcRenderer.invoke('ensure-workspace-checks', workspaceId),
  getWorkspaces: () => ipcRenderer.invoke('get-workspaces'),
  addWorkspace: (name: string, p: string, options?: { trusted?: boolean }) =>
    ipcRenderer.invoke('add-workspace', name, p, options),
  setWorkspaceTrusted: (id: string, trusted: boolean) => ipcRenderer.invoke('set-workspace-trusted', id, trusted),
  removeWorkspace: (id: string) => ipcRenderer.invoke('remove-workspace', id),
  getWorkspaceMonacoUnsavedPaths: () => ipcRenderer.invoke('get-workspace-monaco-unsaved-paths'),
  setCurrentWorkspace: (id: string | null) => ipcRenderer.invoke('set-current-workspace', id),
  setWorkspaceFavorite: (id: string, favorite: boolean) =>
    ipcRenderer.invoke('set-workspace-favorite', id, favorite),
  reorderWorkspaceFavorites: (orderedIds: string[]) =>
    ipcRenderer.invoke('reorder-workspace-favorites', orderedIds),
  reportWorkspaceMonacoUnsavedPaths: (paths: string[]) => ipcRenderer.send('workspace-monaco-unsaved-paths', paths),
  getCurrentWorkspace: () => ipcRenderer.invoke('get-current-workspace'),
  onWorkspaceChanged: (callback: (event: unknown, workspaceId: string | null) => void) =>
    ipcRenderer.on('workspace-changed', callback),
  onWorkspaceFilesChanged: (callback: (event: unknown, data: unknown) => void) =>
    ipcRenderer.on('workspace-files-changed', callback),
  onOpenWorkspace: (callback: (event: unknown, p: string) => void) => ipcRenderer.on('open-workspace', callback),
  workspacePtySpawn: (workspaceRoot: string, cwd: string, cols: number, rows: number) =>
    ipcRenderer.invoke('workspace-pty-spawn', workspaceRoot, cwd, cols, rows),
  workspacePtyWrite: (sessionId: string, data: string) => {
    ipcRenderer.send('workspace-pty-write', sessionId, data);
  },
  workspacePtyResize: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.invoke('workspace-pty-resize', sessionId, cols, rows),
  workspacePtyKill: (sessionId: string) => ipcRenderer.invoke('workspace-pty-kill', sessionId),
  workspacePtyKillAll: () => ipcRenderer.invoke('workspace-pty-kill-all'),
  onWorkspacePtyData: (
    callback: (event: unknown, data: { sessionId: string; data: string }) => void,
  ) => ipcRenderer.on('workspace-pty-data', callback),
  onWorkspacePtyExit: (
    callback: (
      event: unknown,
      data: { sessionId: string; exitCode: number; signal: number | null },
    ) => void,
  ) => ipcRenderer.on('workspace-pty-exit', callback),
  onWorkspacePtyCwd: (
    callback: (event: unknown, data: { sessionId: string; cwd: string }) => void,
  ) => ipcRenderer.on('workspace-pty-cwd', callback),
  // Claude terminals: Claude Code commands running in dock tabs (output and input use the PTY channels above).
  claudeTtyList: () => ipcRenderer.invoke('claude-tty-list'),
  claudeTtyReplay: (sessionId: string) => ipcRenderer.invoke('claude-tty-replay', sessionId),
  claudeTtyMarkVisible: (sessionId: string) => ipcRenderer.invoke('claude-tty-mark-visible', sessionId),
  claudeTtyForget: (sessionId: string) => ipcRenderer.invoke('claude-tty-forget', sessionId),
  claudeTtyKill: (sessionId: string) => ipcRenderer.invoke('claude-tty-kill', sessionId),
  onClaudeTtyState: (callback: (event: unknown, data: unknown) => void) => ipcRenderer.on('claude-tty-state', callback),
});
