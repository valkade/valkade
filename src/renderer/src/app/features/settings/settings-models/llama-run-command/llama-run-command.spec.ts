import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CudaGpuDevice, GgufProfile, GpuVramCardUsage, LlamaFlagCatalog, ManagedMtpHead } from '@shared/index';
import { ElectronService } from '../../../../core/electron.service';
import { lucideAppProviders } from '../../../../lucide-setup';
import { SettingsStore } from '../../settings/settings-store';
import { LlamaRunCommandComponent } from './llama-run-command';

const RTX5090: CudaGpuDevice = { cudaIndex: 0, model: 'NVIDIA GeForce RTX 5090', memoryTotalMb: 32607 };
const RTX5070TI: CudaGpuDevice = { cudaIndex: 1, model: 'NVIDIA GeForce RTX 5070 Ti', memoryTotalMb: 16303 };
const BASE = 'llama-server --port {{PORT}} -m /m/gemma.gguf';
const NO_HEAD_PROFILE = { nextnLayers: 0, cacheLengths: [256] } as GgufProfile;

function setup(opts: {
  command?: string;
  gpus?: CudaGpuDevice[];
  head?: ManagedMtpHead | null;
  profile?: GgufProfile | null;
  totalRam?: number | null;
}) {
  const command = signal(opts.command ?? `${BASE} -dev CUDA1`);
  const selectedModel = signal({ id: 'm1' });
  const beforePersistHooks = new Set<() => void>();
  const store = {
    selectedLlamaCppManaged: () => ({ chatRunCommand: command(), embeddingRunCommand: '' }),
    selectedResolved: () => ({ optimizationPreset: 'generic', maxOutputTokens: 0 }),
    selectedModel,
    cudaGpus: signal(opts.gpus ?? [RTX5090, RTX5070TI]),
    managedGgufPath: () => '/m/gemma.gguf',
    managedMtpCompanionPath: () => '/m/mtp-gemma.gguf',
    managedDraftModelPath: () => null,
    managedGgufSizeBytes: () => null,
    managedGgufProfile: signal(opts.profile ?? null),
    managedDraftModelBytes: () => undefined,
    managedVramUsage: signal<GpuVramCardUsage[]>([]),
    managedGpuAdvice: () => ({ mode: 'single', primaryCudaIndex: 0, reason: '', tensorSplit: '31,16' }),
    managedMtpHead: signal(opts.head ?? null),
    managedLlamaPortToken: '{{PORT}}',
    loadManagedGgufProfile: vi.fn(async () => null),
    setManagedChatRunCommand: vi.fn((next: string) => command.set(next)),
    onManagedGpuOffloadChange: vi.fn(),
    registerBeforePersist: vi.fn((hook: () => void) => {
      beforePersistHooks.add(hook);
      return () => beforePersistHooks.delete(hook);
    }),
    flushBeforePersist: () => {
      for (const hook of [...beforePersistHooks]) hook();
    },
  };
  const electron = {
    llamaServerNctx$: new Subject<Record<string, number>>(),
    llamaServerLifecycle$: new Subject<unknown>(),
    llamaServerProcessExit$: new Subject<unknown>(),
    llamaServerFlagCatalog: vi.fn(
      async (): Promise<{ ok: true; catalog: LlamaFlagCatalog } | { ok: false; error: string }> => ({
        ok: false,
        error: 'not asked',
      }),
    ),
    llamaServerLaunchedCommand: vi.fn(async () => ({ ok: true as const, command: null })),
    llamaServerVramUsage: vi.fn(async (): Promise<GpuVramCardUsage[]> => []),
    llamaServerGgufSize: vi.fn(async (_payload?: { path: string }): Promise<number | null> => null),
    llamaServerTotalRam: vi.fn(async () => opts.totalRam ?? null),
    openFileDialog: vi.fn(),
  };
  TestBed.configureTestingModule({
    imports: [LlamaRunCommandComponent],
    providers: [
      ...lucideAppProviders,
      { provide: SettingsStore, useValue: store },
      { provide: ElectronService, useValue: electron },
    ],
  });
  const fixture = TestBed.createComponent(LlamaRunCommandComponent);
  return { fixture, store, electron, command };
}

async function render(fixture: ComponentFixture<LlamaRunCommandComponent>): Promise<HTMLElement> {
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

const placementTrigger = (el: HTMLElement): HTMLButtonElement =>
  el.querySelector('.run-placement__field .pill-select__trigger') as HTMLButtonElement;
/** Opens the placement picker and returns its options. */
async function placementOptions(fixture: ComponentFixture<LlamaRunCommandComponent>): Promise<HTMLButtonElement[]> {
  placementTrigger(await render(fixture)).click();
  await render(fixture);
  return [...document.querySelectorAll<HTMLButtonElement>('.pill-select__option')];
}
const optionLabels = (options: HTMLButtonElement[]): string[] => options.map((o) => (o.textContent ?? '').trim());
const offerButton = (el: HTMLElement): HTMLButtonElement | null =>
  el.querySelector('.run-command__notice--offer button');

beforeEach(() => TestBed.resetTestingModule());

describe('GPU placement', () => {
  it('lists every card by name, then the split and all GPUs', async () => {
    const { fixture } = setup({});
    expect(optionLabels(await placementOptions(fixture))).toEqual([
      'RTX 5090 only (recommended)',
      'RTX 5070 Ti only',
      'Split across RTX 5090 + RTX 5070 Ti',
      'All GPUs, llama-server decides',
    ]);
  });

  it('shows the card the command pins', async () => {
    const { fixture } = setup({ command: `${BASE} -dev CUDA1` });
    expect(placementTrigger(await render(fixture)).textContent?.trim()).toBe('RTX 5070 Ti only');
  });

  it('writes the card that was picked', async () => {
    const { fixture, store } = setup({});
    (await placementOptions(fixture))[0]?.click();
    expect(store.onManagedGpuOffloadChange).toHaveBeenCalledWith('single', 0);
    (await placementOptions(fixture))[3]?.click();
    expect(store.onManagedGpuOffloadChange).toHaveBeenLastCalledWith('auto', undefined);
  });

  it('does not offer a split with one card', async () => {
    const { fixture } = setup({ gpus: [RTX5070TI] });
    expect(optionLabels(await placementOptions(fixture))).toEqual(['RTX 5070 Ti only', 'All GPUs, llama-server decides']);
  });

  it('names cards that share a model by their CUDA index', async () => {
    const twin: CudaGpuDevice = { ...RTX5070TI, cudaIndex: 2 };
    const { fixture } = setup({ gpus: [RTX5070TI, twin] });
    expect(optionLabels(await placementOptions(fixture))).toContain('Split across RTX 5070 Ti (CUDA1) + RTX 5070 Ti (CUDA2)');
  });

  it('shows the flags the placement writes', async () => {
    const split = setup({ command: `${BASE} -dev CUDA0,CUDA1 --tensor-split 27,21 --main-gpu 0` });
    const flags = (el: HTMLElement) => el.querySelector('.run-placement__flags')?.textContent?.trim();
    expect(flags(await render(split.fixture))).toBe('Sets-dev CUDA0,CUDA1  --tensor-split 27,21  --main-gpu 0');
    TestBed.resetTestingModule();
    const all = setup({ command: BASE });
    expect(flags(await render(all.fixture))).toContain('No GPU flags');
  });

  it('shows a device list no option writes as custom, with its flags as written', async () => {
    const flags = (el: HTMLElement) => el.querySelector('.run-placement__flags')?.textContent?.trim();
    for (const device of ['none', 'Vulkan0', 'CUDA0,Vulkan1', 'CUDA0,CUDA5']) {
      TestBed.resetTestingModule();
      const { fixture } = setup({ command: `${BASE} --device ${device}` });
      const el = await render(fixture);
      expect(placementTrigger(el).textContent?.trim(), device).toBe('Custom device list');
      expect(flags(el), device).toBe(`Sets-dev ${device}`);
    }
  });

  it('shows a split that leaves a card out as custom', async () => {
    const third: CudaGpuDevice = { cudaIndex: 2, model: 'NVIDIA GeForce RTX 4060', memoryTotalMb: 8188 };
    const some = setup({ command: `${BASE} -dev CUDA0,CUDA2`, gpus: [RTX5090, RTX5070TI, third] });
    expect(placementTrigger(await render(some.fixture)).textContent?.trim()).toBe('Custom device list');
    TestBed.resetTestingModule();
    const every = setup({ command: `${BASE} -dev CUDA2,CUDA0,CUDA1`, gpus: [RTX5090, RTX5070TI, third] });
    expect(placementTrigger(await render(every.fixture)).textContent?.trim()).toBe('Split across 3 GPUs');
  });

  it('shows a tensor split that applies with no device list', async () => {
    const flags = (el: HTMLElement) => el.querySelector('.run-placement__flags')?.textContent?.trim();
    const all = setup({ command: `${BASE} --tensor-split 3,1` });
    expect(flags(await render(all.fixture))).toBe('Sets--tensor-split 3,1');
    TestBed.resetTestingModule();
    const pinned = setup({ command: `${BASE} -dev CUDA1 --tensor-split 3,1` });
    expect(flags(await render(pinned.fixture))).toBe('Sets-dev CUDA1');
  });
});

describe('the model strip', () => {
  const SPLIT = `${BASE} -dev CUDA0,CUDA1 --tensor-split 27,21`;
  const handle = (el: HTMLElement) => el.querySelector('.run-strip__handle') as HTMLInputElement | null;

  it('shows a split as shares when the model size is unknown, with a handle on the boundary', async () => {
    const { fixture } = setup({ command: SPLIT });
    const el = await render(fixture);
    const labels = [...el.querySelectorAll('.run-strip__labels span')].map((s) => s.textContent?.trim());
    expect(labels).toEqual(['RTX 5090 56%', 'RTX 5070 Ti 44%']);
    expect(handle(el)?.value).toBe('27');
    expect(handle(el)?.max).toBe('47');
  });

  it('keeps the two shares adding up to 100%', async () => {
    const small: CudaGpuDevice = { cudaIndex: 0, model: 'NVIDIA GeForce GTX 1650', memoryTotalMb: 4096 };
    const { fixture } = setup({ command: `${BASE} -dev CUDA0,CUDA1 --tensor-split 1,7`, gpus: [small, { ...small, cudaIndex: 1 }] });
    const el = await render(fixture);
    const labels = [...el.querySelectorAll('.run-strip__labels span')].map((s) => s.textContent?.trim());
    expect(labels).toEqual(['GTX 1650 (CUDA0) 13%', 'GTX 1650 (CUDA1) 87%']);
    expect(handle(el)?.getAttribute('aria-label')).toBe('Share of the model on the GTX 1650 (CUDA0)');
  });

  it('writes the split the handle is dragged to', async () => {
    const { fixture, command } = setup({ command: SPLIT });
    const input = handle(await render(fixture)) as HTMLInputElement;
    input.value = '30';
    input.dispatchEvent(new Event('input'));
    expect(command()).toContain('--tensor-split 30,18');
  });

  it('offers a reset only when the split is off the VRAM ratio', async () => {
    const off = setup({ command: SPLIT });
    const reset = (el: HTMLElement) => el.querySelector('.run-strip__reset') as HTMLButtonElement | null;
    reset(await render(off.fixture))?.click();
    expect(off.store.onManagedGpuOffloadChange).toHaveBeenCalledWith('split');
    TestBed.resetTestingModule();
    const even = setup({ command: `${BASE} -dev CUDA0,CUDA1 --tensor-split 32,16` });
    expect(reset(await render(even.fixture))).toBeNull();
  });

  it('is not shown on one card with no model size', async () => {
    const { fixture } = setup({ command: `${BASE} -dev CUDA1` });
    expect((await render(fixture)).querySelector('.run-strip')).toBeNull();
  });
});

describe('MTP offer', () => {
  const companion: ManagedMtpHead = { companionPath: '/m/mtp-gemma.gguf' };

  it('offers a head on one card, and writes the flags only when asked', async () => {
    const { fixture, store, command } = setup({ head: companion });
    const el = await render(fixture);
    expect(el.querySelector('.run-command__notice--offer')?.textContent).toContain('mtp-gemma.gguf');
    expect(store.setManagedChatRunCommand).not.toHaveBeenCalled();
    offerButton(el)?.click();
    expect(command()).toBe(`${BASE} -dev CUDA1 --spec-type draft-mtp --spec-draft-model /m/mtp-gemma.gguf --spec-draft-n-max 4`);
    expect(offerButton(await render(fixture))).toBeNull();
  });

  it('offers a head inside the model, with no draft model', async () => {
    const { fixture, command } = setup({ head: { companionPath: null } });
    const el = await render(fixture);
    expect(el.querySelector('.run-command__notice--offer')?.textContent).toContain('inside it');
    offerButton(el)?.click();
    expect(command()).toBe(`${BASE} -dev CUDA1 --spec-type draft-mtp --spec-draft-n-max 4`);
  });

  it('is not made on a split, or on every card of several', async () => {
    const split = setup({ head: companion, command: `${BASE} -dev CUDA0,CUDA1 --tensor-split 27,21` });
    expect(offerButton(await render(split.fixture))).toBeNull();
    TestBed.resetTestingModule();
    const all = setup({ head: companion, command: BASE });
    expect(offerButton(await render(all.fixture))).toBeNull();
  });

  it('is made when the only card is used by default', async () => {
    const { fixture } = setup({ head: companion, command: BASE, gpus: [RTX5070TI] });
    expect(offerButton(await render(fixture))).not.toBeNull();
  });

  it('is not made without a head, or when the command already uses one', async () => {
    const none = setup({ head: null });
    expect(offerButton(await render(none.fixture))).toBeNull();
    TestBed.resetTestingModule();
    const on = setup({ head: companion, command: `${BASE} -dev CUDA1 --spec-type draft-mtp` });
    expect(offerButton(await render(on.fixture))).toBeNull();
  });
});

describe('the checks that need the header', () => {
  it('reads the header of the model and of its head', async () => {
    const { fixture, store } = setup({});
    await render(fixture);
    expect(store.loadManagedGgufProfile).toHaveBeenCalledWith('/m/gemma.gguf');
    expect(store.loadManagedGgufProfile).toHaveBeenCalledWith('/m/mtp-gemma.gguf');
  });

  it('sizes each card from the header, with no file size to go on', async () => {
    const { fixture, store } = setup({});
    expect((await render(fixture)).querySelector('.run-vram')).toBeNull();
    store.managedGgufProfile.set({
      contextTrain: 4096,
      embeddingOut: 4096,
      nextnLayers: 0,
      tensorBytes: 4 * 1024 ** 3,
      hostBytes: 0,
      headBytes: 0,
      recurrentStateBytes: 0,
      fullKeys: 8192,
      fullValues: 8192,
      maxFullKey: 1024,
      swaKeys: 0,
      swaValues: 0,
      slidingWindow: 0,
      cacheLengths: [256],
    });
    const gauges = [...(await render(fixture)).querySelectorAll('.run-gauge')].map((g) => g.textContent ?? '');
    expect(gauges).toHaveLength(2);
    expect(gauges[0]).toContain('Not used');
    expect(gauges[1]).toMatch(/RTX 5070 Ti.*About [\d.]+ of 15\.9 GB/);
    expect((await render(fixture)).querySelector('.run-strip__labels')?.textContent).toMatch(/RTX 5070 Ti [\d.]+ GB/);
  });

  it('marks draft-mtp invalid on a model with no head once the header is read', async () => {
    const { fixture, store } = setup({ command: `${BASE} --spec-type draft-mtp`, profile: null });
    const row = (el: HTMLElement) => el.querySelector('.run-flag[data-flag="--spec-type"]');
    expect(row(await render(fixture))?.getAttribute('data-status')).toBe('used');
    store.managedGgufProfile.set(NO_HEAD_PROFILE);
    const el = await render(fixture);
    expect(row(el)?.getAttribute('data-status')).toBe('invalid');
    expect(row(el)?.textContent).toContain('no MTP head');
  });
});

describe('the flags ValkAde sends on every request', () => {
  it('marks -n a fallback at Max output 0 too, where local steps send the default limit', async () => {
    const { fixture } = setup({ command: `${BASE} -n 50000` });
    const el = await render(fixture);
    const row = el.querySelector('[data-flag="-n"]');
    expect(row?.getAttribute('data-status')).toBe('request');
    expect(row?.textContent).toContain('Max output');
  });
});

describe('the command ValkAde starts', () => {
  it('shows the context floor when the command sets no -c', async () => {
    const { fixture } = setup({ command: BASE });
    const el = await render(fixture);
    expect(el.querySelector('.run-command__start code')?.textContent).toContain('--fit-ctx 16384');
    expect(el.querySelector('.run-flag--added[data-flag="--fit-ctx"]')?.textContent).toContain('shrink');
  });

  it('shows no floor when the command sets a -c', async () => {
    const { fixture } = setup({ command: `${BASE} -c 65536` });
    const el = await render(fixture);
    expect(el.querySelector('.run-command__start code')?.textContent).not.toContain('--fit-ctx');
  });

  it('shows the prompt cache limit on a small machine', async () => {
    const { fixture } = setup({ totalRam: 16 * 1024 ** 3 });
    const el = await render(fixture);
    expect(el.querySelector('.run-command__start code')?.textContent).toContain('--cache-ram 2048');
    expect(el.querySelector('.run-flag--added[data-flag="--cache-ram"]')?.textContent).toContain('24 GB');
  });

  it('shows no limit on a bigger machine', async () => {
    const { fixture } = setup({ totalRam: 32 * 1024 ** 3 });
    const el = await render(fixture);
    expect(el.querySelector('.run-command__start code')?.textContent).not.toContain('--cache-ram');
  });
});

describe('--mmproj flag editing', () => {
  const MMPROJ_CATALOG = {
    version: 'b1',
    flags: [{ names: ['-mm', '--mmproj'], valueHint: 'FNAME', choices: null, description: 'path to a multimodal projector file' }],
  };

  it('commits --mmproj immediately after Browse and removes --no-mmproj', async () => {
    const { fixture, electron, command } = setup({ command: `${BASE} --no-mmproj` });
    electron.llamaServerFlagCatalog.mockResolvedValue({ ok: true as const, catalog: MMPROJ_CATALOG });
    electron.openFileDialog.mockResolvedValue('/models/mmproj-BF16.gguf');
    await render(fixture);

    const cmp = fixture.componentInstance as unknown as {
      pickSuggestion(spec: (typeof MMPROJ_CATALOG.flags)[number]): void;
      browseDraft(): Promise<void>;
    };
    cmp.pickSuggestion(MMPROJ_CATALOG.flags[0]!);
    fixture.detectChanges();
    await cmp.browseDraft();

    expect(command()).toContain('--mmproj /models/mmproj-BF16.gguf');
    expect(command()).not.toContain('--no-mmproj');
  });

  it('flushes an uncommitted --mmproj draft before Settings persists', async () => {
    const { fixture, store, electron, command } = setup({ command: BASE });
    electron.llamaServerFlagCatalog.mockResolvedValue({ ok: true as const, catalog: MMPROJ_CATALOG });
    await render(fixture);

    const cmp = fixture.componentInstance as unknown as {
      pickSuggestion(spec: (typeof MMPROJ_CATALOG.flags)[number]): void;
      draftValue: { set(v: string): void };
    };
    cmp.pickSuggestion(MMPROJ_CATALOG.flags[0]!);
    cmp.draftValue.set('/models/mmproj-F16.gguf');

    store.flushBeforePersist();
    expect(command()).toContain('--mmproj /models/mmproj-F16.gguf');
  });

  it('keeps multi-flag pastes intact, ignores empty --mmproj "", and strips --no-mmproj on fixInline', async () => {
    const { fixture, electron, command } = setup({ command: `${BASE} --no-mmproj --mmproj=/models/a.gguf` });
    electron.llamaServerFlagCatalog.mockResolvedValue({ ok: true as const, catalog: MMPROJ_CATALOG });
    await render(fixture);

    const cmp = fixture.componentInstance as unknown as {
      flagQuery: { set(v: string): void };
      onQueryEnter(e: Event): void;
      fixInline(entry: { id: string; name: string; value: string | null }): void;
      analysis(): { entries: { id: string; name: string; value: string | null }[] };
    };
    const inlineEntry = cmp.analysis().entries.find((e) => e.name === '--mmproj')!;
    cmp.fixInline(inlineEntry);
    expect(command()).not.toContain('--no-mmproj');
    expect(command()).toContain('--mmproj /models/a.gguf');

    const beforeEmpty = command();
    cmp.flagQuery.set('--mmproj ""');
    cmp.onQueryEnter({ preventDefault() {} } as Event);
    expect(command()).toBe(beforeEmpty);

    cmp.flagQuery.set('--mmproj /models/b.gguf --ctx-size 8192');
    cmp.onQueryEnter({ preventDefault() {} } as Event);
    expect(command()).toContain('--ctx-size 8192');
  });
});

describe('live VRAM refresh', () => {
  it('refreshes VRAM on process exit, window focus, model switch, and periodic polling while idle', async () => {
    vi.useFakeTimers();
    try {
      const { fixture, store, electron } = setup({});
      electron.llamaServerVramUsage.mockResolvedValue([{ cudaIndex: 0, dedicatedMb: 6000, otherMb: 6000 }]);
      await render(fixture);
      expect(electron.llamaServerVramUsage).toHaveBeenCalledTimes(1);

      electron.llamaServerVramUsage.mockResolvedValue([{ cudaIndex: 0, dedicatedMb: 2000, otherMb: 2000 }]);
      electron.llamaServerProcessExit$.next({ modelId: 'm1', stream: 'chat', code: 0, signal: null });
      await vi.waitFor(() => expect(store.managedVramUsage()[0]?.otherMb).toBe(2000));

      electron.llamaServerVramUsage.mockResolvedValue([{ cudaIndex: 0, dedicatedMb: 1500, otherMb: 1500 }]);
      window.dispatchEvent(new Event('focus'));
      await vi.waitFor(() => expect(store.managedVramUsage()[0]?.otherMb).toBe(1500));

      electron.llamaServerVramUsage.mockResolvedValue([{ cudaIndex: 0, dedicatedMb: 1200, otherMb: 1200 }]);
      store.selectedModel.set({ id: 'm2' });
      fixture.detectChanges();
      await vi.waitFor(() => expect(store.managedVramUsage()[0]?.otherMb).toBe(1200));
      expect(electron.llamaServerVramUsage).toHaveBeenLastCalledWith({ modelId: 'm2' });

      // Even with no server running (idle), periodic polling still refreshes.
      electron.llamaServerVramUsage.mockResolvedValue([{ cudaIndex: 0, dedicatedMb: 800, otherMb: 800 }]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.managedVramUsage()[0]?.otherMb).toBe(800);

      fixture.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the previous reading on a transient empty sample and ignores out-of-order replies', async () => {
    const { fixture, store, electron } = setup({});
    await render(fixture);

    let resolveSlow!: (usage: GpuVramCardUsage[]) => void;
    const slow = new Promise<GpuVramCardUsage[]>((resolve) => {
      resolveSlow = resolve;
    });
    electron.llamaServerVramUsage.mockReturnValueOnce(slow);
    window.dispatchEvent(new Event('focus'));

    electron.llamaServerVramUsage.mockResolvedValueOnce([{ cudaIndex: 0, dedicatedMb: 3000, otherMb: 3000 }]);
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(store.managedVramUsage()[0]?.otherMb).toBe(3000));

    // Stale earlier call resolving late must not overwrite the newer reading.
    resolveSlow([{ cudaIndex: 0, dedicatedMb: 9000, otherMb: 9000 }]);
    await Promise.resolve();
    expect(store.managedVramUsage()[0]?.otherMb).toBe(3000);

    // Transient empty result must not wipe a valid reading while GPUs are present.
    electron.llamaServerVramUsage.mockResolvedValueOnce([]);
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(store.managedVramUsage()[0]?.otherMb).toBe(3000);
    fixture.destroy();
  });

  it('accounts for --mmproj projector bytes in the VRAM gauge when set and drops them when removed', async () => {
    const profile: GgufProfile = {
      contextTrain: 4096,
      embeddingOut: 4096,
      nextnLayers: 0,
      tensorBytes: 4 * 1024 ** 3,
      hostBytes: 0,
      headBytes: 0,
      recurrentStateBytes: 0,
      fullKeys: 8192,
      fullValues: 8192,
      maxFullKey: 1024,
      swaKeys: 0,
      swaValues: 0,
      slidingWindow: 0,
      cacheLengths: [256],
    };
    const { fixture, electron, command } = setup({
      command: `${BASE} -dev CUDA1 --mmproj /m/mmproj.gguf`,
      profile,
    });
    electron.llamaServerGgufSize.mockImplementation(async (payload?: { path: string }) =>
      payload?.path === '/m/mmproj.gguf' ? 2 * 1024 ** 3 : null,
    );
    const withMmproj = (await render(fixture)).querySelectorAll('.run-gauge')[1]?.textContent ?? '';
    expect(withMmproj).toMatch(/About 6\.\d of 15\.9 GB/);

    command.set(`${BASE} -dev CUDA1`);
    const withoutMmproj = (await render(fixture)).querySelectorAll('.run-gauge')[1]?.textContent ?? '';
    expect(withoutMmproj).toMatch(/About 4\.\d of 15\.9 GB/);
  });
});
