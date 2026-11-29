import { TestBed } from '@angular/core/testing';
import type * as Monaco from 'monaco-editor';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronService } from '../../../core/electron.service';
import { lucideAppProviders } from '../../../lucide-setup';
import { WorkspaceMonacoComponent, type WorkspaceMonacoReadOnlyDiff } from './workspace-monaco';
import { activeDiffHunkIndex, summarizeMonacoLineChanges } from './workspace-monaco-diff-utils';
import {
  DIFF_HIDE_UNCHANGED_STORAGE_KEY,
  DIFF_IGNORE_WHITESPACE_STORAGE_KEY,
  DIFF_VIEW_MODE_STORAGE_KEY,
  WorkspaceMonacoModelStore,
} from './workspace-monaco-model-store';

function stubElectronService(): Partial<ElectronService> {
  return {
    isElectron: false,
    workspaceFilesChanged$: new Subject(),
    lspDiagnosticsWatchStop: vi.fn(),
    onLspDiagnosticsUpdated: vi.fn(() => () => {}),
    reportWorkspaceMonacoUnsavedPaths: vi.fn(),
  };
}

function lineChange(
  originalStartLineNumber: number,
  originalEndLineNumber: number,
  modifiedStartLineNumber: number,
  modifiedEndLineNumber: number,
): Monaco.editor.ILineChange {
  return {
    originalStartLineNumber,
    originalEndLineNumber,
    modifiedStartLineNumber,
    modifiedEndLineNumber,
    charChanges: undefined,
  };
}

describe('workspace-monaco-diff-utils', () => {
  it('summarizes insertions, pure deletions, and replacements accurately', () => {
    expect(summarizeMonacoLineChanges(null)).toEqual({ hunkCount: 0, additions: 0, deletions: 0 });
    expect(summarizeMonacoLineChanges([])).toEqual({ hunkCount: 0, additions: 0, deletions: 0 });

    const changes = [
      lineChange(2, 0, 3, 5), // pure insertion: +3
      lineChange(8, 9, 10, 0), // pure deletion: -2
      lineChange(15, 16, 15, 18), // replacement: -2, +4
    ];
    expect(summarizeMonacoLineChanges(changes)).toEqual({
      hunkCount: 3,
      additions: 7,
      deletions: 4,
    });
  });

  it('resolves the active 1-based hunk index including pure deletions at start, middle, and EOF', () => {
    const changes = [
      lineChange(1, 2, 0, 0), // pure deletion at line 1 -> modified line 1
      lineChange(5, 5, 5, 7), // replacement -> modified lines 5..7
      lineChange(10, 12, 10, 0), // pure deletion at EOF of 10-line file -> clamped to line 10
    ];

    expect(activeDiffHunkIndex(changes, 1, 10)).toBe(1);
    expect(activeDiffHunkIndex(changes, 3, 10)).toBeNull();
    expect(activeDiffHunkIndex(changes, 6, 10)).toBe(2);
    expect(activeDiffHunkIndex(changes, 10, 10)).toBe(3);
    expect(activeDiffHunkIndex([], 1, 10)).toBeNull();
  });
});

describe('WorkspaceMonaco diff viewer enhancements', () => {
  beforeEach(() => {
    localStorage.removeItem(DIFF_VIEW_MODE_STORAGE_KEY);
    localStorage.removeItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY);
    localStorage.removeItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY);
    TestBed.configureTestingModule({
      imports: [WorkspaceMonacoComponent],
      providers: [...lucideAppProviders, { provide: ElectronService, useValue: stubElectronService() }],
    });
  });

  afterEach(() => {
    localStorage.removeItem(DIFF_VIEW_MODE_STORAGE_KEY);
    localStorage.removeItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY);
    localStorage.removeItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY);
    vi.restoreAllMocks();
  });

  it('persists diff view mode, hide-unchanged, and ignore-whitespace options in localStorage', () => {
    const store = TestBed.inject(WorkspaceMonacoModelStore);
    expect(store.diffViewMode()).toBe('side-by-side');
    expect(store.diffHideUnchanged()).toBe(false);
    expect(store.diffIgnoreWhitespace()).toBe(false);

    store.setDiffViewMode('single');
    store.toggleDiffHideUnchanged();
    store.toggleDiffIgnoreWhitespace();

    expect(store.diffViewMode()).toBe('single');
    expect(store.diffHideUnchanged()).toBe(true);
    expect(store.diffIgnoreWhitespace()).toBe(true);
    expect(localStorage.getItem(DIFF_VIEW_MODE_STORAGE_KEY)).toBe('single');
    expect(localStorage.getItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY)).toBe('true');
    expect(localStorage.getItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY)).toBe('true');
  });

  it('restores stored diff options and falls back to defaults for unknown values', () => {
    localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, 'single');
    localStorage.setItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY, 'true');
    localStorage.setItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY, 'true');
    const restored = TestBed.inject(WorkspaceMonacoModelStore);
    expect(restored.diffViewMode()).toBe('single');
    expect(restored.diffHideUnchanged()).toBe(true);
    expect(restored.diffIgnoreWhitespace()).toBe(true);

    TestBed.resetTestingModule();
    localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, 'unexpected');
    localStorage.setItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY, 'maybe');
    localStorage.setItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY, '1');
    TestBed.configureTestingModule({
      providers: [{ provide: ElectronService, useValue: stubElectronService() }],
    });
    const fallback = TestBed.inject(WorkspaceMonacoModelStore);
    expect(fallback.diffViewMode()).toBe('side-by-side');
    expect(fallback.diffHideUnchanged()).toBe(false);
    expect(fallback.diffIgnoreWhitespace()).toBe(false);
  });

  it('auto-reveals the first diff once, shows stats & hunk navigation, and updates Monaco diff options live', () => {
    vi.spyOn(
      WorkspaceMonacoComponent.prototype as unknown as { bootstrapEditor(): Promise<void> },
      'bootstrapEditor',
    ).mockResolvedValue();

    const fixture = TestBed.createComponent(WorkspaceMonacoComponent);
    const component = fixture.componentInstance;
    const diff: WorkspaceMonacoReadOnlyDiff = {
      modelKey: 'turn-diff:1:src/example.ts',
      relativePath: 'src/example.ts',
      label: 'Turn 1',
      original: 'a\nb\nc\nd\ne\nf\n',
      modified: 'a\nB1\nB2\nc\nd\nF\n',
    };

    fixture.componentRef.setInput('workspacePath', '/workspace');
    fixture.componentRef.setInput('activeModelKey', diff.modelKey);
    fixture.componentRef.setInput('readOnlyDiff', diff);
    fixture.detectChanges();

    const changes = [
      lineChange(2, 2, 2, 3), // -1, +2 (hunk 1)
      lineChange(6, 6, 6, 6), // -1, +1 (hunk 2)
    ];
    let currentLine = 1;
    const listeners: { diffUpdate: (() => void) | null; cursor: (() => void) | null } = {
      diffUpdate: null,
      cursor: null,
    };
    let activeChanges: Monaco.editor.ILineChange[] | null = null;

    const updateOptions = vi.fn();
    const layout = vi.fn();
    const revealFirstDiff = vi.fn(() => {
      currentLine = 2;
      listeners.cursor?.();
    });
    const goToDiff = vi.fn((target: 'next' | 'previous') => {
      currentLine = target === 'next' ? 6 : 2;
      listeners.cursor?.();
    });
    const createDiffEditor = vi.fn(() => ({
      setModel: vi.fn(),
      updateOptions,
      layout,
      revealFirstDiff,
      goToDiff,
      getLineChanges: () => activeChanges,
      onDidUpdateDiff: (cb: () => void) => {
        listeners.diffUpdate = cb;
        return { dispose: vi.fn() };
      },
      getModifiedEditor: () => ({
        getPosition: () => ({ lineNumber: currentLine, column: 1 }),
        getModel: () => ({ getLineCount: () => 6 }),
        onDidChangeCursorPosition: (cb: () => void) => {
          listeners.cursor = cb;
          return { dispose: vi.fn() };
        },
      }),
      dispose: vi.fn(),
    }));
    const fakeMonaco = {
      Uri: { parse: (s: string) => ({ toString: () => s }) },
      languages: { getLanguages: () => [] },
      editor: {
        createDiffEditor,
        createModel: vi.fn(() => ({ isDisposed: () => false, getValue: () => '', setValue: vi.fn(), dispose: vi.fn() })),
        setTheme: vi.fn(),
      },
    } as unknown as typeof Monaco;

    const internals = component as unknown as {
      monaco: typeof Monaco | null;
      mountOrUpdateDiffEditor(d: WorkspaceMonacoReadOnlyDiff): void;
    };
    internals.monaco = fakeMonaco;
    internals.mountOrUpdateDiffEditor(diff);

    expect(createDiffEditor).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        renderSideBySide: true,
        useInlineViewWhenSpaceIsLimited: false,
        hideUnchangedRegions: { enabled: false },
        ignoreTrimWhitespace: false,
      }),
    );

    // Simulate Monaco finishing diff computation.
    activeChanges = changes;
    listeners.diffUpdate?.();
    fixture.detectChanges();

    expect(revealFirstDiff).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__add')?.textContent?.trim()).toBe('+3');
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__del')?.textContent?.trim()).toBe('−2');
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe('1 / 2');

    // Navigate via toolbar Next / Prev buttons and keyboard shortcuts.
    const navButtons = Array.from(
      fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-nav__btn'),
    ) as HTMLButtonElement[];
    expect(navButtons).toHaveLength(2);
    expect(navButtons[0].disabled).toBe(false);
    expect(navButtons[1].disabled).toBe(false);

    navButtons[1].click();
    fixture.detectChanges();
    expect(goToDiff).toHaveBeenLastCalledWith('next');
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe('2 / 2');

    navButtons[0].click();
    fixture.detectChanges();
    expect(goToDiff).toHaveBeenLastCalledWith('previous');
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe('1 / 2');

    fixture.nativeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', altKey: true, bubbles: true }));
    fixture.detectChanges();
    expect(goToDiff).toHaveBeenLastCalledWith('next');

    fixture.nativeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F5', altKey: true, shiftKey: true, bubbles: true }),
    );
    fixture.detectChanges();
    expect(goToDiff).toHaveBeenLastCalledWith('previous');

    // Toggle Collapse unchanged and Ignore whitespace.
    const optButtons = Array.from(
      fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-opt-btn'),
    ) as HTMLButtonElement[];
    expect(optButtons.map((b) => b.textContent?.trim())).toEqual(['Collapse unchanged', 'Ignore whitespace']);

    optButtons[0].click();
    fixture.detectChanges();
    expect(optButtons[0].classList.contains('is-active')).toBe(true);
    expect(updateOptions).toHaveBeenLastCalledWith({
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: false,
      hideUnchangedRegions: { enabled: true },
      ignoreTrimWhitespace: false,
    });

    optButtons[1].click();
    fixture.detectChanges();
    expect(optButtons[1].classList.contains('is-active')).toBe(true);
    expect(updateOptions).toHaveBeenLastCalledWith({
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: false,
      hideUnchangedRegions: { enabled: true },
      ignoreTrimWhitespace: true,
    });

    // Subsequent diff recomputation (e.g. after toggling ignore whitespace) must NOT re-trigger revealFirstDiff.
    activeChanges = [];
    listeners.diffUpdate?.();
    fixture.detectChanges();
    expect(revealFirstDiff).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe(
      'No changes',
    );
    expect(navButtons[0].disabled).toBe(true);
    expect(navButtons[1].disabled).toBe(true);

    // Toggle Side by side / Single pill.
    const modeButtons = Array.from(
      fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-toggle__btn'),
    ) as HTMLButtonElement[];
    expect(modeButtons.map((b) => b.textContent?.trim())).toEqual(['Side by side', 'Single']);

    modeButtons[1].click();
    fixture.detectChanges();
    expect(modeButtons[1].classList.contains('is-active')).toBe(true);
    expect(modeButtons[1].getAttribute('aria-pressed')).toBe('true');
    expect(updateOptions).toHaveBeenLastCalledWith({
      renderSideBySide: false,
      useInlineViewWhenSpaceIsLimited: false,
      hideUnchangedRegions: { enabled: true },
      ignoreTrimWhitespace: true,
    });
  });
});
