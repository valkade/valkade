import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { HuggingFaceModelFile } from '../../../shared';

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '', isPackaged: false },
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) =>
      handlers.set(channel, handler),
  },
}));
vi.mock('../assert-trusted-renderer', () => ({ assertTrustedAppRenderer: () => undefined }));
vi.mock('../../config/load-save', () => ({ secretStorageMode: () => 'plain' }));
vi.mock('../../state', () => ({ mainState: {} }));

import { registerModelManagerIpc } from './model-manager';

async function listFiles(names: string[]): Promise<HuggingFaceModelFile[]> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      /\/tree\//.test(String(url))
        ? new Response(JSON.stringify(names.map((path) => ({ path, size: 1, type: 'file' }))))
        : new Response(JSON.stringify({ sha: 'abc', siblings: names.map((rfilename) => ({ rfilename })) })),
    ),
  );
  const res = (await handlers.get('model-manager:list-hf-files')?.({ sender: {} }, { id: 'org/repo' })) as {
    ok: boolean;
    files: HuggingFaceModelFile[];
  };
  expect(res.ok).toBe(true);
  return res.files;
}

describe('the quant files of a repo', () => {
  beforeEach(() => {
    handlers.clear();
    registerModelManagerIpc();
  });

  it('list a draft head after the models, with its role', async () => {
    const files = await listFiles(['eagle3-gpt-oss-20b-BF16.gguf', 'eagle3-gpt-oss-20b-Q8_0.gguf', 'gpt-oss-20b-MXFP4.gguf']);
    expect(files.map((f) => [f.fileName, f.role])).toEqual([
      ['gpt-oss-20b-MXFP4.gguf', undefined],
      ['eagle3-gpt-oss-20b-BF16.gguf', 'draft'],
      ['eagle3-gpt-oss-20b-Q8_0.gguf', 'draft'],
    ]);
  });

  it('tell a head named with its kind in the middle from the model beside it', async () => {
    const files = await listFiles(['laguna-s-2.1-DFlash-BF16.gguf', 'laguna-s-2.1-Q4_K_M.gguf']);
    expect(files.map((f) => [f.fileName, f.role])).toEqual([
      ['laguna-s-2.1-Q4_K_M.gguf', undefined],
      ['laguna-s-2.1-DFlash-BF16.gguf', 'draft'],
    ]);
  });

  it('mark a vision projector, which sorts after the models and is not offered as one', async () => {
    const files = await listFiles(['mmproj-gemma-4-12B-it-BF16.gguf', 'gemma-4-12B-it-Q4_0.gguf']);
    expect(files.map((f) => [f.fileName, f.role])).toEqual([
      ['gemma-4-12B-it-Q4_0.gguf', undefined],
      ['mmproj-gemma-4-12B-it-BF16.gguf', 'mmproj'],
    ]);
  });

  it('keep the MTP role for an MTP head', async () => {
    const files = await listFiles(['gemma-4-12B-it-Q4_0.gguf', 'mtp-gemma-4-12B-it-Q4_0.gguf']);
    expect(files.map((f) => [f.fileName, f.quant, f.role])).toEqual([
      ['gemma-4-12B-it-Q4_0.gguf', 'Q4_0', undefined],
      ['mtp-gemma-4-12B-it-Q4_0.gguf', 'Q4_0', 'mtp'],
    ]);
  });

  it('parse and order NVFP4, MXFP4, FP8, and multi-segment GGUF quants', async () => {
    const files = await listFiles([
      'model-IQ4_NL_L.gguf',
      'model-Q4_K_M.gguf',
      'model-MXFP4_MOE.gguf',
      'Qwen3.8-27B-iMatrix-NVFP4-MTP.gguf',
      'model-Q8_0.gguf',
      'model-F8_E4M3.gguf',
    ]);
    expect(files.map((f) => [f.fileName, f.quant])).toEqual([
      ['model-F8_E4M3.gguf', 'F8_E4M3'],
      ['model-Q8_0.gguf', 'Q8_0'],
      ['Qwen3.8-27B-iMatrix-NVFP4-MTP.gguf', 'NVFP4'],
      ['model-MXFP4_MOE.gguf', 'MXFP4_MOE'],
      ['model-Q4_K_M.gguf', 'Q4_K_M'],
      ['model-IQ4_NL_L.gguf', 'IQ4_NL_L'],
    ]);
  });

  it('fall back to file names when multiple same-role files share a parsed quant', async () => {
    const files = await listFiles([
      'Gemma-4-31B-IT-NVFP4-LOW.gguf',
      'Gemma-4-31B-IT-NVFP4-HIGH.gguf',
      'Gemma-4-31B-IT-Q8_0.gguf',
    ]);
    expect(files.map((f) => [f.fileName, f.quant])).toEqual([
      ['Gemma-4-31B-IT-Q8_0.gguf', 'Q8_0'],
      ['Gemma-4-31B-IT-NVFP4-HIGH.gguf', ''],
      ['Gemma-4-31B-IT-NVFP4-LOW.gguf', ''],
    ]);
  });

  it('use the rightmost quant token when base precision appears in the prefix, and rank bare Q* / Q5_K_L properly', async () => {
    const files = await listFiles([
      'DeepSeek-V3-FP8-Q4_K_M.gguf',
      'DeepSeek-V3-FP8-NVFP4.gguf',
      'Model-Q5_K_S.gguf',
      'Model-Q5_K_L.gguf',
      'Model-Q8.gguf',
      'Model-IQ4_XS.gguf',
    ]);
    expect(files.map((f) => [f.fileName, f.quant])).toEqual([
      ['Model-Q8.gguf', 'Q8'],
      ['Model-Q5_K_L.gguf', 'Q5_K_L'],
      ['Model-Q5_K_S.gguf', 'Q5_K_S'],
      ['DeepSeek-V3-FP8-NVFP4.gguf', 'NVFP4'],
      ['DeepSeek-V3-FP8-Q4_K_M.gguf', 'Q4_K_M'],
      ['Model-IQ4_XS.gguf', 'IQ4_XS'],
    ]);
  });
});

describe('searching Hugging Face models', () => {
  beforeEach(() => {
    handlers.clear();
    registerModelManagerIpc();
  });

  it('passes compound file types like gguf,nvfp4 to both models-json and api/models, even without a query', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url).includes('/models-json')) {
          return new Response(JSON.stringify({ numTotalItems: 42 }));
        }
        return new Response(
          JSON.stringify([
            { id: 'org/model-NVFP4-GGUF', downloads: 5000, likes: 120, lastModified: '2026-11-28', tags: ['gguf', 'nvfp4'] },
          ]),
        );
      }),
    );

    const res = (await handlers.get('model-manager:search-hf')?.(
      { sender: {} },
      { query: '', limit: 30, skip: 0, fileType: 'gguf,nvfp4' },
    )) as { ok: boolean; models: { id: string }[]; totalCount: number | null; totalPages: number | null };

    expect(res.ok).toBe(true);
    expect(res.models.map((m) => m.id)).toEqual(['org/model-NVFP4-GGUF']);
    expect(res.totalCount).toBe(42);
    expect(res.totalPages).toBe(2);

    const countUrl = new URL(urls[0]!);
    expect(countUrl.pathname).toBe('/models-json');
    expect(countUrl.searchParams.get('other')).toBe('gguf,nvfp4');
    expect(countUrl.searchParams.has('search')).toBe(false);

    const apiUrl = new URL(urls[1]!);
    expect(apiUrl.pathname).toBe('/api/models');
    expect(apiUrl.searchParams.get('filter')).toBe('gguf,nvfp4');
    expect(apiUrl.searchParams.has('search')).toBe(false);
  });

  it('still skips fetching when query is empty for plain gguf filter', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = (await handlers.get('model-manager:search-hf')?.(
      { sender: {} },
      { query: '', limit: 30, skip: 0, fileType: 'gguf' },
    )) as { ok: boolean; models: unknown[]; totalCount: number };
    expect(res.ok).toBe(true);
    expect(res.models).toEqual([]);
    expect(res.totalCount).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the downloaded models of a folder', () => {
  it('leave out a hub folder that only holds an unfinished download', async () => {
    const customDir = mkdtempSync(path.join(os.tmpdir(), 'clara-mm-list-'));
    try {
      const file = (...parts: string[]): void => {
        const full = path.join(customDir, ...parts);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, 'x');
      };
      file('models--org--partial', 'blobs', 'abc.incomplete');
      mkdirSync(path.join(customDir, 'models--org--partial', 'snapshots', 'c0ffee'), { recursive: true });
      // A second quant still downloading does not hide the one that finished.
      file('models--org--done', 'blobs', 'def.incomplete');
      file('models--org--done', 'snapshots', 'c0ffee', 'model-Q4_K_M.gguf');
      const res = (await handlers.get('model-manager:list-custom-models')?.({ sender: {} }, { customDir })) as {
        ok: boolean;
        models: { fileName: string }[];
      };
      expect(res.ok).toBe(true);
      expect(res.models.map((m) => m.fileName)).toEqual(['models--org--done']);
    } finally {
      rmSync(customDir, { recursive: true, force: true });
    }
  });
});
