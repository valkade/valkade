import { execFile } from 'node:child_process';
import * as koffi from 'koffi';
import type { GpuVramCardUsage } from '../../shared';
import { enumerateGpus } from './dxgi-gpu';
import { listNvidiaCudaMemoryUsed } from './nvml-gpu';

const SAMPLE_TIMEOUT_MS = 10_000;
/** Deduplicate bursts within the same tick without holding stale readings across transitions. */
const SAMPLE_CACHE_MS = 500;
const MIB = 1024 * 1024;

/**
 * Within this much of its size, a card is full: under pressure Windows fills it to about 150 MB
 * short of what DXGI reports before it moves anything out.
 */
const FULL_CARD_MARGIN_MB = 1024;

/**
 * Fallback PowerShell script when in-process PDH counters cannot be opened. Keeps 0-byte adapter rows
 * so idle cards stay visible.
 */
const SAMPLE_SCRIPT = [
  "$s = (Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Adapter Memory(*)\\Dedicated Usage','\\GPU Adapter Memory(*)\\Shared Usage','\\GPU Adapter Memory(*)\\Total Committed' -ErrorAction SilentlyContinue).CounterSamples",
  '@{ samples = @($s | Where-Object { $_.CookedValue -gt 0 -or $_.InstanceName -notmatch "^pid_" } | ForEach-Object { @{ i = $_.InstanceName; v = $_.CookedValue; c = $_.Path.Split([char]92)[-1] } }) } | ConvertTo-Json -Compress -Depth 4',
].join('; ');

export interface AdapterUsage {
  key: string;
  /** VRAM in use on the adapter: lines up with ``nvidia-smi``, and never passes the card's size. */
  adapterMb: number;
  /** Everything promised to the adapter, including what Windows has moved to system RAM. */
  committedMb: number;
  /** System RAM the GPU reads directly, which ``committedMb`` includes. */
  sharedMb: number;
  /** Held by the ``llama-server`` processes being left out of the other apps. */
  llamaMb: number;
}

export interface RawGpuCounterSample {
  i?: unknown;
  v?: unknown;
  /** Counter name, any case. Missing means ``Dedicated Usage``. */
  c?: unknown;
}

const ADAPTER_KEY_RE = /luid_(0x[0-9a-f]+_0x[0-9a-f]+)_phys_\d+/i;
const PROCESS_PID_RE = /^pid_(\d+)_/i;

/**
 * Aggregate raw Windows GPU memory counter samples into per-adapter totals. Per-process figures are
 * only read for ``llamaPids``: graphics processes count surfaces they share and can report gigabytes
 * they don't hold, so adding every process up overshoots the card several times over.
 */
export function aggregateGpuVramSamples(
  samples: readonly RawGpuCounterSample[],
  llamaPids: Iterable<number>,
): AdapterUsage[] {
  const llama = new Set(llamaPids);
  const adapters = new Map<string, AdapterUsage>();
  for (const sample of samples) {
    const instance = String(sample.i ?? '');
    const key = ADAPTER_KEY_RE.exec(instance)?.[1]?.toLowerCase();
    const mb = Number(sample.v) / MIB;
    if (!key || !Number.isFinite(mb) || mb < 0) {
      continue;
    }
    const adapter = adapters.get(key) ?? { key, adapterMb: 0, committedMb: 0, sharedMb: 0, llamaMb: 0 };
    adapters.set(key, adapter);
    const pid = PROCESS_PID_RE.exec(instance)?.[1];
    if (pid) {
      if (llama.has(Number(pid))) {
        adapter.llamaMb += mb;
      }
      continue;
    }
    const counter = String(sample.c ?? 'dedicated usage').toLowerCase();
    if (counter === 'dedicated usage') {
      adapter.adapterMb += mb;
    } else if (counter === 'total committed') {
      adapter.committedMb += mb;
    } else if (counter === 'shared usage') {
      adapter.sharedMb += mb;
    }
  }
  return [...adapters.values()];
}

/** Parse the fallback PowerShell counter sample JSON into per-adapter totals. */
export function parseGpuVramSample(json: string, llamaPids: readonly number[] = []): AdapterUsage[] {
  let parsed: { samples?: unknown };
  try {
    parsed = JSON.parse(json) as { samples?: unknown };
  } catch {
    return [];
  }
  const samples = Array.isArray(parsed?.samples) ? (parsed.samples as RawGpuCounterSample[]) : [];
  return aggregateGpuVramSamples(samples, llamaPids);
}

interface CardMemoryUsed {
  cudaIndex: number;
  usedMb: number;
  name?: string;
}

/** Parse ``nvidia-smi --query-gpu=index,memory.used,name --format=csv,noheader,nounits``. */
export function parseNvidiaSmiMemoryUsed(csv: string): CardMemoryUsed[] {
  const out: CardMemoryUsed[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const [index, used, name] = line.split(',').map((part) => part.trim());
    const cudaIndex = Number.parseInt(index ?? '', 10);
    const usedMb = Number.parseInt(used ?? '', 10);
    if (Number.isFinite(cudaIndex) && Number.isFinite(usedMb)) {
      out.push(name ? { cudaIndex, usedMb, name } : { cudaIndex, usedMb });
    }
  }
  return out;
}

function normalizeCardModel(model: string | undefined): string {
  return (model ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Windows names adapters by LUID and NVML / ``nvidia-smi`` by CUDA index.
 *
 * 1. When DXGI ``adapterNames`` uniquely identify a card's model (one card + one adapter of that
 *    model), pair them directly regardless of instantaneous memory deltas (WDDM paging, NVML
 *    reserved-memory offsets, or mid-load allocations).
 * 2. Never pair a card with an adapter whose known DXGI model name is a different model (e.g. an
 *    AMD/Intel iGPU or Microsoft Basic Render Driver).
 * 3. For identical twin cards or unnamed adapters, pair busiest cards with their closest adapter
 *    within tolerance.
 *
 * ``adapterSizesMb`` is each adapter's DXGI dedicated memory. Committed memory past the used total
 * only counts on a card that is full: Windows also trims background apps while a card has room, which
 * leaves an idle desktop with about 1.5 GB committed that it doesn't hold.
 */
export function assignAdaptersToCudaCards(
  adapters: readonly AdapterUsage[],
  cards: readonly CardMemoryUsed[],
  adapterNames: ReadonlyMap<string, string> = new Map(),
  adapterSizesMb: ReadonlyMap<string, number> = new Map(),
): GpuVramCardUsage[] {
  const normalizedNames = new Map<string, string>();
  for (const [luid, name] of adapterNames) {
    const norm = normalizeCardModel(name);
    if (norm) {
      normalizedNames.set(luid.toLowerCase(), norm);
    }
  }
  const sizes = new Map([...adapterSizesMb].map(([luid, mb]) => [luid.toLowerCase(), mb] as const));

  const free = [...adapters];
  const out: GpuVramCardUsage[] = [];
  const pushMatch = (card: CardMemoryUsed, adapter: AdapterUsage): void => {
    const sizeMb = sizes.get(adapter.key);
    const full = sizeMb !== undefined && adapter.adapterMb >= sizeMb - FULL_CARD_MARGIN_MB;
    const askedMb = full ? Math.max(adapter.adapterMb, adapter.committedMb - adapter.sharedMb) : adapter.adapterMb;
    out.push({
      cudaIndex: card.cudaIndex,
      dedicatedMb: Math.round(askedMb),
      otherMb: Math.max(0, Math.round(adapter.adapterMb - adapter.llamaMb)),
    });
  };

  // Pass 1: unambiguous unique model matches.
  const cardModelCounts = new Map<string, number>();
  for (const card of cards) {
    const model = normalizeCardModel(card.name);
    if (model) {
      cardModelCounts.set(model, (cardModelCounts.get(model) ?? 0) + 1);
    }
  }
  const adapterModelCounts = new Map<string, number>();
  for (const adapter of free) {
    const model = normalizedNames.get(adapter.key) ?? '';
    if (model) {
      adapterModelCounts.set(model, (adapterModelCounts.get(model) ?? 0) + 1);
    }
  }

  const remainingCards: CardMemoryUsed[] = [];
  for (const card of cards) {
    const model = normalizeCardModel(card.name);
    if (model && cardModelCounts.get(model) === 1 && adapterModelCounts.get(model) === 1) {
      const idx = free.findIndex((adapter) => normalizedNames.get(adapter.key) === model);
      if (idx >= 0) {
        const [adapter] = free.splice(idx, 1) as [AdapterUsage];
        pushMatch(card, adapter);
        continue;
      }
    }
    remainingCards.push(card);
  }

  // Pass 2: twin cards sharing a model name, or adapters without known DXGI names.
  for (const card of remainingCards.sort((a, b) => b.usedMb - a.usedMb)) {
    const cardModel = normalizeCardModel(card.name);
    const sameModel = (adapter: AdapterUsage): boolean =>
      !!cardModel && normalizedNames.get(adapter.key) === cardModel;
    const conflictingModel = (adapter: AdapterUsage): boolean => {
      const adapterModel = normalizedNames.get(adapter.key) ?? '';
      return !!cardModel && !!adapterModel && adapterModel !== cardModel;
    };
    const anyNamed = !!cardModel && free.some(sameModel);
    let best = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    free.forEach((adapter, i) => {
      if (conflictingModel(adapter)) {
        return;
      }
      if (anyNamed && !sameModel(adapter)) {
        return;
      }
      const gap = Math.abs(adapter.adapterMb - card.usedMb);
      if (gap < bestGap) {
        best = i;
        bestGap = gap;
      }
    });
    if (best < 0 || (!anyNamed && bestGap > Math.max(1024, card.usedMb * 0.15))) {
      continue;
    }
    const [adapter] = free.splice(best, 1) as [AdapterUsage];
    pushMatch(card, adapter);
  }

  return out.sort((a, b) => a.cudaIndex - b.cudaIndex);
}

// --- Native Windows in-process PDH sampling (~6ms, locale-independent) ---

const PDH_FMT_LARGE = 0x00000400;
const PDH_MORE_DATA = 0x800007d2;
const PDH_CSTATUS_VALID_DATA = 0;
const PDH_CSTATUS_NEW_DATA = 1;
// PDH_FMT_COUNTERVALUE_ITEM_W on 64-bit Windows: szName (ptr 8), CStatus (u32 4), pad (4), largeValue (i64 8).
const PDH_ITEM_SIZE_64 = 24;

const PDH_COUNTERS = [
  ['GPU Process Memory', 'Dedicated Usage'],
  ['GPU Adapter Memory', 'Dedicated Usage'],
  ['GPU Adapter Memory', 'Shared Usage'],
  ['GPU Adapter Memory', 'Total Committed'],
] as const;

type NativeState = 'uninitialized' | 'ready' | 'unavailable';
let nativeState: NativeState = 'uninitialized';

let PdhOpenQueryW: (dataSource: string | null, userData: number, phQuery: unknown[]) => number;
let PdhAddEnglishCounterW: (hQuery: unknown, path: string, userData: number, phCounter: unknown[]) => number;
let PdhCollectQueryData: (hQuery: unknown) => number;
let PdhGetFormattedCounterArrayW: (
  hCounter: unknown,
  format: number,
  bufSize: number[],
  itemCount: number[],
  buf: Buffer | null,
) => number;
let PdhCloseQuery: (hQuery: unknown) => number;

function initNativeWin32(): boolean {
  if (nativeState !== 'uninitialized') {
    return nativeState === 'ready';
  }
  if (process.platform !== 'win32' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    nativeState = 'unavailable';
    return false;
  }
  try {
    const pdh = koffi.load('pdh.dll');
    PdhOpenQueryW = pdh.func('uint32 PdhOpenQueryW(str16 szDataSource, uintptr_t dwUserData, _Out_ void **phQuery)');
    PdhAddEnglishCounterW = pdh.func(
      'uint32 PdhAddEnglishCounterW(void *hQuery, str16 szFullCounterPath, uintptr_t dwUserData, _Out_ void **phCounter)',
    );
    PdhCollectQueryData = pdh.func('uint32 PdhCollectQueryData(void *hQuery)');
    PdhGetFormattedCounterArrayW = pdh.func(
      'uint32 PdhGetFormattedCounterArrayW(void *hCounter, uint32 dwFormat, _Inout_ uint32 *lpdwBufferSize, _Inout_ uint32 *lpdwItemCount, void *ItemBuffer)',
    );
    PdhCloseQuery = pdh.func('uint32 PdhCloseQuery(void *hQuery)');

    nativeState = 'ready';
    return true;
  } catch {
    nativeState = 'unavailable';
    return false;
  }
}

interface PdhSample {
  i: string;
  v: number;
  c: string;
}

function readPdhCounterArray(hCounter: unknown, counter: string): PdhSample[] {
  const size = [0];
  const count = [0];
  let status = PdhGetFormattedCounterArrayW(hCounter, PDH_FMT_LARGE, size, count, null);
  for (let attempt = 0; attempt < 3 && status === PDH_MORE_DATA && size[0]! > 0; attempt += 1) {
    const buf = Buffer.alloc(size[0]!);
    status = PdhGetFormattedCounterArrayW(hCounter, PDH_FMT_LARGE, size, count, buf);
    if (status === 0) {
      const items: PdhSample[] = [];
      for (let i = 0; i < count[0]!; i += 1) {
        const off = i * PDH_ITEM_SIZE_64;
        const cstatus = buf.readUInt32LE(off + 8);
        if (cstatus !== PDH_CSTATUS_VALID_DATA && cstatus !== PDH_CSTATUS_NEW_DATA) {
          continue;
        }
        const val = Number(buf.readBigInt64LE(off + 16));
        if (!Number.isFinite(val) || val < 0) {
          continue;
        }
        const name = koffi.decode(buf, off, 'str16') as string;
        if (name) {
          items.push({ i: name, v: val, c: counter });
        }
      }
      return items;
    }
  }
  return [];
}

/**
 * Read GPU memory through Windows PDH English counters: what each process holds, and each adapter's
 * used, shared and committed totals. Works on any Windows display language and runs in ~6ms with no
 * subprocess spawns.
 */
function readPdhGpuSamples(): PdhSample[] | null {
  if (!initNativeWin32()) {
    return null;
  }
  const qSlot: unknown[] = [null];
  if (PdhOpenQueryW(null, 0, qSlot) !== 0 || !qSlot[0]) {
    return null;
  }
  const hQuery = qSlot[0];
  try {
    const counters: { name: string; slot: unknown[] }[] = [];
    for (const [object, name] of PDH_COUNTERS) {
      const slot: unknown[] = [null];
      if (PdhAddEnglishCounterW(hQuery, `\\${object}(*)\\${name}`, 0, slot) !== 0) {
        return null;
      }
      counters.push({ name, slot });
    }
    if (PdhCollectQueryData(hQuery) !== 0) {
      return null;
    }
    return counters.flatMap(({ name, slot }) => readPdhCounterArray(slot[0], name));
  } catch {
    return null;
  } finally {
    PdhCloseQuery(hQuery);
  }
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: SAMPLE_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

async function readCudaCardsMemoryUsed(): Promise<CardMemoryUsed[]> {
  const fromNvml = listNvidiaCudaMemoryUsed();
  if (fromNvml.length > 0) {
    return fromNvml;
  }
  try {
    const smi = await run('nvidia-smi', ['--query-gpu=index,memory.used,name', '--format=csv,noheader,nounits']);
    return parseNvidiaSmiMemoryUsed(smi);
  } catch {
    return [];
  }
}

async function readUsage(llamaPids: readonly number[]): Promise<GpuVramCardUsage[]> {
  try {
    const gpus = enumerateGpus();
    const names = new Map(gpus.flatMap((gpu) => (gpu.model ? [[gpu.luid, gpu.model] as const] : [])));
    const sizes = new Map(gpus.flatMap((gpu) => (gpu.memoryTotalMb ? [[gpu.luid, gpu.memoryTotalMb] as const] : [])));

    // Fast in-process path: PDH English counters + NVML (~6ms, virtually atomic).
    const pdhSamples = readPdhGpuSamples();
    if (pdhSamples !== null) {
      const cards = await readCudaCardsMemoryUsed();
      if (!cards.length) {
        return [];
      }
      return assignAdaptersToCudaCards(aggregateGpuVramSamples(pdhSamples, llamaPids), cards, names, sizes);
    }

    // Fallback when PDH counters are unavailable: run PowerShell first, then read card usage
    // immediately after so the two readings are not skewed by PowerShell's 2-4s startup time.
    const sample = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SAMPLE_SCRIPT]);
    const cards = await readCudaCardsMemoryUsed();
    if (!cards.length) {
      return [];
    }
    return assignAdaptersToCudaCards(parseGpuVramSample(sample, llamaPids), cards, names, sizes);
  } catch {
    return [];
  }
}

export interface SampleGpuVramOptions {
  /**
   * ``llama-server`` processes whose VRAM doesn't count as other apps: the server a command would
   * replace, and servers on their way out. Every other process, another ``llama-server`` included,
   * holds memory the command has to share.
   */
  llamaPids?: readonly number[];
  /** Bypass the short deduplication cache. */
  fresh?: boolean;
}

let cached: { at: number; key: string; usage: Promise<GpuVramCardUsage[]> } | null = null;

/** Drop any cached VRAM sample so the next call takes a fresh reading immediately. */
export function invalidateGpuVramUsageCache(): void {
  cached = null;
}

/** VRAM in use on each NVIDIA card, by every process. Windows only; elsewhere it's empty. */
export function sampleGpuVramUsage(opts?: SampleGpuVramOptions): Promise<GpuVramCardUsage[]> {
  if (process.platform !== 'win32') {
    return Promise.resolve([]);
  }
  const llamaPids = [...new Set(opts?.llamaPids ?? [])].sort((a, b) => a - b);
  // Another caller's sample left out different servers.
  const key = llamaPids.join(',');
  const now = Date.now();
  if (!opts?.fresh && cached && cached.key === key && now - cached.at < SAMPLE_CACHE_MS) {
    return cached.usage;
  }
  const usage = readUsage(llamaPids).then((result) => {
    // Do not poison the cache with an empty transient failure.
    if (result.length === 0 && cached?.usage === usage) {
      cached = null;
    }
    return result;
  });
  cached = { at: now, key, usage };
  return usage;
}
