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
 * Fallback PowerShell script when in-process PDH counters cannot be opened.
 * Captures llama-server PIDs both before and after sampling so a server exiting mid-sample
 * is not misattributed to desktop/other apps, and keeps 0-byte adapter rows so idle cards stay visible.
 */
const SAMPLE_SCRIPT = [
  '$llamaBefore = @(Get-Process -Name llama-server -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })',
  "$s = (Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Adapter Memory(*)\\Dedicated Usage' -ErrorAction SilentlyContinue).CounterSamples",
  '$llamaAfter = @(Get-Process -Name llama-server -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })',
  '@{ samples = @($s | Where-Object { $_.CookedValue -gt 0 -or $_.InstanceName -notmatch "^pid_" } | ForEach-Object { @{ i = $_.InstanceName; v = $_.CookedValue } }); llama = @($llamaBefore + $llamaAfter | Select-Object -Unique) } | ConvertTo-Json -Compress -Depth 4',
].join('; ');

export interface AdapterUsage {
  key: string;
  /** Adapter counter: lines up with ``nvidia-smi``, which is how adapters are matched to cards. */
  adapterMb: number;
  dedicatedMb: number;
  llamaMb: number;
}

export interface RawGpuCounterSample {
  i?: unknown;
  v?: unknown;
}

const ADAPTER_KEY_RE = /luid_(0x[0-9a-f]+_0x[0-9a-f]+)_phys_\d+/i;
const PROCESS_PID_RE = /^pid_(\d+)_/i;

/** Aggregate raw Windows GPU memory counter samples into per-adapter totals. */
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
    const adapter = adapters.get(key) ?? { key, adapterMb: 0, dedicatedMb: 0, llamaMb: 0 };
    adapters.set(key, adapter);
    const pid = PROCESS_PID_RE.exec(instance)?.[1];
    if (!pid) {
      adapter.adapterMb += mb;
      continue;
    }
    adapter.dedicatedMb += mb;
    if (llama.has(Number(pid))) {
      adapter.llamaMb += mb;
    }
  }
  return [...adapters.values()];
}

/** Parse the fallback PowerShell counter sample JSON into per-adapter totals. */
export function parseGpuVramSample(json: string, extraLlamaPids: readonly number[] = []): AdapterUsage[] {
  let parsed: { samples?: unknown; llama?: unknown };
  try {
    parsed = JSON.parse(json) as { samples?: unknown; llama?: unknown };
  } catch {
    return [];
  }
  const samples = Array.isArray(parsed.samples) ? (parsed.samples as RawGpuCounterSample[]) : [];
  const rawLlama = Array.isArray(parsed.llama) ? parsed.llama : parsed.llama != null ? [parsed.llama] : [];
  const llamaPids: number[] = [];
  for (const pid of [...rawLlama, ...extraLlamaPids]) {
    const n = Number(pid);
    if (Number.isFinite(n)) {
      llamaPids.push(n);
    }
  }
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
 */
export function assignAdaptersToCudaCards(
  adapters: readonly AdapterUsage[],
  cards: readonly CardMemoryUsed[],
  adapterNames: ReadonlyMap<string, string> = new Map(),
): GpuVramCardUsage[] {
  const normalizedNames = new Map<string, string>();
  for (const [luid, name] of adapterNames) {
    const norm = normalizeCardModel(name);
    if (norm) {
      normalizedNames.set(luid.toLowerCase(), norm);
    }
  }

  const free = [...adapters];
  const out: GpuVramCardUsage[] = [];
  const pushMatch = (card: CardMemoryUsed, adapter: AdapterUsage): void => {
    out.push({
      cudaIndex: card.cudaIndex,
      dedicatedMb: Math.round(adapter.dedicatedMb),
      otherMb: Math.max(0, Math.round(adapter.dedicatedMb - adapter.llamaMb)),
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

// --- Native Windows in-process PDH + Toolhelp32 sampling (~6ms, locale-independent) ---

const PDH_FMT_LARGE = 0x00000400;
const PDH_MORE_DATA = 0x800007d2;
const PDH_CSTATUS_VALID_DATA = 0;
const PDH_CSTATUS_NEW_DATA = 1;
// PDH_FMT_COUNTERVALUE_ITEM_W on 64-bit Windows: szName (ptr 8), CStatus (u32 4), pad (4), largeValue (i64 8).
const PDH_ITEM_SIZE_64 = 24;

const TH32CS_SNAPPROCESS = 0x00000002;
// PROCESSENTRY32W on 64-bit Windows: dwSize (568), th32ProcessID at offset 8, szExeFile (WCHAR[260]) at 44..564.
const PROCESSENTRY32W_SIZE_64 = 568;
const PROCESSENTRY32W_PID_OFFSET = 8;
const PROCESSENTRY32W_EXE_OFFSET = 44;
const PROCESSENTRY32W_EXE_END = 564;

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

let CreateToolhelp32Snapshot: (flags: number, pid: number) => unknown;
let Process32FirstW: (hSnapshot: unknown, lppe: Buffer) => number;
let Process32NextW: (hSnapshot: unknown, lppe: Buffer) => number;
let CloseHandle: (hObject: unknown) => number;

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

    const k32 = koffi.load('kernel32.dll');
    CreateToolhelp32Snapshot = k32.func('void *CreateToolhelp32Snapshot(uint32 dwFlags, uint32 th32ProcessID)');
    Process32FirstW = k32.func('int32 Process32FirstW(void *hSnapshot, void *lppe)');
    Process32NextW = k32.func('int32 Process32NextW(void *hSnapshot, void *lppe)');
    CloseHandle = k32.func('int32 CloseHandle(void *hObject)');

    nativeState = 'ready';
    return true;
  } catch {
    nativeState = 'unavailable';
    return false;
  }
}

const ZERO_HANDLE = BigInt(0);
const NEG_ONE_HANDLE = BigInt(-1);
const INVALID_HANDLE_64 = BigInt('0xffffffffffffffff');

function isInvalidWinHandle(handle: unknown): boolean {
  return !handle || handle === ZERO_HANDLE || handle === NEG_ONE_HANDLE || handle === INVALID_HANDLE_64;
}

function listLlamaServerPidsNative(): number[] | null {
  if (!initNativeWin32()) {
    return null;
  }
  const snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (isInvalidWinHandle(snapshot)) {
    return null;
  }
  const entry = Buffer.alloc(PROCESSENTRY32W_SIZE_64);
  entry.writeUInt32LE(PROCESSENTRY32W_SIZE_64, 0);
  const pids: number[] = [];
  try {
    if (Process32FirstW(snapshot, entry)) {
      do {
        const pid = entry.readUInt32LE(PROCESSENTRY32W_PID_OFFSET);
        const raw = entry.toString('utf16le', PROCESSENTRY32W_EXE_OFFSET, PROCESSENTRY32W_EXE_END);
        const nul = raw.indexOf('\0');
        const name = (nul >= 0 ? raw.slice(0, nul) : raw).toLowerCase();
        if (name === 'llama-server.exe' || name === 'llama-server') {
          pids.push(pid);
        }
      } while (Process32NextW(snapshot, entry));
    }
    return pids;
  } catch {
    return null;
  } finally {
    CloseHandle(snapshot);
  }
}

function readPdhCounterArray(hCounter: unknown): { i: string; v: number }[] {
  const size = [0];
  const count = [0];
  let status = PdhGetFormattedCounterArrayW(hCounter, PDH_FMT_LARGE, size, count, null);
  for (let attempt = 0; attempt < 3 && status === PDH_MORE_DATA && size[0]! > 0; attempt += 1) {
    const buf = Buffer.alloc(size[0]!);
    status = PdhGetFormattedCounterArrayW(hCounter, PDH_FMT_LARGE, size, count, buf);
    if (status === 0) {
      const items: { i: string; v: number }[] = [];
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
          items.push({ i: name, v: val });
        }
      }
      return items;
    }
  }
  return [];
}

/**
 * Read per-process and per-adapter dedicated GPU memory via Windows PDH English counters.
 * Works on any Windows display language and runs in ~6ms with no subprocess spawns.
 */
function readPdhGpuSamples(): { i: string; v: number }[] | null {
  if (!initNativeWin32()) {
    return null;
  }
  const qSlot: unknown[] = [null];
  if (PdhOpenQueryW(null, 0, qSlot) !== 0 || !qSlot[0]) {
    return null;
  }
  const hQuery = qSlot[0];
  try {
    const cProc: unknown[] = [null];
    const cAdap: unknown[] = [null];
    const procOk = PdhAddEnglishCounterW(hQuery, '\\GPU Process Memory(*)\\Dedicated Usage', 0, cProc) === 0;
    const adapOk = PdhAddEnglishCounterW(hQuery, '\\GPU Adapter Memory(*)\\Dedicated Usage', 0, cAdap) === 0;
    if (!procOk || !adapOk) {
      return null;
    }
    if (PdhCollectQueryData(hQuery) !== 0) {
      return null;
    }
    return [...readPdhCounterArray(cProc[0]), ...readPdhCounterArray(cAdap[0])];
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

async function readUsage(extraLlamaPids: readonly number[] = []): Promise<GpuVramCardUsage[]> {
  try {
    const names = new Map(enumerateGpus().flatMap((gpu) => (gpu.model ? [[gpu.luid, gpu.model] as const] : [])));

    // Fast in-process path: PDH English counters + Toolhelp32 + NVML (~6ms, virtually atomic).
    const pidsBefore = listLlamaServerPidsNative();
    const pdhSamples = pidsBefore !== null ? readPdhGpuSamples() : null;
    const pidsAfter = pdhSamples !== null ? listLlamaServerPidsNative() : null;
    if (pdhSamples !== null && pidsBefore !== null && pidsAfter !== null) {
      const cards = await readCudaCardsMemoryUsed();
      if (!cards.length) {
        return [];
      }
      const llamaPids = new Set<number>([...pidsBefore, ...pidsAfter, ...extraLlamaPids]);
      return assignAdaptersToCudaCards(aggregateGpuVramSamples(pdhSamples, llamaPids), cards, names);
    }

    // Fallback when PDH counters are unavailable: run PowerShell first, then read card usage
    // immediately after so the two readings are not skewed by PowerShell's 2-4s startup time.
    const sample = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SAMPLE_SCRIPT]);
    const cards = await readCudaCardsMemoryUsed();
    if (!cards.length) {
      return [];
    }
    return assignAdaptersToCudaCards(parseGpuVramSample(sample, extraLlamaPids), cards, names);
  } catch {
    return [];
  }
}

export interface SampleGpuVramOptions {
  /** Additional PIDs known to be llama-server (e.g. managed or stopping processes). */
  extraLlamaPids?: readonly number[];
  /** Bypass the short deduplication cache. */
  fresh?: boolean;
}

let cached: { at: number; usage: Promise<GpuVramCardUsage[]> } | null = null;

/** Drop any cached VRAM sample so the next call takes a fresh reading immediately. */
export function invalidateGpuVramUsageCache(): void {
  cached = null;
}

/** VRAM allocated on each NVIDIA card, by every process. Windows only; elsewhere it's empty. */
export function sampleGpuVramUsage(opts?: SampleGpuVramOptions): Promise<GpuVramCardUsage[]> {
  if (process.platform !== 'win32') {
    return Promise.resolve([]);
  }
  const now = Date.now();
  if (!opts?.fresh && cached && now - cached.at < SAMPLE_CACHE_MS) {
    return cached.usage;
  }
  const usage = readUsage(opts?.extraLlamaPids).then((result) => {
    // Do not poison the cache with an empty transient failure.
    if (result.length === 0 && cached?.usage === usage) {
      cached = null;
    }
    return result;
  });
  cached = { at: now, usage };
  return usage;
}
