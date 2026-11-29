import { TestBed } from '@angular/core/testing';
import type * as Monaco from 'monaco-editor';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnEditedFile, WorkspaceFilesChangedMessage } from '@shared/index';
import { ElectronService } from '../../../core/electron.service';
import { lucideAppProviders } from '../../../lucide-setup';
import { ThemedConfirmDialogService } from '../../../shared/themed-confirm-dialog/themed-confirm-dialog.service';
import {
  WorkspaceMonacoComponent,
  type WorkspaceMonacoDiffFileResetEvent,
  type WorkspaceMonacoDiffFileStepRequest,
  type WorkspaceMonacoReadOnlyDiff,
} from './workspace-monaco';
import { activeDiffHunkIndex, summarizeMonacoLineChanges } from './workspace-monaco-diff-utils';
import {
  DIFF_HIDE_UNCHANGED_STORAGE_KEY,
  DIFF_IGNORE_WHITESPACE_STORAGE_KEY,
  DIFF_TRUE_INLINE_STORAGE_KEY,
  DIFF_VIEW_MODE_STORAGE_KEY,
  DIFF_WORD_WRAP_STORAGE_KEY,
  WorkspaceMonacoModelStore,
} from './workspace-monaco-model-store';

function createElectronStub() {
  const workspaceFilesChanged$ = new Subject<WorkspaceFilesChangedMessage>();
  return {
    isElectron: false,
    workspaceFilesChanged$,
    lspDiagnosticsWatchStop: vi.fn(),
    onLspDiagnosticsUpdated: vi.fn(() => () => {}),
    reportWorkspaceMonacoUnsavedPaths: vi.fn(),
    readWorkspaceFile: vi.fn(
      async (): Promise<{ ok: boolean; content?: string; path?: string; error?: string }> => ({
        ok: true,
        content: 'disk content\n',
        path: '/workspace/src/example.ts',
      }),
    ),
    resetTurnFiles: vi.fn(
      async (): Promise<Awaited<ReturnType<ElectronService['resetTurnFiles']>>> => ({
        ok: true,
        resetPaths: ['src/example.ts'],
        skippedPaths: [],
        files: [{ relativePath: 'src/example.ts', op: 'modify', additions: 3, deletions: 2, status: 'reset' }],
      }),
    ),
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

function clearDiffStorage(): void {
  localStorage.removeItem(DIFF_VIEW_MODE_STORAGE_KEY);
  localStorage.removeItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY);
  localStorage.removeItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY);
  localStorage.removeItem(DIFF_WORD_WRAP_STORAGE_KEY);
  localStorage.removeItem(DIFF_TRUE_INLINE_STORAGE_KEY);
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
  let electronStub: ReturnType<typeof createElectronStub>;
  let confirmOpen: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearDiffStorage();
    electronStub = createElectronStub();
    confirmOpen = vi.fn(async () => 'confirm' as const);
    TestBed.configureTestingModule({
      imports: [WorkspaceMonacoComponent],
      providers: [
        ...lucideAppProviders,
        { provide: ElectronService, useValue: electronStub },
        { provide: ThemedConfirmDialogService, useValue: { open: confirmOpen } },
      ],
    });
  });

  afterEach(() => {
    clearDiffStorage();
    vi.restoreAllMocks();
  });

  it('persists diff view mode, hide-unchanged, ignore-whitespace, word-wrap, and true-inline options', () => {
    const store = TestBed.inject(WorkspaceMonacoModelStore);
    expect(store.diffViewMode()).toBe('side-by-side');
    expect(store.diffHideUnchanged()).toBe(false);
    expect(store.diffIgnoreWhitespace()).toBe(false);
    expect(store.diffWordWrap()).toBe(false);
    expect(store.diffTrueInline()).toBe(false);

    store.setDiffViewMode('single');
    store.toggleDiffHideUnchanged();
    store.toggleDiffIgnoreWhitespace();
    store.toggleDiffWordWrap();
    store.toggleDiffTrueInline();

    expect(store.diffViewMode()).toBe('single');
    expect(store.diffHideUnchanged()).toBe(true);
    expect(store.diffIgnoreWhitespace()).toBe(true);
    expect(store.diffWordWrap()).toBe(true);
    expect(store.diffTrueInline()).toBe(true);
    expect(localStorage.getItem(DIFF_VIEW_MODE_STORAGE_KEY)).toBe('single');
    expect(localStorage.getItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY)).toBe('true');
    expect(localStorage.getItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY)).toBe('true');
    expect(localStorage.getItem(DIFF_WORD_WRAP_STORAGE_KEY)).toBe('true');
    expect(localStorage.getItem(DIFF_TRUE_INLINE_STORAGE_KEY)).toBe('true');
  });

  it('restores stored diff options and falls back to defaults for unknown values', () => {
    localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, 'single');
    localStorage.setItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY, 'true');
    localStorage.setItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY, 'true');
    localStorage.setItem(DIFF_WORD_WRAP_STORAGE_KEY, 'true');
    localStorage.setItem(DIFF_TRUE_INLINE_STORAGE_KEY, 'true');
    const restored = TestBed.inject(WorkspaceMonacoModelStore);
    expect(restored.diffViewMode()).toBe('single');
    expect(restored.diffHideUnchanged()).toBe(true);
    expect(restored.diffIgnoreWhitespace()).toBe(true);
    expect(restored.diffWordWrap()).toBe(true);
    expect(restored.diffTrueInline()).toBe(true);

    TestBed.resetTestingModule();
    localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, 'unexpected');
    localStorage.setItem(DIFF_HIDE_UNCHANGED_STORAGE_KEY, 'maybe');
    localStorage.setItem(DIFF_IGNORE_WHITESPACE_STORAGE_KEY, '1');
    localStorage.setItem(DIFF_WORD_WRAP_STORAGE_KEY, 'yes');
    localStorage.setItem(DIFF_TRUE_INLINE_STORAGE_KEY, 'nope');
    TestBed.configureTestingModule({
      providers: [{ provide: ElectronService, useValue: electronStub }],
    });
    const fallback = TestBed.inject(WorkspaceMonacoModelStore);
    expect(fallback.diffViewMode()).toBe('side-by-side');
    expect(fallback.diffHideUnchanged()).toBe(false);
    expect(fallback.diffIgnoreWhitespace()).toBe(false);
    expect(fallback.diffWordWrap()).toBe(false);
    expect(fallback.diffTrueInline()).toBe(false);
  });

  it('auto-reveals the first diff once, shows stats & hunk navigation, and updates Monaco diff options live', () => {
    vi.spyOn(
      WorkspaceMonacoComponent.prototype as unknown as { bootstrapEditor(): Promise<void> },
      'bootstrapEditor',
    ).mockResolvedValue();

    const fixture = TestBed.createComponent(WorkspaceMonacoComponent);
    const component = fixture.componentInstance;
    const diff: WorkspaceMonacoReadOnlyDiff = {
      modelKey: 'turn-diff:u1:src/example.ts',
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
        diffWordWrap: 'off',
        experimental: { useTrueInlineView: false },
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
      fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-nav .workspace-monaco-diff-nav__btn'),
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

    // Toggle Wrap, Collapse, and Ignore WS.
    const optByLabel = (label: string): HTMLButtonElement | undefined =>
      (Array.from(fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-opt-btn')) as HTMLButtonElement[]).find(
        (b) => b.textContent?.trim() === label,
      );

    expect(optByLabel('Inline')).toBeUndefined(); // hidden in Side by side mode

    optByLabel('Wrap')!.click();
    fixture.detectChanges();
    expect(updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ diffWordWrap: 'on' }),
    );

    optByLabel('Collapse')!.click();
    fixture.detectChanges();
    expect(updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ hideUnchangedRegions: { enabled: true } }),
    );

    optByLabel('Ignore WS')!.click();
    fixture.detectChanges();
    expect(updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ ignoreTrimWhitespace: true }),
    );

    // Subsequent diff recomputation must NOT re-trigger revealFirstDiff.
    activeChanges = [];
    listeners.diffUpdate?.();
    fixture.detectChanges();
    expect(revealFirstDiff).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe(
      'No changes',
    );
    expect(navButtons[0].disabled).toBe(true);
    expect(navButtons[1].disabled).toBe(true);

    // Switch to Single view -> Inline toggle appears and updates experimental.useTrueInlineView.
    const modeButtons = Array.from(
      fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-toggle__btn'),
    ) as HTMLButtonElement[];
    modeButtons[1].click();
    fixture.detectChanges();
    expect(modeButtons[1].classList.contains('is-active')).toBe(true);

    const inlineBtn = optByLabel('Inline');
    expect(inlineBtn).toBeDefined();
    inlineBtn!.click();
    fixture.detectChanges();
    expect(updateOptions).toHaveBeenLastCalledWith({
      renderSideBySide: false,
      useInlineViewWhenSpaceIsLimited: false,
      hideUnchangedRegions: { enabled: true },
      ignoreTrimWhitespace: true,
      diffWordWrap: 'on',
      experimental: { useTrueInlineView: true },
    });
  });

  it('supports Open file at current line, Prev/Next turn file stepping, vs. Disk compare, and direct Reset with conflicts', async () => {
    vi.spyOn(
      WorkspaceMonacoComponent.prototype as unknown as { bootstrapEditor(): Promise<void> },
      'bootstrapEditor',
    ).mockResolvedValue();

    const fixture = TestBed.createComponent(WorkspaceMonacoComponent);
    const component = fixture.componentInstance;
    const diff: WorkspaceMonacoReadOnlyDiff = {
      modelKey: 'turn-diff:u1:src/b.ts',
      relativePath: 'src/b.ts',
      label: 'Turn 2',
      original: 'before\n',
      modified: 'after\n',
      conversationId: 'conv-1',
      userMessageId: 'u1',
      turnNumber: 2,
      turnFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      fileStatus: 'kept',
    };

    const navigated: Array<{ relativePath: string; line: number; column: number }> = [];
    const stepped: WorkspaceMonacoDiffFileStepRequest[] = [];
    const resets: WorkspaceMonacoDiffFileResetEvent[] = [];
    component.navigateWorkspaceFile.subscribe((p) => navigated.push({ relativePath: p.relativePath, line: p.line, column: p.column }));
    component.selectTurnDiffFile.subscribe((p) => stepped.push(p));
    component.diffFileReset.subscribe((p) => resets.push(p));

    fixture.componentRef.setInput('workspacePath', '/workspace');
    fixture.componentRef.setInput('conversationId', 'conv-1');
    fixture.componentRef.setInput('activeModelKey', diff.modelKey);
    fixture.componentRef.setInput('readOnlyDiff', diff);
    fixture.detectChanges();

    let modifiedText = diff.modified;
    const modifiedModel = {
      isDisposed: () => false,
      getValue: () => modifiedText,
      setValue: vi.fn((next: string) => {
        modifiedText = next;
      }),
      dispose: vi.fn(),
    };
    const originalModel = {
      isDisposed: () => false,
      getValue: () => diff.original,
      setValue: vi.fn(),
      dispose: vi.fn(),
    };
    let modelIdx = 0;
    const fakeMonaco = {
      Uri: { parse: (s: string) => ({ toString: () => s }) },
      languages: { getLanguages: () => [] },
      editor: {
        createDiffEditor: vi.fn(() => ({
          setModel: vi.fn(),
          updateOptions: vi.fn(),
          layout: vi.fn(),
          getLineChanges: () => [],
          onDidUpdateDiff: () => ({ dispose: vi.fn() }),
          getModifiedEditor: () => ({
            getPosition: () => ({ lineNumber: 42, column: 3 }),
            getModel: () => ({ getLineCount: () => 50 }),
            onDidChangeCursorPosition: () => ({ dispose: vi.fn() }),
          }),
          dispose: vi.fn(),
        })),
        createModel: vi.fn(() => (modelIdx++ === 0 ? originalModel : modifiedModel)),
        setTheme: vi.fn(),
      },
    } as unknown as typeof Monaco;

    const internals = component as unknown as {
      monaco: typeof Monaco | null;
      mountOrUpdateDiffEditor(d: WorkspaceMonacoReadOnlyDiff): void;
    };
    internals.monaco = fakeMonaco;
    internals.mountOrUpdateDiffEditor(diff);
    fixture.detectChanges();

    // 5. Open live file at current cursor line (42).
    const actionByLabel = (label: string): HTMLButtonElement | undefined =>
      (Array.from(fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-action-btn')) as HTMLButtonElement[]).find(
        (b) => b.textContent?.trim() === label,
      );
    actionByLabel('Open file')!.click();
    expect(navigated).toEqual([{ relativePath: 'src/b.ts', line: 42, column: 1 }]);

    // 7. Prev / Next file stepping within the turn.
    const fileNav = fixture.nativeElement.querySelector('.workspace-monaco-diff-file-nav') as HTMLElement | null;
    expect(fileNav).not.toBeNull();
    expect(fileNav!.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe('2 / 3');
    const fileNavBtns = Array.from(fileNav!.querySelectorAll('button')) as HTMLButtonElement[];
    fileNavBtns[0].click();
    fileNavBtns[1].click();
    expect(stepped).toEqual([
      { conversationId: 'conv-1', userMessageId: 'u1', relativePath: 'src/a.ts', turnNumber: 2, replaceModelKey: diff.modelKey },
      { conversationId: 'conv-1', userMessageId: 'u1', relativePath: 'src/c.ts', turnNumber: 2, replaceModelKey: diff.modelKey },
    ]);

    // 8. Compare against current disk state + live refresh + toggle back.
    electronStub.readWorkspaceFile.mockResolvedValueOnce({
      ok: true,
      content: 'live on disk\n',
      path: '/workspace/src/b.ts',
    });
    const diskBtn = (
      Array.from(fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-opt-btn')) as HTMLButtonElement[]
    ).find((b) => b.textContent?.trim() === 'vs. Disk')!;
    diskBtn.click();
    await Promise.resolve();
    fixture.detectChanges();

    expect(electronStub.readWorkspaceFile).toHaveBeenCalledWith('/workspace', 'src/b.ts');
    expect(modifiedModel.setValue).toHaveBeenLastCalledWith('live on disk\n');
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__badge--disk')?.textContent?.trim()).toBe(
      'vs. Disk',
    );

    // File deleted on disk refreshes gracefully via workspaceFilesChanged$.
    electronStub.readWorkspaceFile.mockResolvedValueOnce({
      ok: false,
      error: 'ENOENT: no such file or directory',
    });
    electronStub.workspaceFilesChanged$.next({
      workspaceId: 'ws-1',
      workspacePath: '/workspace',
      paths: ['src/b.ts'],
      kinds: ['deleted'],
    });
    await Promise.resolve();
    fixture.detectChanges();
    expect(modifiedModel.setValue).toHaveBeenLastCalledWith('');
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__badge--disk')?.textContent?.trim()).toBe(
      'Deleted on disk',
    );

    // Toggle back to Turn snapshot.
    diskBtn.click();
    fixture.detectChanges();
    expect(modifiedModel.setValue).toHaveBeenLastCalledWith('after\n');

    // 6. Reset file directly from diff toolbar — conflict banner then overwrite.
    electronStub.resetTurnFiles.mockResolvedValueOnce({
      ok: false,
      conflicts: ['src/b.ts'],
      error: 'Changed since turn',
    });
    actionByLabel('Reset')!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(confirmOpen).toHaveBeenCalledTimes(1);
    expect(electronStub.resetTurnFiles).toHaveBeenCalledWith({
      conversationId: 'conv-1',
      userMessageId: 'u1',
      paths: ['src/b.ts'],
      force: false,
    });
    const conflictBanner = fixture.nativeElement.querySelector('.workspace-monaco-diff-banner--conflict') as HTMLElement | null;
    expect(conflictBanner).not.toBeNull();

    const resetFiles: TurnEditedFile[] = [
      { relativePath: 'src/b.ts', op: 'modify', additions: 1, deletions: 1, status: 'reset' },
    ];
    electronStub.resetTurnFiles.mockResolvedValueOnce({
      ok: true,
      resetPaths: ['src/b.ts'],
      skippedPaths: [],
      files: resetFiles,
    });
    const overwriteBtn = conflictBanner!.querySelector('.workspace-monaco-diff-banner__btn--danger') as HTMLButtonElement;
    overwriteBtn.click();
    await Promise.resolve();
    fixture.detectChanges();

    expect(electronStub.resetTurnFiles).toHaveBeenLastCalledWith({
      conversationId: 'conv-1',
      userMessageId: 'u1',
      paths: ['src/b.ts'],
      force: true,
    });
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-banner--conflict')).toBeNull();
    expect(resets).toEqual([
      { conversationId: 'conv-1', userMessageId: 'u1', turnNumber: 2, files: resetFiles, resetPaths: ['src/b.ts'] },
    ]);

    // Once shell updates fileStatus to 'reset', Reset button disappears and Reset badge displays.
    fixture.componentRef.setInput('readOnlyDiff', { ...diff, fileStatus: 'reset' });
    fixture.detectChanges();
    expect(actionByLabel('Reset')).toBeUndefined();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__badge--reset')?.textContent?.trim()).toBe(
      'Reset',
    );
  });

  it('guards reset against tab switches, concurrent dialogs, IPC rejections, and external resets', async () => {
    vi.spyOn(
      WorkspaceMonacoComponent.prototype as unknown as { bootstrapEditor(): Promise<void> },
      'bootstrapEditor',
    ).mockResolvedValue();

    const fixture = TestBed.createComponent(WorkspaceMonacoComponent);
    const diffA: WorkspaceMonacoReadOnlyDiff = {
      modelKey: 'turn-diff:u1:src/a.ts',
      relativePath: 'src/a.ts',
      label: 'Turn 1',
      original: 'a0\n',
      modified: 'a1\n',
      conversationId: 'conv-1',
      userMessageId: 'u1',
      turnNumber: 1,
      turnFiles: ['src/a.ts', 'src/b.ts'],
      fileStatus: 'kept',
    };
    const diffB: WorkspaceMonacoReadOnlyDiff = {
      ...diffA,
      modelKey: 'turn-diff:u1:src/b.ts',
      relativePath: 'src/b.ts',
    };

    fixture.componentRef.setInput('workspacePath', '/workspace');
    fixture.componentRef.setInput('conversationId', 'conv-1');
    fixture.componentRef.setInput('activeModelKey', diffA.modelKey);
    fixture.componentRef.setInput('readOnlyDiff', diffA);
    fixture.detectChanges();

    const resetBtn = (): HTMLButtonElement | undefined =>
      (Array.from(fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-action-btn')) as HTMLButtonElement[]).find(
        (b) => b.textContent?.trim() === 'Reset',
      );

    // 1. Re-entry guard while confirm dialog is open + abort when active diff changes before confirm.
    let resolveConfirm!: (v: 'confirm' | 'cancel' | 'dismiss') => void;
    confirmOpen.mockImplementationOnce(
      () => new Promise<'confirm' | 'cancel' | 'dismiss'>((r) => { resolveConfirm = r; }),
    );
    resetBtn()!.click();
    resetBtn()!.click(); // ignored while prompt is open
    expect(confirmOpen).toHaveBeenCalledTimes(1);

    fixture.componentRef.setInput('activeModelKey', diffB.modelKey);
    fixture.componentRef.setInput('readOnlyDiff', diffB);
    fixture.detectChanges();
    resolveConfirm('confirm');
    await Promise.resolve();
    await Promise.resolve();
    expect(electronStub.resetTurnFiles).not.toHaveBeenCalled();

    // 2. Stale conflict response after switching diffs must NOT attach conflict banner to the new diff.
    let resolveReset!: (v: Awaited<ReturnType<ElectronService['resetTurnFiles']>>) => void;
    confirmOpen.mockResolvedValueOnce('confirm');
    electronStub.resetTurnFiles.mockImplementationOnce(
      () => new Promise((r) => { resolveReset = r; }),
    );
    resetBtn()!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(electronStub.resetTurnFiles).toHaveBeenCalledTimes(1);

    fixture.componentRef.setInput('activeModelKey', diffA.modelKey);
    fixture.componentRef.setInput('readOnlyDiff', diffA);
    fixture.detectChanges();

    resolveReset({ ok: false, conflicts: ['src/b.ts'], error: 'Changed since turn' });
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-banner--conflict')).toBeNull();

    // 3. IPC rejection surfaces an error banner cleanly without throwing.
    confirmOpen.mockResolvedValueOnce('confirm');
    electronStub.resetTurnFiles.mockRejectedValueOnce(new Error('IPC disconnected'));
    resetBtn()!.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-banner--error')?.textContent).toContain(
      'IPC disconnected',
    );

    // 4. External reset (fileStatus -> 'reset') hides any visible conflict banner.
    confirmOpen.mockResolvedValueOnce('confirm');
    electronStub.resetTurnFiles.mockResolvedValueOnce({
      ok: false,
      conflicts: ['src/a.ts'],
      error: 'Changed since turn',
    });
    resetBtn()!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-banner--conflict')).not.toBeNull();

    fixture.componentRef.setInput('readOnlyDiff', { ...diffA, fileStatus: 'reset' });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-banner--conflict')).toBeNull();
  });

  it('normalizes CRLF/BOM in vs. Disk, handles errors/workspace filters/parent refreshes, and keeps Reset + Deleted badges together', async () => {
    vi.spyOn(
      WorkspaceMonacoComponent.prototype as unknown as { bootstrapEditor(): Promise<void> },
      'bootstrapEditor',
    ).mockResolvedValue();

    const fixture = TestBed.createComponent(WorkspaceMonacoComponent);
    const component = fixture.componentInstance;
    const diff: WorkspaceMonacoReadOnlyDiff = {
      modelKey: 'turn-diff:u1:src/nested/file.ts',
      relativePath: 'src/nested/file.ts',
      label: 'Turn 1',
      original: 'a\nb\n',
      modified: 'a\nc\n',
      conversationId: 'conv-1',
      userMessageId: 'u1',
      turnNumber: 1,
      fileStatus: 'reset',
    };

    const navigated: unknown[] = [];
    component.navigateWorkspaceFile.subscribe((p) => navigated.push(p));

    fixture.componentRef.setInput('workspacePath', '/workspace');
    fixture.componentRef.setInput('activeModelKey', diff.modelKey);
    fixture.componentRef.setInput('readOnlyDiff', diff);
    fixture.detectChanges();

    let modifiedText = diff.modified;
    const modifiedModel = {
      isDisposed: () => false,
      getValue: () => modifiedText,
      setValue: vi.fn((next: string) => {
        modifiedText = next;
      }),
      dispose: vi.fn(),
    };
    const originalModel = {
      isDisposed: () => false,
      getValue: () => diff.original,
      setValue: vi.fn(),
      dispose: vi.fn(),
    };
    let modelIdx = 0;
    const fakeMonaco = {
      Uri: { parse: (s: string) => ({ toString: () => s }) },
      languages: { getLanguages: () => [] },
      editor: {
        createDiffEditor: vi.fn(() => ({
          setModel: vi.fn(),
          updateOptions: vi.fn(),
          layout: vi.fn(),
          getLineChanges: () => [],
          onDidUpdateDiff: () => ({ dispose: vi.fn() }),
          getModifiedEditor: () => ({
            getPosition: () => ({ lineNumber: 1, column: 1 }),
            getModel: () => ({ getLineCount: () => 2 }),
            onDidChangeCursorPosition: () => ({ dispose: vi.fn() }),
          }),
          dispose: vi.fn(),
        })),
        createModel: vi.fn(() => (modelIdx++ === 0 ? originalModel : modifiedModel)),
        setTheme: vi.fn(),
      },
    } as unknown as typeof Monaco;

    const internals = component as unknown as {
      monaco: typeof Monaco | null;
      mountOrUpdateDiffEditor(d: WorkspaceMonacoReadOnlyDiff): void;
      disposeDiffSurface(resetCompareTarget?: boolean): void;
    };
    internals.monaco = fakeMonaco;
    internals.mountOrUpdateDiffEditor(diff);
    fixture.detectChanges();

    const diskBtn = (): HTMLButtonElement =>
      (Array.from(fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-opt-btn')) as HTMLButtonElement[]).find(
        (b) => b.textContent?.trim() === 'vs. Disk',
      )!;
    const openBtn = (): HTMLButtonElement =>
      (Array.from(fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-action-btn')) as HTMLButtonElement[]).find(
        (b) => b.textContent?.trim() === 'Open file',
      )!;

    // Strips UTF-8 BOM and normalizes CRLF -> LF to match turn-edit snapshots.
    electronStub.readWorkspaceFile.mockResolvedValueOnce({
      ok: true,
      content: '\uFEFFa\r\ndisk\r\n',
      path: '/workspace/src/nested/file.ts',
    });
    diskBtn().click();
    await Promise.resolve();
    fixture.detectChanges();
    expect(modifiedModel.setValue).toHaveBeenLastCalledWith('a\ndisk\n');

    // Both Reset and vs. Disk badges are visible simultaneously.
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__badge--reset')?.textContent?.trim()).toBe('Reset');
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__badge--disk')?.textContent?.trim()).toBe('vs. Disk');

    // Events from another workspace are ignored.
    const callsBefore = electronStub.readWorkspaceFile.mock.calls.length;
    electronStub.workspaceFilesChanged$.next({
      workspaceId: 'ws-other',
      workspacePath: '/other-workspace',
      paths: ['src/nested/file.ts'],
      kinds: ['updated'],
    });
    await Promise.resolve();
    expect(electronStub.readWorkspaceFile).toHaveBeenCalledTimes(callsBefore);

    // Parent directory deletion / root '.' refresh triggers disk reload; ENOTDIR marks deleted & disables Open file.
    electronStub.readWorkspaceFile.mockResolvedValueOnce({
      ok: false,
      error: 'ENOTDIR: not a directory',
    });
    electronStub.workspaceFilesChanged$.next({
      workspaceId: 'ws-1',
      workspacePath: '/workspace',
      paths: ['src/nested'],
      kinds: ['deleted'],
    });
    await Promise.resolve();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-toolbar__badge--disk')?.textContent?.trim()).toBe(
      'Deleted on disk',
    );
    expect(openBtn().disabled).toBe(true);
    openBtn().click();
    expect(navigated).toEqual([]);

    // Workspace-wide '.' refresh reloads disk content, and rejected read reverts to turn snapshot cleanly.
    electronStub.readWorkspaceFile.mockRejectedValueOnce(new Error('Disk I/O error'));
    electronStub.workspaceFilesChanged$.next({
      workspaceId: 'ws-1',
      workspacePath: '/workspace',
      paths: ['.'],
      kinds: ['updated'],
    });
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-banner--error')?.textContent).toContain(
      'Disk I/O error',
    );
    expect(diskBtn().classList.contains('is-active')).toBe(false);
    expect(modifiedModel.setValue).toHaveBeenLastCalledWith('a\nc\n');
    expect(openBtn().disabled).toBe(false);
  });

  it('ignores null getLineChanges mid-computation, restores original wrap override on Side by side, and wraps Next past EOF deletions', () => {
    vi.spyOn(
      WorkspaceMonacoComponent.prototype as unknown as { bootstrapEditor(): Promise<void> },
      'bootstrapEditor',
    ).mockResolvedValue();

    const fixture = TestBed.createComponent(WorkspaceMonacoComponent);
    const component = fixture.componentInstance;
    const diff: WorkspaceMonacoReadOnlyDiff = {
      modelKey: 'turn-diff:u1:src/eof.ts',
      relativePath: 'src/eof.ts',
      label: 'Turn 1',
      original: '1\n2\n3\n4\n5\n',
      modified: '1\nX\n3\n',
    };

    fixture.componentRef.setInput('workspacePath', '/workspace');
    fixture.componentRef.setInput('activeModelKey', diff.modelKey);
    fixture.componentRef.setInput('readOnlyDiff', diff);
    fixture.detectChanges();

    let activeChanges: Monaco.editor.ILineChange[] | null = null;
    let currentLine = 1;
    const listeners: { diffUpdate: (() => void) | null } = { diffUpdate: null };
    const revealFirstDiff = vi.fn();
    const setPosition = vi.fn((pos: { lineNumber: number; column: number }) => {
      currentLine = pos.lineNumber;
    });
    const revealLineInCenter = vi.fn();
    const originalUpdateOptions = vi.fn();
    // Simulate Monaco's goToDiff getting stuck on an EOF pure deletion (clamped at line 3).
    const goToDiff = vi.fn();

    const fakeMonaco = {
      Uri: { parse: (s: string) => ({ toString: () => s }) },
      languages: { getLanguages: () => [] },
      editor: {
        createDiffEditor: vi.fn(() => ({
          setModel: vi.fn(),
          updateOptions: vi.fn(),
          layout: vi.fn(),
          revealFirstDiff,
          goToDiff,
          getLineChanges: () => activeChanges,
          onDidUpdateDiff: (cb: () => void) => {
            listeners.diffUpdate = cb;
            return { dispose: vi.fn() };
          },
          getOriginalEditor: () => ({
            updateOptions: originalUpdateOptions,
          }),
          getModifiedEditor: () => ({
            getPosition: () => ({ lineNumber: currentLine, column: 1 }),
            setPosition,
            revealLineInCenter,
            getModel: () => ({ getLineCount: () => 3 }),
            onDidChangeCursorPosition: () => ({ dispose: vi.fn() }),
          }),
          dispose: vi.fn(),
        })),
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

    // Mid-computation null update must NOT show "No changes" or consume initial reveal.
    listeners.diffUpdate?.();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')).toBeNull();
    expect(revealFirstDiff).not.toHaveBeenCalled();

    // Real diff lands with hunk 1 at line 2 and pure EOF deletion after line 3.
    activeChanges = [
      lineChange(2, 2, 2, 2),
      lineChange(4, 5, 3, 0),
    ];
    currentLine = 3;
    listeners.diffUpdate?.();
    fixture.detectChanges();
    expect(revealFirstDiff).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe('2 / 2');

    // Clicking Next from the EOF pure deletion wraps back to hunk 1 (line 2) even when Monaco's goToDiff sticks.
    const nextBtn = fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-nav .workspace-monaco-diff-nav__btn')[1] as HTMLButtonElement;
    nextBtn.click();
    fixture.detectChanges();
    expect(goToDiff).toHaveBeenCalledWith('next');
    expect(setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 1 });
    expect(revealLineInCenter).toHaveBeenCalledWith(2);
    expect(fixture.nativeElement.querySelector('.workspace-monaco-diff-nav__count')?.textContent?.trim()).toBe('1 / 2');

    // Switching Single -> Side by side restores original editor's wordWrapOverride2='inherit'.
    const modeButtons = Array.from(
      fixture.nativeElement.querySelectorAll('.workspace-monaco-diff-toggle__btn'),
    ) as HTMLButtonElement[];
    modeButtons[1].click(); // Single
    fixture.detectChanges();
    originalUpdateOptions.mockClear();
    modeButtons[0].click(); // Side by side
    fixture.detectChanges();
    expect(originalUpdateOptions).toHaveBeenCalledWith({ wordWrapOverride2: 'inherit' });
  });
});
