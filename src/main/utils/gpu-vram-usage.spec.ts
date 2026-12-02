import { describe, expect, it } from 'vitest';
import {
  aggregateGpuVramSamples,
  assignAdaptersToCudaCards,
  parseGpuVramSample,
  parseNvidiaSmiMemoryUsed,
} from './gpu-vram-usage';

const GB = 1024 * 1024 * 1024;

/** The numbers from a desktop that lagged with nvidia-smi reporting spare memory. */
const SAMPLE = JSON.stringify({
  llama: [467708],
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
  it('sums every process per adapter and separates llama-server', () => {
    const adapters = parseGpuVramSample(SAMPLE);
    const main = adapters.find((a) => a.key.endsWith('ee44'));
    expect(main?.dedicatedMb).toBeCloseTo(35.76 * 1024, 0);
    expect(main?.llamaMb).toBeCloseTo(24.97 * 1024, 0);
    expect(main?.adapterMb).toBeCloseTo(27.95 * 1024, 0);
  });

  it('accepts a lone llama pid, which ConvertTo-Json can emit as a scalar', () => {
    const adapters = parseGpuVramSample(
      JSON.stringify({ llama: 7, samples: [{ i: 'pid_7_luid_0x0_0x1_phys_0', v: GB }] }),
    );
    expect(adapters[0]?.llamaMb).toBe(1024);
  });

  it('returns nothing for output it cannot read', () => {
    expect(parseGpuVramSample('not json')).toEqual([]);
    expect(parseGpuVramSample('{}')).toEqual([]);
  });

  it('merges extra known llama-server PIDs so an exiting server is not counted as other apps', () => {
    const json = JSON.stringify({
      llama: [],
      samples: [
        { i: 'pid_4242_luid_0x00000000_0x0000ee44_phys_0', v: 20 * GB },
        { i: 'pid_100_luid_0x00000000_0x0000ee44_phys_0', v: 2 * GB },
        { i: 'luid_0x00000000_0x0000ee44_phys_0', v: 22 * GB },
      ],
    });
    const adapters = parseGpuVramSample(json, [4242]);
    expect(adapters[0]?.dedicatedMb).toBe(22 * 1024);
    expect(adapters[0]?.llamaMb).toBe(20 * 1024);
  });

  it('keeps idle 0-byte adapters from raw counter aggregation', () => {
    const adapters = aggregateGpuVramSamples(
      [{ i: 'luid_0x00000000_0x0000fcee_phys_0', v: 0 }],
      [],
    );
    expect(adapters).toEqual([{ key: '0x00000000_0x0000fcee', adapterMb: 0, dedicatedMb: 0, llamaMb: 0 }]);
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
  it('matches adapters to cards by used memory, reporting the real allocation', () => {
    const usage = assignAdaptersToCudaCards(parseGpuVramSample(SAMPLE), [
      { cudaIndex: 0, usedMb: 28637 },
      { cudaIndex: 1, usedMb: 11142 },
    ]);
    expect(usage.map((u) => u.cudaIndex)).toEqual([0, 1]);
    expect(usage[0]?.dedicatedMb).toBe(Math.round(35.76 * 1024));
    expect(usage[0]?.otherMb).toBe(Math.round(10.79 * 1024));
    expect(usage[1]?.otherMb).toBe(0);
  });

  it('pairs by model when it can, even when the used memory points at the other card', () => {
    const adapters = [
      { key: 'big', adapterMb: 1000, dedicatedMb: 7000, llamaMb: 0 },
      { key: 'small', adapterMb: 1040, dedicatedMb: 300, llamaMb: 0 },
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
    expect(usage.map((u) => u.dedicatedMb)).toEqual([7000, 300]);
  });

  it('falls back to used memory when no adapter has the card model', () => {
    const adapters = [{ key: 'a', adapterMb: 100, dedicatedMb: 100, llamaMb: 0 }];
    const usage = assignAdaptersToCudaCards(adapters, [{ cudaIndex: 0, usedMb: 100, name: 'RTX 5090' }], new Map());
    expect(usage).toHaveLength(1);
  });

  it('leaves out a card with no adapter close to it', () => {
    const adapters = [{ key: 'a', adapterMb: 1000, dedicatedMb: 1000, llamaMb: 0 }];
    expect(assignAdaptersToCudaCards(adapters, [{ cudaIndex: 0, usedMb: 28000 }])).toEqual([]);
  });

  it('uses each adapter once', () => {
    const adapters = [{ key: 'a', adapterMb: 100, dedicatedMb: 100, llamaMb: 0 }];
    const usage = assignAdaptersToCudaCards(adapters, [
      { cudaIndex: 0, usedMb: 100 },
      { cudaIndex: 1, usedMb: 100 },
    ]);
    expect(usage).toHaveLength(1);
  });

  it('keeps a unique DXGI model match even when WDDM and NVML diverge during load or overcommit', () => {
    const adapters = [
      { key: '0x0_0x1', adapterMb: 28000, dedicatedMb: 34000, llamaMb: 24000 },
      { key: '0x0_0x2', adapterMb: 0, dedicatedMb: 0, llamaMb: 0 },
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
      { cudaIndex: 0, dedicatedMb: 34000, otherMb: 10000 },
      { cudaIndex: 1, dedicatedMb: 0, otherMb: 0 },
    ]);
  });

  it('never pairs an NVIDIA card with an adapter known to belong to another GPU (e.g. iGPU)', () => {
    const adapters = [
      { key: '0x0_0xigpu', adapterMb: 400, dedicatedMb: 400, llamaMb: 0 },
      { key: '0x0_0x5090', adapterMb: 4800, dedicatedMb: 6000, llamaMb: 0 },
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
    expect(usage).toEqual([{ cudaIndex: 0, dedicatedMb: 6000, otherMb: 6000 }]);
  });
});
