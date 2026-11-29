import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '@shared/index';
import { VALKADE_DARK_THEME, VALKADE_LIGHT_THEME, DEFAULT_THEME, type ValkAdeThemeDocument } from '@shared/theme';
import { ElectronService } from '../electron.service';
import {
  LEGACY_THEME_MODE_STORAGE_KEY,
  THEME_GROUPS_STYLE_ID,
  THEME_MODE_STORAGE_KEY,
  THEME_TOKENS_STYLE_ID,
  applyBuiltInThemeSync,
  createDomColorResolver,
  parsePxLength,
  readCachedThemeMode,
  rendererThemeAssetUrl,
  writeCachedThemeMode,
} from './theme-dom';
import { ThemeEngineService } from './theme-engine.service';

const neon: ValkAdeThemeDocument = {
  version: 1,
  id: 'neon',
  name: 'Neon',
  mode: 'light',
  tokens: { '--t-primary': '#ff00ff' },
  groups: {
    'chat.transcript': {
      tokens: { '--t-bg': '#101010' },
      css: '.msg-bubble { border-radius: 0 }',
      background: { enabled: true, asset: 'wall', opacity: 0.5, fit: 'cover' },
    },
    'editor.monaco': {
      background: { enabled: true, asset: 'wall', opacity: 0.3, fit: 'tile' },
    },
  },
  assets: { wall: 'wall.png' },
};

function tokensCss(): string {
  return document.getElementById(THEME_TOKENS_STYLE_ID)?.textContent ?? '';
}

function groupsCss(): string {
  return document.getElementById(THEME_GROUPS_STYLE_ID)?.textContent ?? '';
}

describe('theme-dom', () => {
  it('applyBuiltInThemeSync paints the dark built-in before bootstrap', () => {
    applyBuiltInThemeSync(document);
    expect(document.documentElement.getAttribute('data-theme-id')).toBe('valkade-dark-valkyrie-gold');
    expect(document.documentElement.getAttribute('data-theme-mode')).toBe('dark');
    expect(document.documentElement.getAttribute('data-bs-theme')).toBe('dark');
    expect(tokensCss()).toContain(`--t-bg: ${DEFAULT_THEME.tokens['--t-bg']};`);
    expect(document.documentElement.classList.contains('theme-woodland')).toBe(false);
  });

  it('createDomColorResolver resolves plain colors and returns null for garbage', () => {
    const resolve = createDomColorResolver(document);
    expect(resolve('rgb(255, 0, 0)')).toBe('#ff0000');
    expect(resolve('not-a-color-at-all')).toBeNull();
  });

  it('rendererThemeAssetUrl only passes through strict data: images and safe file names', () => {
    expect(rendererThemeAssetUrl('neon', 'wall', 'wall.png')).toBe('valkade-theme://asset/neon/wall.png');
    expect(rendererThemeAssetUrl('neon', 'wall', 'data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(rendererThemeAssetUrl('neon', 'wall', 'data:image/png;base64,AAAA\n); }')).toBeNull();
    expect(rendererThemeAssetUrl('neon', 'wall', '../theme.json')).toBeNull();
  });

  it('caches the theme mode in storage and tolerates a broken storage', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(readCachedThemeMode(storage)).toBe('dark');
    writeCachedThemeMode(storage, 'light');
    expect(store.get(THEME_MODE_STORAGE_KEY)).toBe('light');
    expect(readCachedThemeMode(storage)).toBe('light');
    const broken = {
      getItem: (): string | null => {
        throw new Error('nope');
      },
      setItem: (): void => {
        throw new Error('nope');
      },
    };
    expect(readCachedThemeMode(broken)).toBe('dark');
    expect(() => writeCachedThemeMode(broken, 'light')).not.toThrow();
    expect(readCachedThemeMode(null)).toBe('dark');
  });

  it('falls back to the pre-rename mode key only when the current one is unset', () => {
    const store = new Map<string, string>([[LEGACY_THEME_MODE_STORAGE_KEY, 'light']]);
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(readCachedThemeMode(storage)).toBe('light');
    writeCachedThemeMode(storage, 'dark');
    expect(store.get(THEME_MODE_STORAGE_KEY)).toBe('dark');
    expect(readCachedThemeMode(storage)).toBe('dark');
  });

  it('parsePxLength rounds and clamps computed px lengths and falls back on anything else', () => {
    expect(parsePxLength('10px', 8)).toBe(10);
    expect(parsePxLength(' 9.6px ', 8)).toBe(10);
    expect(parsePxLength('1px', 8)).toBe(4);
    expect(parsePxLength('200px', 8)).toBe(32);
    expect(parsePxLength('0px', 8)).toBe(8);
    expect(parsePxLength('-3px', 8)).toBe(8);
    expect(parsePxLength('auto', 8)).toBe(8);
    expect(parsePxLength('', 8)).toBe(8);
  });
});

describe('ThemeEngineService', () => {
  let configSubject: Subject<AppConfig>;
  let librarySubject: Subject<ValkAdeThemeDocument[]>;
  let previewSubject: Subject<ValkAdeThemeDocument | null>;
  let listThemes: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.removeItem(THEME_MODE_STORAGE_KEY);
    configSubject = new Subject<AppConfig>();
    librarySubject = new Subject<ValkAdeThemeDocument[]>();
    previewSubject = new Subject<ValkAdeThemeDocument | null>();
    listThemes = vi.fn(async () => [neon]);
    TestBed.configureTestingModule({
      providers: [
        {
          provide: ElectronService,
          useValue: {
            config$: configSubject.asObservable(),
            themeLibrary$: librarySubject.asObservable(),
            themePreview$: previewSubject.asObservable(),
            loadConfig: vi.fn(async () => ({ themeId: 'woodland' }) as AppConfig),
            listThemes,
          },
        },
      ],
    });
  });

  it('paints the default theme on construction and stamps a revision', () => {
    const engine = TestBed.inject(ThemeEngineService);
    TestBed.tick();
    expect(engine.applied().id).toBe('valkade-dark-valkyrie-gold');
    expect(engine.revision()).toBeGreaterThan(0);
    expect(document.documentElement.getAttribute('data-theme-revision')).toBe(String(engine.revision()));
    expect(tokensCss()).toContain(':root {');
    expect(engine.monacoTheme()?.base).toBe('vs-dark');
  });

  it('maps legacy config ids and follows library / preview broadcasts', async () => {
    const engine = TestBed.inject(ThemeEngineService);
    engine.start();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
    // `woodland` from the mocked loadConfig → valkade-dark-valkyrie-gold.
    expect(engine.activeThemeId()).toBe('valkade-dark-valkyrie-gold');
    expect(listThemes).toHaveBeenCalled();
    expect(engine.library().map((t) => t.id)).toEqual([
      'valkade-dark-valkyrie-gold',
      'valkade-dark',
      'valkade-dark-cadmium-lantern',
      'valkade-dark-cadmium-orange',
      'valkade-light',
      'valkade-light-iris',
      'valkade-light-ochre',
      'neon',
    ]);

    configSubject.next({ themeId: 'classical' } as AppConfig);
    TestBed.tick();
    expect(engine.applied().id).toBe(VALKADE_LIGHT_THEME.id);
    expect(document.documentElement.getAttribute('data-theme-mode')).toBe('light');
    expect(engine.monacoTheme()?.base).toBe('vs');

    configSubject.next({ themeId: 'neon' } as AppConfig);
    TestBed.tick();
    expect(engine.applied().id).toBe('neon');
    const css = tokensCss();
    expect(css).toContain('--t-primary: #ff00ff;');
    // Unset tokens inherit from the light built-in for this mode.
    expect(css).toContain(`--t-fg: ${VALKADE_LIGHT_THEME.tokens['--t-fg']};`);
    expect(css).toContain('[data-theme-group="chat.transcript"] {\n  --t-bg: #101010;\n}');
    expect(css).toContain('background-image: url("valkade-theme://asset/neon/wall.png");');
    expect(css).toContain('[data-theme-group="chat.transcript"] .chat-box {\n  background-color: transparent !important;');
    expect(groupsCss()).toContain(
      '@scope ([data-theme-group="chat.transcript"]) {\n:scope .msg-bubble { border-radius: 0; }\n}',
    );
    // Monaco surface has an overlay → editor background goes transparent.
    expect(engine.monacoTheme()?.colors['editor.background']).toBe('#00000000');

    const previewRevision = engine.revision();
    previewSubject.next({ ...VALKADE_DARK_THEME, id: 'draft', name: 'Draft', builtIn: undefined });
    TestBed.tick();
    expect(engine.isPreviewing()).toBe(true);
    expect(engine.applied().id).toBe('draft');
    expect(engine.revision()).toBeGreaterThan(previewRevision);

    previewSubject.next(null);
    TestBed.tick();
    expect(engine.isPreviewing()).toBe(false);
    expect(engine.applied().id).toBe('neon');

    // Unknown persisted id falls back to the built-in in the last painted mode (light here),
    // so the window never flips dark↔light while waiting for the library or after a deletion.
    configSubject.next({ themeId: 'missing-theme' } as AppConfig);
    TestBed.tick();
    expect(engine.applied().id).toBe(VALKADE_LIGHT_THEME.id);
    expect(engine.fallbackMode()).toBe('light');
    // Real applies (not previews) persist the mode for the next pre-bootstrap paint.
    expect(localStorage.getItem(THEME_MODE_STORAGE_KEY)).toBe('light');
  });

  it('seeds the fallback mode from storage so the first fallback paint matches last session', () => {
    localStorage.setItem(THEME_MODE_STORAGE_KEY, 'light');
    const engine = TestBed.inject(ThemeEngineService);
    TestBed.tick();
    expect(engine.applied().id).toBe(VALKADE_LIGHT_THEME.id);
    expect(document.documentElement.getAttribute('data-theme-mode')).toBe('light');
  });

  it('setLibrary keeps built-ins first and de-duplicates them', () => {
    const engine = TestBed.inject(ThemeEngineService);
    engine.setLibrary([neon, { ...VALKADE_DARK_THEME }]);
    expect(engine.library().map((t) => t.id)).toEqual([
      'valkade-dark-valkyrie-gold',
      'valkade-dark',
      'valkade-dark-cadmium-lantern',
      'valkade-dark-cadmium-orange',
      'valkade-light',
      'valkade-light-iris',
      'valkade-light-ochre',
      'neon',
    ]);
    expect(engine.findTheme('neon')?.name).toBe('Neon');
  });
});
