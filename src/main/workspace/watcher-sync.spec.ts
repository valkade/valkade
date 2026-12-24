import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  posted: [] as Record<string, unknown>[],
  workspaces: [
    { id: 'a', name: 'Alpha', path: '/a', createdAt: '', pythonInterpreterId: ' dot-venv ' },
    { id: 'b', name: 'Beta', path: '/b', createdAt: '' },
  ],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
vi.mock('../paths', () => ({ getWorkspaceStagingDir: () => '/staging' }));
vi.mock('../state', () => ({ mainState: { sessionWorkspaceContextSync: new Map() } }));
vi.mock('../config/load-save', () => ({ loadConfig: async () => ({ workspaces: mocks.workspaces }) }));
vi.mock('./system-prompt', () => ({
  ensureWorkspaceSystemPrompt: vi.fn(),
  readWorkspaceSystemPromptText: async (root: string) => `Rules of ${root}`,
}));
vi.mock('../python/server', () => ({ ensurePythonReady: async () => undefined }));
vi.mock('../python/http-client', () => ({
  pythonControlFetch: async (_route: string, init: { body: string }) => {
    mocks.posted.push(JSON.parse(init.body) as Record<string, unknown>);
    return { ok: true };
  },
}));

import { syncSessionWorkspace, workspaceSyncBody } from './watcher';

beforeEach(() => {
  mocks.posted = [];
});

it('describes a project to the backend as a session that opens it is told', async () => {
  for (const workspace of mocks.workspaces) {
    await syncSessionWorkspace(`session-${workspace.id}`, workspace.id);
    const { session_id: session, ...body } = mocks.posted.at(-1)!;
    expect(session).toBe(`session-${workspace.id}`);
    expect(await workspaceSyncBody(workspace)).toEqual(body);
  }
  expect(mocks.posted).toMatchObject([
    { workspace_path: '/a', workspace_id: 'a', python_interpreter_id: 'dot-venv', workspace_system_prompt: 'Rules of /a' },
    { workspace_path: '/b', workspace_id: 'b' },
  ]);
});
