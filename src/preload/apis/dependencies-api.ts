import type { PreloadIpc } from '../preload-ipc';
import type {
  DependencyActionResult,
  DependencyId,
  DependencyInfo,
  DependencyProgressEvent,
  LlamaServerChannel,
} from '../../shared';

export const createDependenciesApi = (ipcRenderer: PreloadIpc) => ({
  depsList: () =>
    ipcRenderer.invoke('deps:list') as Promise<{
      ok: boolean;
      dependencies: DependencyInfo[];
      error?: string;
      warning?: string;
    }>,
  depsInstall: (depId: DependencyId, variant?: string | null, channel?: LlamaServerChannel | null) =>
    ipcRenderer.invoke('deps:install', depId, variant ?? null, channel ?? null) as Promise<DependencyActionResult>,
  depsReinstall: (depId: DependencyId, variant?: string | null, channel?: LlamaServerChannel | null) =>
    ipcRenderer.invoke('deps:reinstall', depId, variant ?? null, channel ?? null) as Promise<DependencyActionResult>,
  depsDelete: (depId: DependencyId) =>
    ipcRenderer.invoke('deps:delete', depId) as Promise<DependencyActionResult>,
  depsCancel: (depId: DependencyId) =>
    ipcRenderer.invoke('deps:cancel', depId) as Promise<{ ok: boolean; error?: string }>,
  depsReveal: (depId: DependencyId) =>
    ipcRenderer.invoke('deps:reveal', depId) as Promise<{ ok: boolean; error?: string }>,
  openDependenciesWindow: () => ipcRenderer.send('open-dependencies-window'),
  closeDependenciesWindow: () => ipcRenderer.send('close-dependencies-window'),
  onDepsProgress: (callback: (event: unknown, data: DependencyProgressEvent) => void) =>
    ipcRenderer.on('deps:progress', callback),
  offDepsProgress: (callback: (event: unknown, data: DependencyProgressEvent) => void) =>
    ipcRenderer.removeListener('deps:progress', callback),
});
