/**
 * Isolated-world HTML5 `<video>` hook over CDP.
 *
 * Uses `Page.createIsolatedWorld` + `Runtime.evaluate` (never enabling the global `Runtime` domain)
 * so page scripts cannot observe or tamper with the hook. Supports main-frame and embedded-iframe
 * `<video>` elements, traverses open Shadow DOM, records recent playback events in a per-document
 * isolated-world ring buffer, reads active/nearby `TextTrack` cues, and maps elements to `RefTable`
 * refs so the agent can seamlessly pair playback control with `browser_screenshot(ref=...)`.
 */
import { BrowserAgentError } from '../browser-errors';
import type { CdpSession } from './cdp-session';
import type { RefTable } from './element-refs';

export const VIDEO_HOOK_WORLD_NAME = 'valkade-video-hook';

export const VIDEO_CONTROL_ACTIONS = [
  'play',
  'pause',
  'toggle',
  'seek',
  'step_frame',
  'set_rate',
  'mute',
  'unmute',
  'set_volume',
  'captions',
] as const;
export type VideoControlAction = (typeof VIDEO_CONTROL_ACTIONS)[number];

export const VIDEO_CAPTION_MODES = ['showing', 'hidden', 'disabled'] as const;
export type VideoCaptionMode = (typeof VIDEO_CAPTION_MODES)[number];

export const VIDEO_RATE_MIN = 0.25;
export const VIDEO_RATE_MAX = 4.0;
export const VIDEO_VOLUME_MIN = 0;
export const VIDEO_VOLUME_MAX = 1;
export const VIDEO_STEP_FRAMES_MIN = -300;
export const VIDEO_STEP_FRAMES_MAX = 300;
export const VIDEO_SEEK_MAX_SECONDS = 86_400;
export const VIDEO_INDEX_MAX = 31;

const MAX_FRAMES = 24;
const MAX_VIDEOS_PER_FRAME = 16;
const MAX_VIDEOS_TOTAL = 32;
const DEFAULT_FRAME_RATE = 30;
const CONTROL_TIMEOUT_MS = 8_000;
const INSPECT_TIMEOUT_MS = 6_000;

export interface VideoBufferedRange {
  start: number;
  end: number;
}

export interface VideoTextTrackInfo {
  index: number;
  kind: string;
  label: string;
  language: string;
  mode: VideoCaptionMode;
  cueCount: number | null;
}

export interface VideoCueInfo {
  trackIndex: number;
  startTime: number;
  endTime: number;
  text: string;
}

export interface VideoHookEvent {
  type: string;
  currentTime: number;
  agoMs: number;
}

export type VideoCustomControlKind =
  | 'play_pause'
  | 'seek_bar'
  | 'mute'
  | 'volume'
  | 'captions'
  | 'settings'
  | 'quality'
  | 'playback_speed'
  | 'fullscreen'
  | 'pip'
  | 'theater'
  | 'miniplayer'
  | 'next'
  | 'previous'
  | 'chapters'
  | 'cast'
  | 'other';

export type VideoControlVisibility = 'visible' | 'hover_hidden';

export interface VideoCustomControl {
  kind: VideoCustomControlKind;
  ref?: string;
  label: string;
  role: string;
  visibility: VideoControlVisibility;
  shortcut?: string;
  pressed?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  valueText?: string;
  valueNow?: number;
  valueMin?: number;
  valueMax?: number;
}

export interface VideoControlsSchema {
  nativeControls: boolean;
  controlsAutoHidden: boolean;
  items: VideoCustomControl[];
}

export interface VideoPlayerState {
  index: number;
  ref?: string;
  label: string;
  frame: 'main' | 'iframe';
  primary: boolean;
  visible: boolean;
  rect: { width: number; height: number };
  videoWidth: number;
  videoHeight: number;
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  live: boolean;
  currentTime: number;
  duration: number | null;
  playbackRate: number;
  muted: boolean;
  volume: number;
  readyState: number;
  readyStateLabel: string;
  networkState: number;
  sourceType: 'none' | 'url' | 'blob' | 'stream';
  buffered: VideoBufferedRange[];
  error?: string;
  textTracks: VideoTextTrackInfo[];
  activeCues: VideoCueInfo[];
  nearbyCues: VideoCueInfo[];
  recentEvents: VideoHookEvent[];
  controls?: VideoControlsSchema;
}

export interface VideoInspectOptions {
  ref?: string;
  videoIndex?: number;
  includeCues?: boolean;
  includeControls?: boolean;
}

export interface VideoInspectResult {
  videos: VideoPlayerState[];
  refs: Record<string, string>;
  generation: number;
}

export interface VideoControlOptions {
  action: VideoControlAction;
  ref?: string;
  videoIndex?: number;
  timeSeconds?: number;
  deltaSeconds?: number;
  frames?: number;
  rate?: number;
  volume?: number;
  captionsMode?: VideoCaptionMode;
  captionsTrack?: string | number;
  signal?: AbortSignal;
}

export interface VideoControlResult {
  action: VideoControlAction;
  video: VideoPlayerState;
  refs: Record<string, string>;
  generation: number;
  note?: string;
}

interface FrameTreeNode {
  frame?: { id?: string };
  childFrames?: FrameTreeNode[];
}

interface FrameEntry {
  frameId: string;
  isMainFrame: boolean;
}

interface RawCustomControl extends Omit<VideoCustomControl, 'ref'> {
  controlIndex: number;
}

interface RawControlsSchema {
  nativeControls: boolean;
  controlsAutoHidden: boolean;
  items: RawCustomControl[];
}

interface RawVideoSnapshot extends Omit<VideoPlayerState, 'index' | 'ref' | 'frame' | 'primary' | 'controls'> {
  frameIndex: number;
  area: number;
  controls?: RawControlsSchema;
}

interface LocatedVideo {
  frameId: string;
  isMainFrame: boolean;
  contextId: number;
  frameIndex: number;
  raw: RawVideoSnapshot;
  resolvedControls?: VideoControlsSchema;
  backendNodeId?: number;
  ref?: string;
}

function collectFrames(root: FrameTreeNode | undefined): FrameEntry[] {
  const out: FrameEntry[] = [];
  if (!root?.frame?.id) return out;
  const visit = (node: FrameTreeNode, isMainFrame: boolean) => {
    if (out.length >= MAX_FRAMES) return;
    const id = node.frame?.id;
    if (typeof id === 'string' && id) {
      out.push({ frameId: id, isMainFrame });
    }
    if (Array.isArray(node.childFrames)) {
      for (const child of node.childFrames) visit(child, false);
    }
  };
  visit(root, true);
  return out;
}

/**
 * Isolated-world runtime bootstrap & inspection expression.
 * Returns sanitized state for every `<video>` in the frame (piercing open Shadow DOM),
 * and caches the discovered elements on `globalThis.__valkadeVideoHook.lastList` so
 * subsequent ref resolution and control commands stay strictly inside the isolated world.
 */
function buildInspectExpression(includeCues: boolean, includeControls: boolean): string {
  return `(() => {
    const MAX_VIDEOS = ${MAX_VIDEOS_PER_FRAME};
    const MAX_EVENTS = 25;
    const MAX_RECENT = 15;
    const MAX_BUFFERED = 8;
    const MAX_TRACKS = 16;
    const MAX_ACTIVE_CUES = 12;
    const MAX_NEARBY_CUES = 16;
    const MAX_CONTROLS_PER_VIDEO = 24;
    const MAX_CONTROL_WALK = 1500;
    const INCLUDE_CUES = ${includeCues ? 'true' : 'false'};
    const INCLUDE_CONTROLS = ${includeControls ? 'true' : 'false'};
    const READY_LABELS = [
      'HAVE_NOTHING',
      'HAVE_METADATA',
      'HAVE_CURRENT_DATA',
      'HAVE_FUTURE_DATA',
      'HAVE_ENOUGH_DATA',
    ];
    const MEDIA_ERRORS = {
      1: 'MEDIA_ERR_ABORTED',
      2: 'MEDIA_ERR_NETWORK',
      3: 'MEDIA_ERR_DECODE',
      4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
    };
    const HOOK_EVENTS = [
      'play',
      'pause',
      'ended',
      'seeked',
      'ratechange',
      'volumechange',
      'waiting',
      'playing',
      'loadedmetadata',
      'error',
    ];

    const rootObj = globalThis;
    if (!rootObj.__valkadeVideoHook) {
      rootObj.__valkadeVideoHook = {
        meta: new WeakMap(),
        lastList: [],
      };
    }
    const store = rootObj.__valkadeVideoHook;

    const round3 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0);
    const clipText = (s, max) => {
      if (typeof s !== 'string') return '';
      const clean = s.replace(/\\s+/g, ' ').trim();
      return clean.length > max ? clean.slice(0, max) : clean;
    };

    const ensureHook = (video) => {
      let entry = store.meta.get(video);
      if (entry) return entry;
      entry = { events: [] };
      store.meta.set(video, entry);
      for (const evtName of HOOK_EVENTS) {
        video.addEventListener(
          evtName,
          () => {
            entry.events.push({
              type: evtName,
              currentTime: round3(video.currentTime),
              atMs: Date.now(),
            });
            if (entry.events.length > MAX_EVENTS) {
              entry.events.splice(0, entry.events.length - MAX_EVENTS);
            }
          },
          { passive: true },
        );
      }
      return entry;
    };

    const collectVideos = (root, out, depth) => {
      if (!root || out.length >= MAX_VIDEOS || depth > 8) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node && out.length < MAX_VIDEOS) {
        if (node.tagName === 'VIDEO') {
          out.push(node);
        }
        if (node.shadowRoot) {
          collectVideos(node.shadowRoot, out, depth + 1);
        }
        node = walker.nextNode();
      }
    };

    const videos = [];
    if (document.documentElement) {
      collectVideos(document.documentElement, videos, 0);
    }
    store.lastList = videos;
    store.lastControlLists = [];

    const PLAYER_CONTAINER_RE = /(^|[\\s_-])(html5-video-player|video-js|jwplayer|plyr|shaka-video-container|media-controller|video-player|player-container|vjs-tech)([\\s_-]|$)/i;
    const AUTOHIDE_RE = /(^|[\\s_-])(ytp-autohide|vjs-user-inactive|jw-state-idle|plyr--hide-controls|controls-hidden|user-inactive|auto-hide|controls-autohide)([\\s_-]|$)/i;
    const CONTROL_BAR_RE = /(^|[\\s_-])(ytp-chrome|ytp-controls|vjs-control-bar|jw-controlbar|plyr__controls|control[-_]?bar|player[-_]?controls|media[-_]?control[-_]?bar|controls[-_]?bar|toolbar)([\\s_-]|$)/i;
    const AD_SKIP_EXCLUDE_RE = /(ytp-skip-ad-button|ytp-ad-skip-button|ytp-ad-overlay-close-button|skip[-_]?ad|close[-_]?ad|ad[-_]?close|\\bskip\\s+(ad|ads|intro|recap|credits)\\b|\\bclose\\s+(ad|ads)\\b)/i;
    const SHORTCUT_RE = /\\(((?:(?:shift|ctrl|control|alt|cmd|meta)\\s*\\+\\s*)?[a-z0-9]|space|left|right|up|down)\\)\\s*$/i;

    const attrHints = (el) => {
      const id = typeof el.id === 'string' ? el.id : '';
      const cls = typeof el.className === 'string'
        ? el.className
        : (typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '');
      const tid = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-a-target') || el.getAttribute('data-tooltip-target-id') || '';
      return clipText([id, cls, tid].filter(Boolean).join(' '), 220);
    };

    const parentAcrossShadow = (node) => {
      if (!node) return null;
      if (node.parentElement) return node.parentElement;
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      return root && root.host instanceof Element ? root.host : null;
    };

    const containsAcrossShadow = (anc, desc) => {
      if (!anc || !desc) return false;
      if (typeof anc.contains === 'function' && anc.contains(desc)) return true;
      let cur = parentAcrossShadow(desc);
      for (let d = 0; cur && d < 32; d++, cur = parentAcrossShadow(cur)) {
        if (cur === anc) return true;
      }
      return false;
    };

    const findPlayerContainer = (video, vRect) => {
      const start = parentAcrossShadow(video);
      let best = start;
      let cur = start;
      const hasBox = vRect.width > 0 && vRect.height > 0;
      for (let d = 0; cur && d < 7; d++, cur = parentAcrossShadow(cur)) {
        if (cur === document.body || cur === document.documentElement) break;
        const cr = cur.getBoundingClientRect();
        const hints = attrHints(cur);
        const bounded = hasBox
          ? cr.width <= Math.max(vRect.width * 2.2, vRect.width + 240) &&
            cr.height <= Math.max(vRect.height * 2.2, vRect.height + 240)
          : PLAYER_CONTAINER_RE.test(hints);
        if (PLAYER_CONTAINER_RE.test(hints) && bounded) {
          best = cur;
          break;
        }
        if (bounded) {
          best = cur;
        }
      }
      return best;
    };

    const isControlCandidate = (el) => {
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'BUTTON') return true;
      if (tag === 'INPUT') {
        const t = (el.getAttribute('type') || '').toLowerCase();
        return t === 'range' || t === 'button' || t === 'checkbox';
      }
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (
        role === 'button' ||
        role === 'slider' ||
        role === 'switch' ||
        role === 'menuitem' ||
        role === 'menuitemcheckbox' ||
        role === 'menuitemradio'
      ) {
        return true;
      }
      if (tag === 'A' && el.hasAttribute('href')) return true;
      const tab = el.getAttribute('tabindex');
      if (tab !== null && tab !== '' && Number(tab) >= 0) return true;
      return false;
    };

    const controlRoleOf = (el) => {
      const explicit = (el.getAttribute('role') || '').trim().toLowerCase();
      if (explicit) return explicit;
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'range') return 'slider';
      if (tag === 'A') return 'link';
      return 'button';
    };

    const classifyControlKind = (role, combined, hints) => {
      const isSlider = role === 'slider';
      if (isSlider) {
        if (/(seek|progress|scrub|timeline|time|ytp-progress-bar|vjs-progress)/i.test(combined + ' ' + hints)) return 'seek_bar';
        if (/(volume|audio|sound|ytp-volume|vjs-volume)/i.test(combined + ' ' + hints)) return 'volume';
        return 'seek_bar';
      }
      const s = combined + ' ' + hints;
      if (/(ytp-remote-button|\\b(cast|airplay|chromecast|play\\s+on\\s+tv)\\b)/i.test(s)) return 'cast';
      if (/(ytp-next-button|\\bplay\\s+next\\b|\\bnext(\\s+(video|episode|track))?\\b)/i.test(s)) return 'next';
      if (/(ytp-prev-button|\\bplay\\s+prev(ious)?\\b|\\bprev(ious)?(\\s+(video|episode|track))?\\b)/i.test(s)) return 'previous';
      if (/(ytp-play-button|vjs-play-control|\\b(play|pause|replay)\\b)/i.test(s)) return 'play_pause';
      if (/(ytp-mute-button|vjs-mute-control|\\b(mute|unmute)\\b)/i.test(s)) return 'mute';
      if (/(ytp-subtitles-button|vjs-subs-caps|\\b(captions?|subtitles?|closed\\s*captions?|cc)\\b)/i.test(s)) return 'captions';
      if (/(vjs-playback-rate|\\b(playback\\s*speed|playback\\s*rate|speed)\\b)/i.test(s)) return 'playback_speed';
      if (/(ytp-settings-button|\\b(settings|gear|preferences|options)\\b)/i.test(s)) return 'settings';
      if (/(\\b(quality|resolution|1080p|720p|4k|hd)\\b)/i.test(s)) return 'quality';
      if (/(ytp-fullscreen-button|vjs-fullscreen-control|\\b(full\\s*screen|exit\\s*full\\s*screen)\\b)/i.test(s)) return 'fullscreen';
      if (/(ytp-pip-button|vjs-picture-in-picture|\\b(picture[\\s-]*in[\\s-]*picture|pip)\\b)/i.test(s)) return 'pip';
      if (/(ytp-size-button|\\b(theater|theatre|cinema|wide\\s*view|default\\s*view)\\b)/i.test(s)) return 'theater';
      if (/(ytp-miniplayer-button|\\bmini\\s*player\\b)/i.test(s)) return 'miniplayer';
      if (/(ytp-chapter|\\bchapters?\\b)/i.test(s)) return 'chapters';
      return 'other';
    };

    const parseShortcut = (text) => {
      const m = SHORTCUT_RE.exec(text || '');
      if (!m || !m[1]) return undefined;
      return m[1].replace(/\\s+/g, '');
    };

    const parseOptNum = (raw) => {
      if (raw === null || raw === undefined || raw === '') return undefined;
      const n = Number.parseFloat(String(raw));
      return Number.isFinite(n) ? round3(n) : undefined;
    };

    const collectControlSchema = (video, frameIndex, vRect) => {
      const nativeControls = Boolean(video.controls);
      const container = findPlayerContainer(video, vRect);
      if (!container) {
        store.lastControlLists[frameIndex] = [];
        return { nativeControls, controlsAutoHidden: false, items: [] };
      }

      const cRect = container.getBoundingClientRect();
      let controlsAutoHidden = AUTOHIDE_RE.test(attrHints(container));

      const walked = [];
      const walkContainer = (root, depth) => {
        if (!root || depth > 8 || walked.length >= MAX_CONTROL_WALK) return;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let n = walker.nextNode();
        while (n && walked.length < MAX_CONTROL_WALK) {
          walked.push(n);
          if (n.shadowRoot) walkContainer(n.shadowRoot, depth + 1);
          n = walker.nextNode();
        }
      };
      walkContainer(container, 0);
      if (container.shadowRoot) walkContainer(container.shadowRoot, 1);

      const controlEls = [];
      const items = [];
      const seen = new Set();

      for (let i = 0; i < walked.length && items.length < MAX_CONTROLS_PER_VIDEO; i++) {
        const el = walked[i];
        if (el === video || containsAcrossShadow(el, video) || seen.has(el)) continue;
        if (!isControlCandidate(el)) continue;

        const r = el.getBoundingClientRect();
        // Closed submenus/templates with display:none have 0x0 rect; hover-hidden controls keep a layout box.
        if (r.width < 4 || r.height < 4) continue;
        const style = window.getComputedStyle(el);
        if (style.display === 'none') continue;

        const aria = clipText(el.getAttribute('aria-label') || '', 120);
        const title = clipText(el.getAttribute('title') || el.getAttribute('data-title-no-tooltip') || '', 120);
        const text = clipText(el.innerText || el.textContent || '', 80);
        const hints = attrHints(el);
        const combined = clipText([aria, title, text].filter(Boolean).join(' '), 180);
        if (!combined && !hints) continue;
        if (AD_SKIP_EXCLUDE_RE.test(combined + ' ' + hints)) continue;

        let inControlBar = CONTROL_BAR_RE.test(hints);
        let hiddenByStyle =
          style.visibility === 'hidden' ||
          style.pointerEvents === 'none' ||
          Number.parseFloat(style.opacity || '1') <= 0.01;
        if (
          cRect.width > 0 &&
          cRect.height > 0 &&
          (r.bottom <= cRect.top || r.top >= cRect.bottom || r.right <= cRect.left || r.left >= cRect.right)
        ) {
          hiddenByStyle = true;
        }

        let anc = parentAcrossShadow(el);
        for (let d = 0; anc && d < 7; d++, anc = parentAcrossShadow(anc)) {
          const ah = attrHints(anc);
          if (CONTROL_BAR_RE.test(ah)) inControlBar = true;
          if (AUTOHIDE_RE.test(ah)) controlsAutoHidden = true;
          const ps = window.getComputedStyle(anc);
          if (ps.display === 'none') {
            hiddenByStyle = true;
            break;
          }
          if (
            ps.visibility === 'hidden' ||
            ps.pointerEvents === 'none' ||
            Number.parseFloat(ps.opacity || '1') <= 0.01
          ) {
            hiddenByStyle = true;
          }
          if (anc === container) break;
        }

        const role = controlRoleOf(el);
        const kind = classifyControlKind(role, combined, hints);
        if (kind === 'other' && (!inControlBar || (!aria && !title && !text))) continue;

        const visibility = hiddenByStyle ? 'hover_hidden' : 'visible';
        if (visibility === 'hover_hidden') controlsAutoHidden = true;

        const displayName = aria || title || text || kind.replace(/_/g, ' ');
        const shortcut = parseShortcut(aria) || parseShortcut(title);
        const pressedAttr = el.getAttribute('aria-pressed') ?? el.getAttribute('aria-checked');
        const expandedAttr = el.getAttribute('aria-expanded');
        const disabled = Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true';
        const valueText = clipText(el.getAttribute('aria-valuetext') || '', 60);
        const isRange = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'range';
        const valueNow = parseOptNum(el.getAttribute('aria-valuenow') ?? (isRange ? el.value : null));
        const valueMin = parseOptNum(el.getAttribute('aria-valuemin') ?? (isRange ? el.min : null));
        const valueMax = parseOptNum(el.getAttribute('aria-valuemax') ?? (isRange ? el.max : null));

        const controlIndex = controlEls.length;
        seen.add(el);
        controlEls.push(el);
        items.push({
          controlIndex,
          kind,
          label: role + ' "' + clipText(displayName, 80) + '"',
          role,
          visibility,
          ...(shortcut ? { shortcut } : {}),
          ...(pressedAttr === 'true' || pressedAttr === 'false' ? { pressed: pressedAttr === 'true' } : {}),
          ...(expandedAttr === 'true' || expandedAttr === 'false' ? { expanded: expandedAttr === 'true' } : {}),
          ...(disabled ? { disabled: true } : {}),
          ...(valueText ? { valueText } : {}),
          ...(valueNow !== undefined ? { valueNow } : {}),
          ...(valueMin !== undefined ? { valueMin } : {}),
          ...(valueMax !== undefined ? { valueMax } : {}),
        });
      }

      store.lastControlLists[frameIndex] = controlEls;
      return { nativeControls, controlsAutoHidden, items };
    };

    const now = Date.now();
    const serialize = (video, frameIndex) => {
      const entry = ensureHook(video);
      const rect = video.getBoundingClientRect();
      const style = window.getComputedStyle(video);
      const width = Math.max(0, Math.round(rect.width || 0));
      const height = Math.max(0, Math.round(rect.height || 0));
      const visible =
        width >= 2 &&
        height >= 2 &&
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number.parseFloat(style.opacity || '1') > 0;

      const ariaLabel = clipText(video.getAttribute('aria-label') || '', 120);
      const titleAttr = clipText(video.getAttribute('title') || '', 120);
      const labelName = ariaLabel || titleAttr;
      const label = labelName ? 'video "' + labelName + '"' : 'video';

      const rawDuration = video.duration;
      const live = rawDuration === Infinity;
      const duration = typeof rawDuration === 'number' && Number.isFinite(rawDuration) ? round3(rawDuration) : null;
      const currentTime = round3(video.currentTime);

      let sourceType = 'none';
      if (video.srcObject) {
        sourceType = 'stream';
      } else if (typeof video.currentSrc === 'string' && video.currentSrc) {
        sourceType = video.currentSrc.startsWith('blob:') ? 'blob' : 'url';
      } else if (typeof video.src === 'string' && video.src) {
        sourceType = video.src.startsWith('blob:') ? 'blob' : 'url';
      }

      const buffered = [];
      try {
        const b = video.buffered;
        const len = Math.min(b ? b.length : 0, MAX_BUFFERED);
        for (let i = 0; i < len; i++) {
          buffered.push({ start: round3(b.start(i)), end: round3(b.end(i)) });
        }
      } catch {
        // ignore buffered read error
      }

      const textTracks = [];
      const activeCues = [];
      const nearbyCues = [];
      try {
        const tracks = video.textTracks;
        const tLen = Math.min(tracks ? tracks.length : 0, MAX_TRACKS);
        for (let i = 0; i < tLen; i++) {
          const track = tracks[i];
          if (!track) continue;
          const mode = track.mode === 'showing' || track.mode === 'hidden' ? track.mode : 'disabled';
          const cueList = mode !== 'disabled' ? track.cues : null;
          textTracks.push({
            index: i,
            kind: clipText(String(track.kind || 'subtitles'), 32),
            label: clipText(String(track.label || ''), 80),
            language: clipText(String(track.language || ''), 24),
            mode,
            cueCount: cueList ? cueList.length : null,
          });
          if (INCLUDE_CUES && mode !== 'disabled') {
            const act = track.activeCues;
            if (act) {
              for (let j = 0; j < act.length && activeCues.length < MAX_ACTIVE_CUES; j++) {
                const cue = act[j];
                const text = clipText(typeof cue?.text === 'string' ? cue.text : '', 300);
                if (text) {
                  activeCues.push({
                    trackIndex: i,
                    startTime: round3(cue.startTime),
                    endTime: round3(cue.endTime),
                    text,
                  });
                }
              }
            }
            if (cueList && cueList.length > 0 && nearbyCues.length < MAX_NEARBY_CUES) {
              const winStart = Math.max(0, currentTime - 10);
              const winEnd = currentTime + 20;
              for (let j = 0; j < cueList.length && nearbyCues.length < MAX_NEARBY_CUES; j++) {
                const cue = cueList[j];
                if (!cue) continue;
                const s = typeof cue.startTime === 'number' ? cue.startTime : 0;
                const e = typeof cue.endTime === 'number' ? cue.endTime : s;
                if (e >= winStart && s <= winEnd) {
                  const text = clipText(typeof cue.text === 'string' ? cue.text : '', 220);
                  if (text) {
                    nearbyCues.push({
                      trackIndex: i,
                      startTime: round3(s),
                      endTime: round3(e),
                      text,
                    });
                  }
                }
              }
            }
          }
        }
      } catch {
        // ignore textTracks read error
      }

      const recentEvents = entry.events.slice(-MAX_RECENT).map((ev) => ({
        type: ev.type,
        currentTime: ev.currentTime,
        agoMs: Math.max(0, now - ev.atMs),
      }));

      const errCode = video.error?.code;
      const error = errCode ? MEDIA_ERRORS[errCode] || ('MEDIA_ERR_' + errCode) : undefined;

      const controls = INCLUDE_CONTROLS ? collectControlSchema(video, frameIndex, rect) : undefined;

      return {
        frameIndex,
        area: visible ? width * height : 0,
        label,
        visible,
        rect: { width, height },
        videoWidth: Number(video.videoWidth) || 0,
        videoHeight: Number(video.videoHeight) || 0,
        paused: Boolean(video.paused),
        ended: Boolean(video.ended),
        seeking: Boolean(video.seeking),
        live,
        currentTime,
        duration,
        playbackRate: round3(typeof video.playbackRate === 'number' && Number.isFinite(video.playbackRate) ? video.playbackRate : 1),
        muted: Boolean(video.muted),
        volume: round3(video.volume),
        readyState: Number(video.readyState) || 0,
        readyStateLabel: READY_LABELS[video.readyState] || 'HAVE_NOTHING',
        networkState: Number(video.networkState) || 0,
        sourceType,
        buffered,
        ...(error ? { error } : {}),
        textTracks,
        activeCues,
        nearbyCues,
        recentEvents,
        ...(controls ? { controls } : {}),
      };
    };

    return videos.map((v, idx) => serialize(v, idx));
  })()`;
}

function buildControlExpression(frameIndex: number, opts: VideoControlOptions): string {
  const payload = JSON.stringify({
    frameIndex,
    action: opts.action,
    timeSeconds: opts.timeSeconds ?? null,
    deltaSeconds: opts.deltaSeconds ?? null,
    frames: opts.frames ?? null,
    rate: opts.rate ?? null,
    volume: opts.volume ?? null,
    captionsMode: opts.captionsMode ?? null,
    captionsTrack: opts.captionsTrack ?? null,
    defaultFps: DEFAULT_FRAME_RATE,
  });

  return `(async () => {
    const cfg = ${payload};
    const store = globalThis.__valkadeVideoHook;
    const video = store && Array.isArray(store.lastList) ? store.lastList[cfg.frameIndex] : null;
    if (!video || !video.isConnected) {
      return { ok: false, errorCode: 'NOT_INTERACTABLE', message: 'The video element is no longer attached to the page.' };
    }

    const settleFrame = () =>
      new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(fallback);
          resolve();
        };
        const fallback = setTimeout(done, 60);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(done);
        } else {
          done();
        }
      });

    const waitForSeeked = (v, timeoutMs) =>
      new Promise((resolve) => {
        if (!v.seeking) {
          settleFrame().then(resolve);
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          v.removeEventListener('seeked', onSeeked);
          settleFrame().then(resolve);
        };
        const onSeeked = () => finish();
        const timer = setTimeout(finish, timeoutMs);
        v.addEventListener('seeked', onSeeked, { once: true });
      });

    const clampTime = (v, target) => {
      if (typeof target !== 'number' || !Number.isFinite(target)) {
        return Number.isFinite(v.currentTime) ? v.currentTime : 0;
      }
      const dur = v.duration;
      const clampedLow = Math.max(0, target);
      if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0) {
        return Math.min(dur, clampedLow);
      }
      return clampedLow;
    };

    let note = '';
    try {
      switch (cfg.action) {
        case 'play': {
          await video.play();
          break;
        }
        case 'pause': {
          video.pause();
          break;
        }
        case 'toggle': {
          if (video.paused || video.ended) {
            await video.play();
          } else {
            video.pause();
          }
          break;
        }
        case 'seek': {
          const base = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          const rawTarget =
            typeof cfg.timeSeconds === 'number'
              ? cfg.timeSeconds
              : base + (typeof cfg.deltaSeconds === 'number' ? cfg.deltaSeconds : 0);
          const target = clampTime(video, rawTarget);
          video.currentTime = target;
          await waitForSeeked(video, 1500);
          break;
        }
        case 'step_frame': {
          if (!video.paused) video.pause();
          const frames = typeof cfg.frames === 'number' ? cfg.frames : 1;
          const delta = frames / cfg.defaultFps;
          const base = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          video.currentTime = clampTime(video, base + delta);
          await waitForSeeked(video, 1500);
          break;
        }
        case 'set_rate': {
          if (typeof cfg.rate !== 'number' || !Number.isFinite(cfg.rate)) {
            return { ok: false, errorCode: 'NOT_INTERACTABLE', message: 'Invalid playback rate.' };
          }
          video.playbackRate = cfg.rate;
          break;
        }
        case 'mute': {
          video.muted = true;
          break;
        }
        case 'unmute': {
          video.muted = false;
          break;
        }
        case 'set_volume': {
          if (typeof cfg.volume !== 'number' || !Number.isFinite(cfg.volume)) {
            return { ok: false, errorCode: 'NOT_INTERACTABLE', message: 'Invalid volume.' };
          }
          video.volume = cfg.volume;
          break;
        }
        case 'captions': {
          const tracks = video.textTracks;
          const count = tracks ? tracks.length : 0;
          if (count === 0) {
            return { ok: false, errorCode: 'NOT_INTERACTABLE', message: 'This video has no HTML5 text tracks.' };
          }
          const mode = cfg.captionsMode;
          const findTargetIndex = () => {
            if (typeof cfg.captionsTrack === 'number') {
              return cfg.captionsTrack >= 0 && cfg.captionsTrack < count ? cfg.captionsTrack : -1;
            }
            if (typeof cfg.captionsTrack === 'string' && cfg.captionsTrack.trim()) {
              const q = cfg.captionsTrack.trim().toLowerCase();
              for (let i = 0; i < count; i++) {
                const t = tracks[i];
                const lang = String(t.language || '').toLowerCase();
                if (
                  lang === q ||
                  lang.startsWith(q + '-') ||
                  String(t.label || '').toLowerCase().includes(q) ||
                  String(t.kind || '').toLowerCase() === q
                ) {
                  return i;
                }
              }
              return -1;
            }
            for (let i = 0; i < count; i++) {
              const kind = String(tracks[i].kind || '').toLowerCase();
              if (kind === 'captions' || kind === 'subtitles') return i;
            }
            return 0;
          };

          if (mode === 'disabled' && cfg.captionsTrack === null) {
            for (let i = 0; i < count; i++) {
              tracks[i].mode = 'disabled';
            }
          } else {
            const idx = findTargetIndex();
            if (idx < 0) {
              return { ok: false, errorCode: 'NOT_INTERACTABLE', message: 'No matching caption track was found on this video.' };
            }
            if (mode === 'showing') {
              for (let i = 0; i < count; i++) {
                if (i !== idx && tracks[i].mode === 'showing') tracks[i].mode = 'hidden';
              }
            }
            const targetTrack = tracks[idx];
            const prevMode = targetTrack.mode;
            targetTrack.mode = mode;
            if (mode !== 'disabled' && prevMode === 'disabled' && (!targetTrack.cues || targetTrack.cues.length === 0)) {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }
          break;
        }
        default:
          return { ok: false, errorCode: 'NOT_INTERACTABLE', message: 'Unsupported video action.' };
      }
      return { ok: true, note };
    } catch (err) {
      const msg = err && typeof err.message === 'string' ? err.message : String(err);
      return { ok: false, errorCode: 'NOT_INTERACTABLE', message: 'Video control failed: ' + msg.slice(0, 200) };
    }
  })()`;
}

async function resolveIsolatedBackendNodeId(
  cdp: CdpSession,
  contextId: number,
  expression: string,
): Promise<number | undefined> {
  const evalRes = await cdp
    .send<{ result?: { objectId?: string } }>('Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: false,
    }, INSPECT_TIMEOUT_MS)
    .catch(() => null);
  const objectId = evalRes?.result?.objectId;
  if (!objectId) return undefined;
  try {
    const desc = await cdp
      .send<{ node?: { backendNodeId?: number } }>('DOM.describeNode', { objectId }, INSPECT_TIMEOUT_MS)
      .catch(() => null);
    const id = desc?.node?.backendNodeId;
    return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : undefined;
  } finally {
    await cdp.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
  }
}

function registerOrReuseRef(
  refs: RefTable,
  refMap: Record<string, string>,
  backendNodeId: number | undefined,
  fallbackLabel: string,
): string | undefined {
  if (backendNodeId === undefined) return undefined;
  const existing = refs.refOf(backendNodeId);
  if (existing) {
    refMap[existing] = refs.label(existing) ?? fallbackLabel;
    return existing;
  }
  const ref = refs.refFor(backendNodeId, fallbackLabel);
  refMap[ref] = fallbackLabel;
  return ref;
}

function choosePrimaryIndex(items: LocatedVideo[]): number {
  if (items.length === 0) return -1;
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < items.length; i++) {
    const r = items[i]!.raw;
    const playingBonus = !r.paused && !r.ended ? 10_000_000 : 0;
    const visibleBonus = r.visible ? 1_000_000 : 0;
    const mainBonus = items[i]!.isMainFrame ? 10_000 : 0;
    const score = playingBonus + visibleBonus + mainBonus + Math.min(r.area, 900_000);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function assertSignalLive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof BrowserAgentError
      ? signal.reason
      : new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.');
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  assertSignalLive(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof BrowserAgentError
          ? signal.reason
          : new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function validateControlOptions(opts: VideoControlOptions): void {
  switch (opts.action) {
    case 'seek': {
      const hasTime = opts.timeSeconds !== undefined;
      const hasDelta = opts.deltaSeconds !== undefined;
      if (hasTime === hasDelta) {
        throw new BrowserAgentError('NOT_INTERACTABLE', 'Seek requires either timeSeconds or deltaSeconds.');
      }
      if (hasTime && (!Number.isFinite(opts.timeSeconds) || opts.timeSeconds! < 0 || opts.timeSeconds! > VIDEO_SEEK_MAX_SECONDS)) {
        throw new BrowserAgentError('NOT_INTERACTABLE', `timeSeconds must be between 0 and ${VIDEO_SEEK_MAX_SECONDS}.`);
      }
      if (hasDelta && (!Number.isFinite(opts.deltaSeconds) || Math.abs(opts.deltaSeconds!) > VIDEO_SEEK_MAX_SECONDS)) {
        throw new BrowserAgentError('NOT_INTERACTABLE', `deltaSeconds must be between -${VIDEO_SEEK_MAX_SECONDS} and ${VIDEO_SEEK_MAX_SECONDS}.`);
      }
      break;
    }
    case 'step_frame': {
      const frames = opts.frames ?? 1;
      if (!Number.isInteger(frames) || frames === 0 || frames < VIDEO_STEP_FRAMES_MIN || frames > VIDEO_STEP_FRAMES_MAX) {
        throw new BrowserAgentError('NOT_INTERACTABLE', `frames must be a non-zero integer between ${VIDEO_STEP_FRAMES_MIN} and ${VIDEO_STEP_FRAMES_MAX}.`);
      }
      break;
    }
    case 'set_rate': {
      if (typeof opts.rate !== 'number' || !Number.isFinite(opts.rate) || opts.rate < VIDEO_RATE_MIN || opts.rate > VIDEO_RATE_MAX) {
        throw new BrowserAgentError('NOT_INTERACTABLE', `rate must be between ${VIDEO_RATE_MIN} and ${VIDEO_RATE_MAX}.`);
      }
      break;
    }
    case 'set_volume': {
      if (typeof opts.volume !== 'number' || !Number.isFinite(opts.volume) || opts.volume < VIDEO_VOLUME_MIN || opts.volume > VIDEO_VOLUME_MAX) {
        throw new BrowserAgentError('NOT_INTERACTABLE', `volume must be between ${VIDEO_VOLUME_MIN} and ${VIDEO_VOLUME_MAX}.`);
      }
      break;
    }
    default:
      break;
  }
}

async function resolveVideoControlsAndRefs(
  cdp: CdpSession,
  refs: RefTable,
  refMap: Record<string, string>,
  items: LocatedVideo[],
  includeControls: boolean,
): Promise<void> {
  for (const item of items) {
    const ref = registerOrReuseRef(refs, refMap, item.backendNodeId, item.raw.label);
    if (ref) item.ref = ref;
    if (includeControls && item.raw.controls) {
      const resolvedItems: VideoCustomControl[] = [];
      for (const ctrl of item.raw.controls.items ?? []) {
        const { controlIndex, ...rest } = ctrl;
        const ctrlNodeId = await resolveIsolatedBackendNodeId(
          cdp,
          item.contextId,
          `globalThis.__valkadeVideoHook?.lastControlLists?.[${item.frameIndex}]?.[${controlIndex}] ?? null`,
        );
        const ctrlRef = registerOrReuseRef(refs, refMap, ctrlNodeId, rest.label);
        resolvedItems.push({ ...rest, ...(ctrlRef ? { ref: ctrlRef } : {}) });
      }
      item.resolvedControls = {
        nativeControls: Boolean(item.raw.controls.nativeControls),
        controlsAutoHidden: Boolean(item.raw.controls.controlsAutoHidden),
        items: resolvedItems,
      };
    }
  }
}

async function enumerateVideos(
  cdp: CdpSession,
  includeCues: boolean,
  includeControls: boolean,
  signal?: AbortSignal,
): Promise<LocatedVideo[]> {
  assertSignalLive(signal);
  const tree = await raceWithSignal(
    cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', undefined, INSPECT_TIMEOUT_MS),
    signal,
  );
  const frames = collectFrames(tree?.frameTree);
  const located: LocatedVideo[] = [];
  const expr = buildInspectExpression(includeCues, includeControls);

  for (const frame of frames) {
    assertSignalLive(signal);
    if (located.length >= MAX_VIDEOS_TOTAL) break;
    let contextId: number | undefined;
    try {
      const world = await raceWithSignal(
        cdp.send<{ executionContextId?: number }>(
          'Page.createIsolatedWorld',
          { frameId: frame.frameId, worldName: VIDEO_HOOK_WORLD_NAME },
          INSPECT_TIMEOUT_MS,
        ),
        signal,
      );
      contextId = world?.executionContextId;
    } catch (err) {
      if (signal?.aborted) throw err;
      continue;
    }
    if (typeof contextId !== 'number') continue;

    let evalOut: { result?: { value?: unknown }; exceptionDetails?: unknown } | null = null;
    try {
      evalOut = await raceWithSignal(
        cdp.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
          'Runtime.evaluate',
          {
            contextId,
            expression: expr,
            returnByValue: true,
            awaitPromise: false,
          },
          INSPECT_TIMEOUT_MS,
        ),
        signal,
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      continue;
    }
    if (evalOut?.exceptionDetails || !Array.isArray(evalOut?.result?.value)) continue;

    const raws = evalOut.result.value as RawVideoSnapshot[];
    for (const raw of raws) {
      assertSignalLive(signal);
      if (located.length >= MAX_VIDEOS_TOTAL) break;
      const backendNodeId = await resolveIsolatedBackendNodeId(
        cdp,
        contextId,
        `globalThis.__valkadeVideoHook?.lastList?.[${raw.frameIndex}] ?? null`,
      );
      located.push({
        frameId: frame.frameId,
        isMainFrame: frame.isMainFrame,
        contextId,
        frameIndex: raw.frameIndex,
        raw,
        ...(backendNodeId !== undefined ? { backendNodeId } : {}),
      });
    }
  }

  return located;
}

function toPublicState(item: LocatedVideo, index: number, primary: boolean): VideoPlayerState {
  const { frameIndex: _fi, area: _area, controls: _rawControls, ...rest } = item.raw;
  return {
    index,
    ...(item.ref ? { ref: item.ref } : {}),
    frame: item.isMainFrame ? 'main' : 'iframe',
    primary,
    ...rest,
    ...(item.resolvedControls ? { controls: item.resolvedControls } : {}),
  };
}

export async function inspectVideos(
  cdp: CdpSession,
  refs: RefTable,
  opts: VideoInspectOptions = {},
): Promise<VideoInspectResult> {
  const includeCues = opts.includeCues !== false;
  const includeControls = opts.includeControls !== false;
  let targetBackendNodeId: number | undefined;
  if (opts.ref) {
    targetBackendNodeId = refs.resolve(opts.ref);
  }
  const located = await enumerateVideos(cdp, includeCues, includeControls);
  const primaryIdx = choosePrimaryIndex(located);

  let selectedIndices: number[];
  if (targetBackendNodeId !== undefined) {
    const matchIdx = located.findIndex((item) => item.backendNodeId === targetBackendNodeId);
    if (matchIdx < 0) {
      throw new BrowserAgentError('NOT_INTERACTABLE', `Ref ${opts.ref} is not an HTML5 video element on this page.`);
    }
    selectedIndices = [matchIdx];
  } else if (opts.videoIndex !== undefined) {
    if (opts.videoIndex < 0 || opts.videoIndex >= located.length) {
      throw new BrowserAgentError(
        'NOT_INTERACTABLE',
        located.length === 0
          ? 'No HTML5 video elements were found on this page.'
          : `No video at index ${opts.videoIndex} (found ${located.length}).`,
      );
    }
    selectedIndices = [opts.videoIndex];
  } else {
    selectedIndices = located.map((_, idx) => idx);
  }

  const refMap: Record<string, string> = {};
  const selectedLocated = selectedIndices.map((idx) => located[idx]!);
  await resolveVideoControlsAndRefs(cdp, refs, refMap, selectedLocated, includeControls);

  const videos = selectedIndices.map((idx) => toPublicState(located[idx]!, idx, idx === primaryIdx));
  return { videos, refs: refMap, generation: refs.generation };
}

export async function controlVideo(
  cdp: CdpSession,
  refs: RefTable,
  opts: VideoControlOptions,
): Promise<VideoControlResult> {
  assertSignalLive(opts.signal);
  validateControlOptions(opts);
  let targetBackendNodeId: number | undefined;
  if (opts.ref) {
    targetBackendNodeId = refs.resolve(opts.ref);
  }

  const located = await enumerateVideos(cdp, false, false, opts.signal);
  if (located.length === 0) {
    throw new BrowserAgentError('NOT_INTERACTABLE', 'No HTML5 video elements were found on this page.');
  }

  let targetIdx = -1;
  if (targetBackendNodeId !== undefined) {
    targetIdx = located.findIndex((item) => item.backendNodeId === targetBackendNodeId);
    if (targetIdx < 0) {
      throw new BrowserAgentError('NOT_INTERACTABLE', `Ref ${opts.ref} is not an HTML5 video element on this page.`);
    }
  } else if (opts.videoIndex !== undefined) {
    if (opts.videoIndex < 0 || opts.videoIndex >= located.length) {
      throw new BrowserAgentError(
        'NOT_INTERACTABLE',
        `No video at index ${opts.videoIndex} (found ${located.length}).`,
      );
    }
    targetIdx = opts.videoIndex;
  } else {
    targetIdx = choosePrimaryIndex(located);
  }

  assertSignalLive(opts.signal);
  const target = located[targetIdx]!;
  const ctrlRes = await raceWithSignal(
    cdp.send<{
      result?: { value?: { ok?: boolean; errorCode?: string; message?: string; note?: string } };
      exceptionDetails?: { text?: string };
    }>(
      'Runtime.evaluate',
      {
        contextId: target.contextId,
        expression: buildControlExpression(target.frameIndex, opts),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      CONTROL_TIMEOUT_MS,
    ),
    opts.signal,
  );

  if (ctrlRes?.exceptionDetails) {
    throw new BrowserAgentError('CDP_ERROR', 'Video control threw an unexpected browser error.');
  }
  const value = ctrlRes?.result?.value;
  if (!value || value.ok !== true) {
    throw new BrowserAgentError(
      'NOT_INTERACTABLE',
      value?.message || 'Could not apply that control action to the video.',
    );
  }

  assertSignalLive(opts.signal);
  // Re-inspect to return the updated state (including any newly active cues & hook events).
  const afterLocated = await enumerateVideos(cdp, true, false, opts.signal);
  const primaryIdx = choosePrimaryIndex(afterLocated);
  let afterIdx =
    target.backendNodeId !== undefined
      ? afterLocated.findIndex((item) => item.backendNodeId === target.backendNodeId)
      : -1;
  if (afterIdx < 0) {
    afterIdx = afterLocated.findIndex(
      (item) => item.frameId === target.frameId && item.frameIndex === target.frameIndex,
    );
  }
  if (afterIdx < 0) {
    afterIdx = Math.min(targetIdx, afterLocated.length - 1);
  }
  if (afterIdx < 0) {
    throw new BrowserAgentError('NOT_INTERACTABLE', 'The video element disappeared after applying the action.');
  }

  const refMap: Record<string, string> = {};
  await resolveVideoControlsAndRefs(cdp, refs, refMap, [afterLocated[afterIdx]!], false);

  const updated = toPublicState(afterLocated[afterIdx]!, afterIdx, afterIdx === primaryIdx);
  return {
    action: opts.action,
    video: updated,
    refs: refMap,
    generation: refs.generation,
    ...(value.note ? { note: value.note } : {}),
  };
}
