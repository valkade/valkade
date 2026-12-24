import { sortRecentWorkspaces, type AppConfig, type Workspace } from '../../shared';

type ProjectConfig = Pick<AppConfig, 'workspaces' | 'currentWorkspaceId'>;

/**
 * The project turns run in. `chosen` is the stored choice: null when there never was one, '' when
 * the user chose no project. One that was removed since counts as never chosen.
 */
export function resolveProject(config: ProjectConfig, chosen: string | null): Workspace | null {
  if (chosen === '') {
    return null;
  }
  const byId = (id: string | null | undefined): Workspace | undefined =>
    id ? config.workspaces.find((w) => w.id === id) : undefined;
  return byId(chosen) ?? byId(config.currentWorkspaceId) ?? sortRecentWorkspaces(config.workspaces)[0] ?? null;
}
