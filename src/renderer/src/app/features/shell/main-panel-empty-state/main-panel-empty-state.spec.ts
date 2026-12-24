import { TestBed } from '@angular/core/testing';
import type { Workspace } from '@shared/index';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lucideAppProviders } from '../../../lucide-setup';
import { MainPanelEmptyStateComponent } from './main-panel-empty-state';

function workspace(
  partial: Pick<Workspace, 'id' | 'name' | 'path'> & Partial<Workspace>,
): Workspace {
  return {
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: '2026-09-01T12:00:00.000Z',
    ...partial,
  };
}

describe('MainPanelEmptyStateComponent', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [MainPanelEmptyStateComponent],
      providers: [...lucideAppProviders],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the home page with Start actions, Runtime and no workspace lists when there are none', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    fixture.componentRef.setInput('recentWorkspaces', []);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('h1.home__title')?.textContent?.trim()).toBe('ValkAde');
    expect(host.textContent).not.toContain('> ValkAde_');
    const actions = Array.from(host.querySelectorAll('.home__action')).map((el) => el.textContent?.trim());
    expect(actions).toEqual(['Add workspace…', 'Sources', 'Model Manager', 'Dependencies']);
    expect(Array.from(host.querySelectorAll('.home__heading')).map((el) => el.textContent?.trim())).toEqual([
      'Start',
      'Runtime',
      'Subagents',
    ]);
    expect(host.querySelector('.home__row')).toBeNull();
    expect(host.querySelector('.home__empty')?.textContent).toContain('No workspaces yet');
    const homeDefault = host.querySelector('.home__default input') as HTMLInputElement | null;
    expect(homeDefault?.checked).toBe(false);
    expect(host.querySelector('.home__default')?.textContent).toContain('Use as default Home page');
  });

  it('puts the source picker and model status in the Runtime panel', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    fixture.detectChanges();

    const runtime = (fixture.nativeElement as HTMLElement).querySelector('.home__runtime');
    expect(runtime?.querySelector('app-provider-picker')).toBeTruthy();
    const rows = Array.from(runtime?.querySelectorAll('.llama-status-rows dt') ?? []).map((el) =>
      el.textContent?.trim(),
    );
    expect(rows).toEqual(['Model', 'Embeddings']);
    expect(runtime?.textContent).toContain('No model selected');
  });

  it('offers to add a model source when none are configured', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const events: string[] = [];
    fixture.componentInstance.openSources.subscribe(() => events.push('sources'));
    fixture.detectChanges();

    const link = (fixture.nativeElement as HTMLElement).querySelector('.home__runtime .home__link') as
      | HTMLButtonElement
      | null;
    expect(link?.textContent).toContain('Add a model source');
    link?.click();
    expect(events).toEqual(['sources']);
  });

  it('opens the Sources settings from the Runtime heading cog', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const events: string[] = [];
    fixture.componentInstance.openSources.subscribe(() => events.push('sources'));
    fixture.detectChanges();

    const cog = (fixture.nativeElement as HTMLElement).querySelector(
      '.home__heading-action',
    ) as HTMLButtonElement | null;
    expect(cog?.getAttribute('aria-label')).toBe('Open source settings');
    cog?.click();
    expect(events).toEqual(['sources']);
  });

  it('renders recent workspaces with their path and emits openWorkspace on click', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const opened: string[] = [];
    fixture.componentInstance.openWorkspace.subscribe((id) => opened.push(id));
    fixture.componentRef.setInput('recentWorkspaces', [
      workspace({ id: 'ws-a', name: 'Alpha', path: 'C:/tmp/alpha' }),
      workspace({ id: 'ws-b', name: 'Beta', path: 'C:/tmp/beta' }),
    ]);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const start = host.querySelector('.home__action');
    const recents = host.querySelector('.home__list--rows');
    expect(start!.compareDocumentPosition(recents!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(recents?.textContent).toContain('Alpha');
    expect(recents?.textContent).toContain('C:/tmp/alpha');
    expect(recents?.textContent).toContain('Beta');
    expect(recents?.querySelector('.home__row-age')?.textContent).toBeTruthy();

    const first = host.querySelector('.home__row-main') as HTMLButtonElement | null;
    expect(first?.getAttribute('title')).toBe('C:/tmp/alpha');
    first?.click();
    expect(opened).toEqual(['ws-a']);
  });

  it('holds workspace entry back and shows the Backend spinner while the sidecar loads', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const opened: string[] = [];
    fixture.componentInstance.openWorkspace.subscribe((id) => opened.push(id));
    fixture.componentRef.setInput('recentWorkspaces', [
      workspace({ id: 'ws-a', name: 'Alpha', path: 'C:/tmp/alpha', favorite: true }),
      workspace({ id: 'ws-b', name: 'Beta', path: 'C:/tmp/beta' }),
    ]);
    fixture.componentRef.setInput('sidecarLoading', true);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const disabledActions = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('.home__action'))
        .filter((el) => el.disabled)
        .map((el) => el.textContent?.trim());
    const rows = () => Array.from(host.querySelectorAll<HTMLButtonElement>('.home__row-main'));

    expect(disabledActions()).toEqual(['Add workspace…']);
    expect(rows().map((el) => el.disabled)).toEqual([true, true]);
    rows()[0].click();
    expect(opened).toEqual([]);
    const backend = host.querySelector('.home__runtime-backend');
    expect(backend?.textContent).toContain('Starting');
    expect(backend?.querySelector('app-grid-spinner')).toBeTruthy();

    fixture.componentRef.setInput('sidecarLoading', false);
    fixture.detectChanges();

    expect(disabledActions()).toEqual([]);
    expect(host.querySelector('.home__runtime-backend')).toBeNull();
    rows()[0].click();
    expect(opened).toEqual(['ws-a']);
  });

  it('keeps last-opened labels stable when the clock crosses a minute during change detection', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-01T12:14:30.000Z'));
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    fixture.componentRef.setInput('recentWorkspaces', [
      workspace({
        id: 'ws-a',
        name: 'Alpha',
        path: 'C:/tmp/alpha',
        lastOpenedAt: '2026-09-01T12:00:00.000Z',
      }),
    ]);
    fixture.detectChanges();

    const opened = () =>
      (fixture.nativeElement as HTMLElement).querySelector('.home__row-age')?.textContent;
    expect(opened()).toBe('14m ago');

    vi.setSystemTime(new Date('2026-09-01T12:15:05.000Z'));
    fixture.detectChanges();
    expect(opened()).toBe('14m ago');
  });

  it('lists favorites above recents and unfavorites from the minus, not the drag handle', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const toggled: string[] = [];
    fixture.componentInstance.toggleFavorite.subscribe((id) => toggled.push(id));
    fixture.componentRef.setInput('recentWorkspaces', [
      workspace({
        id: 'ws-recent',
        name: 'Recent One',
        path: 'C:/tmp/recent',
        lastOpenedAt: '2026-09-01T12:00:00.000Z',
      }),
      workspace({
        id: 'ws-fav',
        name: 'Favorite One',
        path: 'C:/tmp/fav',
        favorite: true,
        favoriteOrder: 0,
      }),
    ]);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const names = Array.from(host.querySelectorAll('.home__row-name')).map((el) => el.textContent?.trim());
    expect(names).toEqual(['Favorite One', 'Recent One']);
    expect(Array.from(host.querySelectorAll('.home__heading')).map((el) => el.textContent?.trim())).toEqual([
      'Start',
      'Favorites',
      'Recent',
      'Runtime',
      'Subagents',
    ]);
    const [favRow, recentRow] = Array.from(host.querySelectorAll('.home__row'));
    expect(favRow?.querySelector('.home__row-age')).toBeNull();

    const handle = favRow?.querySelector('.home__row-grip') as HTMLButtonElement | null;
    expect(handle?.classList.contains('cdk-drag-handle')).toBe(true);
    handle?.click();
    expect(toggled).toEqual([]);

    const remove = favRow?.querySelector('.home__row-action') as HTMLButtonElement | null;
    expect(remove?.getAttribute('aria-label')).toBe('Remove Favorite One from favorites');
    remove?.click();
    expect(toggled).toEqual(['ws-fav']);

    expect(recentRow?.querySelector('.home__row-grip')).toBeNull();
    const add = recentRow?.querySelector('.home__row-action') as HTMLButtonElement | null;
    expect(add?.getAttribute('aria-label')).toBe('Add Recent One to favorites');
    add?.click();
    expect(toggled).toEqual(['ws-fav', 'ws-recent']);
  });

  it('emits reorderFavorites when a favorite is dropped', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const reordered: string[][] = [];
    fixture.componentInstance.reorderFavorites.subscribe((ids) => reordered.push(ids));
    fixture.componentRef.setInput('recentWorkspaces', [
      workspace({ id: 'ws-a', name: 'A', path: 'C:/tmp/a', favorite: true, favoriteOrder: 0 }),
      workspace({ id: 'ws-b', name: 'B', path: 'C:/tmp/b', favorite: true, favoriteOrder: 1 }),
    ]);
    fixture.detectChanges();

    fixture.componentInstance.onFavoriteDrop({
      previousIndex: 0,
      currentIndex: 1,
    } as never);
    expect(reordered).toEqual([['ws-b', 'ws-a']]);
  });

  it('renders all recent workspaces so the list can scroll past seven', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    fixture.componentRef.setInput(
      'recentWorkspaces',
      Array.from({ length: 8 }, (_, i) =>
        workspace({ id: `ws-${i}`, name: `Project ${i}`, path: `C:/tmp/p${i}` }),
      ),
    );
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelectorAll('.home__row')).toHaveLength(8);
    expect(host.textContent).toContain('Project 0');
    expect(host.textContent).toContain('Project 7');
  });

  it('emits defaultHomePageChange when the home-page checkbox is toggled', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const changes: boolean[] = [];
    fixture.componentInstance.defaultHomePageChange.subscribe((value) => changes.push(value));
    fixture.componentRef.setInput('defaultHomePage', true);
    fixture.detectChanges();

    const checkbox = (fixture.nativeElement as HTMLElement).querySelector(
      '.home__default input',
    ) as HTMLInputElement | null;
    expect(checkbox?.checked).toBe(true);
    checkbox!.checked = false;
    checkbox!.dispatchEvent(new Event('change'));
    expect(changes).toEqual([false]);
  });

  it('opens the subagent settings from the Subagents heading and from its empty note', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const opened: string[] = [];
    fixture.componentInstance.openSubagents.subscribe(() => opened.push('subagents'));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    (host.querySelector('[aria-label="Open subagent settings"]') as HTMLButtonElement).click();
    // No config yet, so no roles: the list offers the same way in.
    (host.querySelector('app-home-subagents .home-subagents__link') as HTMLButtonElement).click();
    expect(opened).toEqual(['subagents', 'subagents']);
  });

  it('emits addWorkspace, openSources, openModelManager and openDependencies from the Start actions', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const events: string[] = [];
    fixture.componentInstance.addWorkspace.subscribe(() => events.push('add'));
    fixture.componentInstance.openSources.subscribe(() => events.push('sources'));
    fixture.componentInstance.openModelManager.subscribe(() => events.push('models'));
    fixture.componentInstance.openDependencies.subscribe(() => events.push('deps'));
    fixture.detectChanges();

    const actions = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('.home__action'),
    ) as HTMLButtonElement[];
    actions.forEach((button) => button.click());
    expect(events).toEqual(['add', 'sources', 'models', 'deps']);
  });

  it('opens the assistant from an icon button outside the page lists', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    let opened = 0;
    fixture.componentInstance.openAssistant.subscribe(() => opened++);
    fixture.detectChanges();

    const button = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.home-assistant')!;
    expect(button.getAttribute('aria-label')).toBe('Open assistant');
    expect(button.title).toBe('Open assistant');
    expect(button.closest('.home')).toBeNull();
    button.click();
    expect(opened).toBe(1);
  });

  it('exposes unique, interactive Home tutorial targets without opening a workspace', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    const events: string[] = [];
    fixture.componentInstance.addWorkspace.subscribe(() => events.push('workspace'));
    fixture.componentInstance.openSources.subscribe(() => events.push('sources'));
    fixture.componentInstance.openModelManager.subscribe(() => events.push('models'));
    fixture.componentInstance.openDependencies.subscribe(() => events.push('dependencies'));
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    for (const name of ['home-start', 'home-add-workspace', 'home-sources', 'home-model-manager', 'home-dependencies']) {
      expect(host.querySelectorAll(`[data-tutorial="${name}"]`)).toHaveLength(1);
    }
    expect(events).toEqual([]);
    (host.querySelector('[data-tutorial="home-sources"]') as HTMLButtonElement).click();
    (host.querySelector('[data-tutorial="home-model-manager"]') as HTMLButtonElement).click();
    (host.querySelector('[data-tutorial="home-dependencies"]') as HTMLButtonElement).click();
    expect(events).toEqual(['sources', 'models', 'dependencies']);
  });

  it('flags the Dependencies action while core dependencies are missing', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    fixture.detectChanges();

    const deps = () =>
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.home__action')).find((el) =>
        el.textContent?.includes('Dependencies'),
      ) as HTMLButtonElement;
    expect(deps().classList).not.toContain('home__action--attention');
    expect(deps().querySelector('.home__action-alert')).toBeNull();

    fixture.componentRef.setInput('missingDependencies', 'Not downloaded: llama-server');
    fixture.detectChanges();
    expect(deps().classList).toContain('home__action--attention');
    expect(deps().title).toBe('Not downloaded: llama-server');
    expect(deps().querySelector('.home__action-alert')?.getAttribute('aria-label')).toBe(
      'Not downloaded: llama-server',
    );
  });

  it('offers to join the main window\'s workspace first in Start when one is given (bridge tab)', () => {
    const fixture = TestBed.createComponent(MainPanelEmptyStateComponent);
    let joined = 0;
    fixture.componentInstance.joinMainWindow.subscribe(() => joined++);
    fixture.componentRef.setInput('mainWindowWorkspace', workspace({ id: 'ws-a', name: 'Alpha', path: 'C:/tmp/alpha' }));
    fixture.detectChanges();

    const actions = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('.home__action'),
    ) as HTMLButtonElement[];
    expect(actions.map((el) => el.textContent?.trim())).toEqual([
      'Join main window: Alpha',
      'Add workspace…',
      'Sources',
      'Model Manager',
      'Dependencies',
    ]);
    expect(actions[0].getAttribute('title')).toContain('C:/tmp/alpha');
    actions[0].click();
    expect(joined).toBe(1);
  });
});
