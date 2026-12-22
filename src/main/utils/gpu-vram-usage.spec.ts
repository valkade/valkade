import { describe, expect, it } from 'vitest';
import {
  aggregateGpuVramSamples,
  assignAdaptersToCudaCards,
  parseGpuVramSample,
  parseNvidiaSmiMemoryUsed,
} from './gpu-vram-usage';

const GB = 1024 * 1024 * 1024;

/** The numbers from a desktop that lagged with nvidia-smi reporting spare memory. */
const LLAMA_PID = 467708;
const SAMPLE = JSON.stringify({
  samples: [
    { i: 'pid_467708_luid_0x00000000_0x0000ee44_phys_0', v: 24.97 * GB },
    { i: 'pid_467708_luid_0x00000000_0x0001052a_phys_0', v: 10.88 * GB },
    { i: 'pid_349284_luid_0x00000000_0x0000ee44_phys_0', v: 8.61 * GB },
    { i: 'pid_1748_luid_0x00000000_0x0000ee44_phys_0', v: 2.18 * GB },
    { i: 'luid_0x00000000_0x0000ee44_phys_0', v: 27.95 * GB },
    { i: 'luid_0x00000000_0x0001052a_phys_0', v: 10.89 * GB },
  ],
});

describe('parseGpuVramSample', () => {
  it('reads the adapter total and separates llama-server', () => {
    const adapters = parseGpuVramSample(SAMPLE, [LLAMA_PID]);
    const main = adapters.find((a) => a.key.endsWith('ee44'));
    expect(main?.llamaMb).toBeCloseTo(24.97 * 1024, 0);
    expect(main?.adapterMb).toBeCloseTo(27.95 * 1024, 0);
  });

  it('returns nothing for output it cannot read', () => {
    expect(parseGpuVramSample('not json')).toEqual([]);
    expect(parseGpuVramSample('{}')).toEqual([]);
  });

  it('leaves out only the servers it is given, so another model on the card still counts', () => {
    const json = JSON.stringify({
      samples: [
        { i: 'pid_4242_luid_0x00000000_0x0000ee44_phys_0', v: 20 * GB },
        // Another preset's llama-server, still running beside this one.
        { i: 'pid_5151_luid_0x00000000_0x0000ee44_phys_0', v: 6 * GB },
        { i: 'luid_0x00000000_0x0000ee44_phys_0', v: 28 * GB },
      ],
    });
    const [adapter] = parseGpuVramSample(json, [4242]);
    expect(adapter?.llamaMb).toBe(20 * 1024);
    const [usage] = assignAdaptersToCudaCards(parseGpuVramSample(json, [4242]), [{ cudaIndex: 0, usedMb: 28 * 1024 }]);
    expect(usage?.otherMb).toBe(8 * 1024);
  });

  it('ignores counters it does not know rather than counting them as used memory', () => {
    const [adapter] = aggregateGpuVramSamples(
      [
        { i: 'luid_0x0_0x1_phys_0', v: 2 * GB },
        { i: 'luid_0x0_0x1_phys_0', v: 9 * GB, c: 'Dedizierte Nutzung' },
      ],
      [],
    );
    expect(adapter?.adapterMb).toBe(2 * 1024);
  });

  it('keeps idle 0-byte adapters from raw counter aggregation', () => {
    const adapters = aggregateGpuVramSamples(
      [{ i: 'luid_0x00000000_0x0000fcee_phys_0', v: 0 }],
      [],
    );
    expect(adapters).toEqual([
      { key: '0x00000000_0x0000fcee', adapterMb: 0, committedMb: 0, sharedMb: 0, llamaMb: 0 },
    ]);
  });

  it('keeps the committed and shared adapter counters apart from used memory', () => {
    const [adapter] = aggregateGpuVramSamples(
      [
        { i: 'luid_0x0_0x1_phys_0', v: 15 * GB, c: 'Dedicated Usage' },
        { i: 'luid_0x0_0x1_phys_0', v: GB, c: 'shared usage' },
        { i: 'luid_0x0_0x1_phys_0', v: 20 * GB, c: 'total committed' },
      ],
      [],
    );
    expect(adapter).toMatchObject({ adapterMb: 15 * 1024, sharedMb: 1024, committedMb: 20 * 1024 });
  });
});

describe('parseNvidiaSmiMemoryUsed', () => {
  it('reads index and used memory, skipping junk', () => {
    expect(parseNvidiaSmiMemoryUsed('0, 28637\r\n1, 11142\n\nbad line\n')).toEqual([
      { cudaIndex: 0, usedMb: 28637 },
      { cudaIndex: 1, usedMb: 11142 },
    ]);
  });

  it('reads the card model when it is queried', () => {
    expect(parseNvidiaSmiMemoryUsed('0, 28637, NVIDIA GeForce RTX 5090\n')).toEqual([
      { cudaIndex: 0, usedMb: 28637, name: 'NVIDIA GeForce RTX 5090' },
    ]);
  });
});

describe('assignAdaptersToCudaCards', () => {
  it('matches adapters to cards by used memory, reporting what each card really holds', () => {
    const usage = assignAdaptersToCudaCards(parseGpuVramSample(SAMPLE, [LLAMA_PID]), [
      { cudaIndex: 0, usedMb: 28637 },
      { cudaIndex: 1, usedMb: 11142 },
    ]);
    expect(usage.map((u) => u.cudaIndex)).toEqual([0, 1]);
    // The processes add up to 35.76 GB, more than a 32 GB card holds; the adapter says 27.95.
    expect(usage[0]?.dedicatedMb).toBe(Math.round(27.95 * 1024));
    expect(usage[0]?.otherMb).toBe(Math.round(2.98 * 1024));
    expect(usage[1]?.otherMb).toBe(Math.round(0.01 * 1024));
  });

  // Two llama-servers stacked on a 16 GB RTX 5070 Ti, whose DXGI size is 15995 MB.
  it('reports committed memory past the used total on a full card, so an overcommitted card shows', () => {
    const adapters = [{ key: 'a', adapterMb: 15_855, committedMb: 19_570, sharedMb: 183, llamaMb: 15_611 }];
    const sizes = new Map([['A', 15_995]]);
    const usage = assignAdaptersToCudaCards(adapters, [{ cudaIndex: 1, usedMb: 15_848 }], new Map(), sizes);
    expect(usage).toEqual([{ cudaIndex: 1, dedicatedMb: 19_387, otherMb: 244 }]);
  });

  // An idle RTX 5090 driving the desktop: Windows has trimmed background apps while the card has room.
  it('reports what a card with room holds, not what Windows trimmed from background apps', () => {
    const adapters = [{ key: 'a', adapterMb: 8_966, committedMb: 10_463, sharedMb: 232, llamaMb: 0 }];
    const cards = [{ cudaIndex: 0, usedMb: 8_942 }];
    expect(assignAdaptersToCudaCards(adapters, cards, new Map(), new Map([['a', 32_187]]))[0]?.dedicatedMb).toBe(8_966);
    // A card it can't size is never called full.
    expect(assignAdaptersToCudaCards(adapters, cards)[0]?.dedicatedMb).toBe(8_966);
  });

  it('pairs by model when it can, even when the used memory points at the other card', () => {
    const adapters = [
      { key: 'big', adapterMb: 1000, committedMb: 0, sharedMb: 0, llamaMb: 0 },
      { key: 'small', adapterMb: 1040, committedMb: 0, sharedMb: 0, llamaMb: 0 },
    ];
    const names = new Map([
      ['big', 'RTX 5090'],
      ['small', 'RTX 5070 Ti'],
    ]);
    const usage = assignAdaptersToCudaCards(
      adapters,
      [
        { cudaIndex: 0, usedMb: 1040, name: 'RTX 5090' },
        { cudaIndex: 1, usedMb: 1000, name: 'RTX 5070 Ti' },
      ],
      names,
    );
    expect(usage.map((u) => u.dedicatedMb)).toEqual([1000, 1040]);
  });

  it('falls back to used memory when no adapter has the card model', () => {
    const adapters = [{ key: 'a', adapterMb: 100, committedMb: 0, sharedMb: 0, llamaMb: 0 }];
    const usage = assignAdaptersToCudaCards(adapters, [{ cudaIndex: 0, usedMb: 100, name: 'RTX 5090' }], new Map());
    expect(usage).toHaveLength(1);
  });

  it('leaves out a card with no adapter close to it', () => {
    const adapters = [{ key: 'a', adapterMb: 1000, committedMb: 0, sharedMb: 0, llamaMb: 0 }];
    expect(assignAdaptersToCudaCards(adapters, [{ cudaIndex: 0, usedMb: 28000 }])).toEqual([]);
  });

  it('uses each adapter once', () => {
    const adapters = [{ key: 'a', adapterMb: 100, committedMb: 0, sharedMb: 0, llamaMb: 0 }];
    const usage = assignAdaptersToCudaCards(adapters, [
      { cudaIndex: 0, usedMb: 100 },
      { cudaIndex: 1, usedMb: 100 },
    ]);
    expect(usage).toHaveLength(1);
  });

  it('keeps a unique DXGI model match even when WDDM and NVML diverge during load or overcommit', () => {
    const adapters = [
      { key: '0x0_0x1', adapterMb: 28000, committedMb: 0, sharedMb: 0, llamaMb: 24000 },
      { key: '0x0_0x2', adapterMb: 0, committedMb: 0, sharedMb: 0, llamaMb: 0 },
    ];
    const names = new Map([
      ['0x0_0x1', 'NVIDIA GeForce RTX 5090'],
      ['0x0_0x2', 'NVIDIA GeForce RTX 5070 Ti'],
    ]);
    const usage = assignAdaptersToCudaCards(
      adapters,
      [
        { cudaIndex: 0, usedMb: 5000, name: 'nvidia  geforce rtx 5090' },
        { cudaIndex: 1, usedMb: 300, name: 'NVIDIA GeForce RTX 5070 Ti' },
      ],
      names,
    );
    expect(usage).toEqual([
      { cudaIndex: 0, dedicatedMb: 28000, otherMb: 4000 },
      { cudaIndex: 1, dedicatedMb: 0, otherMb: 0 },
    ]);
  });

  it('never pairs an NVIDIA card with an adapter known to belong to another GPU (e.g. iGPU)', () => {
    const adapters = [
      { key: '0x0_0xigpu', adapterMb: 400, committedMb: 0, sharedMb: 0, llamaMb: 0 },
      { key: '0x0_0x5090', adapterMb: 4800, committedMb: 0, sharedMb: 0, llamaMb: 0 },
    ];
    const names = new Map([
      ['0x0_0xigpu', 'AMD Radeon(TM) Graphics'],
      ['0x0_0x5090', 'NVIDIA GeForce RTX 5090'],
    ]);
    const usage = assignAdaptersToCudaCards(
      adapters,
      [
        { cudaIndex: 0, usedMb: 4800, name: 'NVIDIA GeForce RTX 5090' },
        { cudaIndex: 1, usedMb: 300, name: 'NVIDIA GeForce RTX 5070 Ti' },
      ],
      names,
    );
    expect(usage).toEqual([{ cudaIndex: 0, dedicatedMb: 4800, otherMb: 4800 }]);
  });
});
