/**
 * Isolated-world HTML5 video overlay inspector over CDP.
 *
 * Scans video player containers, overlapping DOM layers, open Shadow DOM roots, and ad-overlay
 * iframes for skip buttons (skip ad / intro / recap / credits), ad close/dismiss buttons,
 * skip countdown timers, and active ad badges. Maps interactive controls into `RefTable` so the
 * agent can click them immediately with `browser_click(ref=...)`.
 *
 * Runs strictly in `Page.createIsolatedWorld` (never enabling global `Runtime`).
 */
import { BrowserAgentError } from '../browser-errors';
import type { CdpSession } from './cdp-session';
import type { RefTable } from './element-refs';
import { VIDEO_HOOK_WORLD_NAME } from './video-hook';

export type VideoOverlayKind =
  | 'skip_ad'
  | 'skip_intro'
  | 'skip_recap'
  | 'skip_credits'
  | 'ad_close'
  | 'ad_countdown'
  | 'ad_badge';

export interface VideoAdPodInfo {
  /** 1-based current ad index in a sequential ad pod (e.g. `1` in "Ad 1 of 2"). */
  current: number;
  /** Total ads in the pod (e.g. `2` in "Ad 1 of 2"). */
  total: number;
  /** Remaining ads queued after the current one (`total - current`). */
  remainingAfterCurrent: number;
}

export interface VideoOverlayControl {
  kind: VideoOverlayKind;
  actionable: boolean;
  ref?: string;
  label: string;
  text: string;
  countdownSeconds?: number;
  remainingSeconds?: number;
  adPod?: VideoAdPodInfo;
  videoIndex?: number;
  videoRef?: string;
  frame: 'main' | 'iframe';
  rect: { x: number; y: number; width: number; height: number };
  overlapsVideo: boolean;
  disabled?: boolean;
}

export interface VideoOverlayTarget {
  videoIndex: number;
  videoRef?: string;
  label: string;
  frame: 'main' | 'iframe';
  adDetected: boolean;
  adPod?: VideoAdPodInfo;
  adRemainingSeconds?: number;
  adSignals: string[];
  overlays: VideoOverlayControl[];
}

export interface VideoOverlayInspectOptions {
  ref?: string;
  videoIndex?: number;
}

export interface VideoOverlayInspectResult {
  adDetected: boolean;
  adPod?: VideoAdPodInfo;
  adRemainingSeconds?: number;
  videos: VideoOverlayTarget[];
  detachedOverlays: VideoOverlayControl[];
  refs: Record<string, string>;
  generation: number;
}

interface FrameTreeNode {
  frame?: { id?: string };
  childFrames?: FrameTreeNode[];
}

interface FrameEntry {
  frameId: string;
  isMainFrame: boolean;
}

interface RawOverlayItem {
  overlayListIndex: number;
  kind: VideoOverlayKind;
  actionable: boolean;
  label: string;
  text: string;
  countdownSeconds?: number;
  remainingSeconds?: number;
  adPod?: VideoAdPodInfo;
  frameVideoIndex: number; // -1 if detached (e.g. ad-overlay iframe with no <video>)
  rect: { x: number; y: number; width: number; height: number };
  overlapsVideo: boolean;
  disabled?: boolean;
}

interface RawVideoOverlayGroup {
  frameVideoIndex: number;
  label: string;
  adDetected: boolean;
  adPod?: VideoAdPodInfo;
  adRemainingSeconds?: number;
  adSignals: string[];
}

interface RawFrameOverlayScan {
  videos: RawVideoOverlayGroup[];
  overlays: RawOverlayItem[];
}

const MAX_FRAMES = 24;
const MAX_VIDEOS_PER_FRAME = 16;
const MAX_OVERLAYS_PER_FRAME = 20;
const MAX_ELEMENTS_PER_FRAME = 6000;
const INSPECT_TIMEOUT_MS = 6_000;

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

function buildOverlayScanExpression(isMainFrame: boolean): string {
  return `(() => {
    const IS_MAIN_FRAME = ${isMainFrame ? 'true' : 'false'};
    const MAX_VIDEOS = ${MAX_VIDEOS_PER_FRAME};
    const MAX_OVERLAYS = ${MAX_OVERLAYS_PER_FRAME};
    const MAX_ELEMENTS = ${MAX_ELEMENTS_PER_FRAME};

    const rootObj = globalThis;
    if (!rootObj.__valkadeVideoHook) {
      rootObj.__valkadeVideoHook = { meta: new WeakMap(), lastList: [] };
    }
    const store = rootObj.__valkadeVideoHook;
    store.lastOverlayVideos = [];
    store.lastOverlayList = [];

    const clip = (s, max) => {
      if (typeof s !== 'string') return '';
      const clean = s.replace(/\\s+/g, ' ').trim();
      return clean.length > max ? clean.slice(0, max) : clean;
    };

    const rectOf = (el) => {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left || 0),
        y: Math.round(r.top || 0),
        width: Math.max(0, Math.round(r.width || 0)),
        height: Math.max(0, Math.round(r.height || 0)),
      };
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

    const isVisible = (el, r, style) => {
      if (!r || r.width < 6 || r.height < 6) return false;
      if (!style) return false;
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const op = Number.parseFloat(style.opacity || '1');
      if (Number.isFinite(op) && op <= 0.01) return false;
      let cur = parentAcrossShadow(el);
      for (let d = 0; cur && d < 6; d++, cur = parentAcrossShadow(cur)) {
        if (cur === document.body || cur === document.documentElement) break;
        const ps = window.getComputedStyle(cur);
        const pop = Number.parseFloat(ps.opacity || '1');
        if (Number.isFinite(pop) && pop <= 0.01) return false;
      }
      return true;
    };

    const overlapsRect = (a, b, margin) => {
      if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
      const m = margin || 0;
      return !(
        a.x + a.width < b.x - m ||
        a.x > b.x + b.width + m ||
        a.y + a.height < b.y - m ||
        a.y > b.y + b.height + m
      );
    };

    const getAttrHints = (el) => {
      const id = typeof el.id === 'string' ? el.id : '';
      const cls = typeof el.className === 'string'
        ? el.className
        : (typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '');
      const testId = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-uia') || el.getAttribute('data-purpose') || el.getAttribute('data-a-target') || '';
      return clip([id, cls, testId].filter(Boolean).join(' '), 240);
    };

    const AD_CONTAINER_RE = /(^|[\\s_-])(ad-showing|ad-interrupting|vjs-ad-playing|jw-flag-ads|ima-ad-container|video-ads|ad-overlay|ytp-ad-module|ytp-ad-player-overlay|ad-container|sponsored-overlay)([\\s_-]|$)/i;
    const PLAYER_CONTAINER_RE = /(^|[\\s_-])(html5-video-player|video-js|jwplayer|plyr|shaka-video-container|media-controller|video-player|player-container|vjs-tech)([\\s_-]|$)/i;

    const SKIP_AD_TEXT_RE = /\\bskip\\s*(ad|ads|advertisement|sponsor|commercial)s?\\b/i;
    const SKIP_AD_HINT_RE = /(ytp-skip-ad-button|ytp-ad-skip-button|videoaduiskipbutton|ima-skip-button|vjs-skip-button|skip[-_]?ad\\b|skipad\\b)/i;
    const SKIP_SHORT_RE = /^skip(\\s*(▶|►|>|›|»|→))?$/i;

    const SKIP_INTRO_RE = /\\bskip\\s+(intro|opening|op)\\b/i;
    const SKIP_RECAP_RE = /\\bskip\\s+(recap|previously)\\b/i;
    const SKIP_CREDITS_RE = /\\bskip\\s+(credits|ending|ed|outro|preview)\\b/i;
    const SKIP_INTRO_HINT_RE = /(skip[-_]?intro|skip[-_]?opening)/i;
    const SKIP_RECAP_HINT_RE = /(skip[-_]?recap)/i;
    const SKIP_CREDITS_HINT_RE = /(skip[-_]?credits|skip[-_]?outro|skip[-_]?ending)/i;

    const AD_CLOSE_TEXT_RE = /\\b(close|dismiss|hide)\\s*(this\\s+)?(ad|ads|advertisement|overlay|banner|promo|sponsor)\\b/i;
    const AD_CLOSE_HINT_RE = /(ytp-ad-overlay-close-button|ytp-ad-overlay-close-container|close[-_]?ad\\b|ad[-_]?close|dismiss[-_]?ad|overlay[-_]?close)/i;
    const GENERIC_CLOSE_TEXT_RE = /^(close|dismiss|×|✕|✖|╳|x)$/i;

    const COUNTDOWN_RE = /(?:skip(?:\\s*(?:ad|ads|to\\s+video))?\\s*in\\s*(\\d+)|you\\s*can\\s*skip(?:\\s*to\\s*video)?\\s*in\\s*(\\d+)|ad\\s*(?:ends|will\\s*end)\\s*in\\s*(\\d+)|video\\s*will\\s*play\\s*after\\s*ad)/i;
    const COUNTDOWN_HINT_RE = /(ytp-ad-preview-container|ytp-ad-preview-text|videoaduipreskipbutton|ad[-_]?countdown)/i;

    const AD_POD_RE = /(?:(?:ad|ads|sponsored|advertisement|commercial)\\s*(?:[·•:\\-–—(]\\s*)?)?(\\d{1,2})\\s*(?:of|\\/)\\s*(\\d{1,2})\\)?/i;
    const AD_POD_PREFIXED_RE = /\\b(ad|ads|sponsored|advertisement|commercial)\\b[\\s·•:\\-–—(]*(\\d{1,2})\\s*(?:of|\\/)\\s*(\\d{1,2})\\b/i;
    const AD_DURATION_CLOCK_RE = /\\b(\\d{1,2}):([0-5]\\d)\\b/;
    const AD_DURATION_SEC_RE = /\\b(\\d{1,3})\\s*(?:s|sec|secs|second|seconds)\\s*(?:left|remaining)?\\b/i;
    const AD_BADGE_TEXT_RE = /^(?:ad|ads|sponsored|advertisement|commercial)(?:\\s*[·•:\\-–—(]*\\s*(?:\\d{1,2}\\s*(?:of|\\/)\\s*\\d{1,2}\\)?|\\d{1,2}:[0-5]\\d|\\d{1,3}\\s*s(?:ec(?:ond)?s?)?(?:\\s*(?:left|remaining))?)){0,3}$/i;
    const AD_BADGE_HINT_RE = /(ytp-ad-badge|ytp-ad-simple-ad-badge|ytp-ad-duration-remaining|ytp-ad-text|ad[-_]?badge|ad[-_]?label|ad[-_]?pod|ad[-_]?counter|ad[-_]?remaining)/i;

    const isInteractiveTag = (el) => {
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'BUTTON') return true;
      if (tag === 'A' && el.hasAttribute('href')) return true;
      if (tag === 'INPUT') {
        const t = (el.getAttribute('type') || '').toLowerCase();
        return t === 'button' || t === 'submit' || t === 'image';
      }
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (role === 'button' || role === 'link') return true;
      const tab = el.getAttribute('tabindex');
      if (tab !== null && tab !== '' && Number(tab) >= 0) return true;
      return false;
    };

    const promoteInteractive = (el, stopAt) => {
      if (isInteractiveTag(el)) return el;
      const baseR = rectOf(el);
      const baseArea = Math.max(1, baseR.width * baseR.height);
      let cur = parentAcrossShadow(el);
      for (let d = 0; cur && d < 3; d++, cur = parentAcrossShadow(cur)) {
        if (cur === stopAt || cur === document.body || cur === document.documentElement) break;
        if (isInteractiveTag(cur)) {
          const cr = rectOf(cur);
          const cArea = cr.width * cr.height;
          if (cr.width > 420 || cr.height > 200 || (baseR.width > 0 && baseR.height > 0 && cArea > baseArea * 4.5)) {
            break;
          }
          return cur;
        }
      }
      return el;
    };

    // 1. Discover all <video> elements without MAX_ELEMENTS truncation (piercing open Shadow DOM),
    //    matching video-hook.ts's discovery order for video_index parity.
    const videos = [];
    const findVideos = (root, depth) => {
      if (!root || depth > 8 || videos.length >= MAX_VIDEOS) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node && videos.length < MAX_VIDEOS) {
        if (node.tagName === 'VIDEO') {
          videos.push(node);
        }
        if (node.shadowRoot) {
          findVideos(node.shadowRoot, depth + 1);
        }
        node = walker.nextNode();
      }
    };
    if (document.documentElement) findVideos(document.documentElement, 0);

    // 2. Compute video rects, player containers, and container-level ad signals.
    const videoMeta = videos.map((video, idx) => {
      const r = rectOf(video);
      const vStyle = window.getComputedStyle(video);
      const visible = isVisible(video, r, vStyle);
      const aria = clip(video.getAttribute('aria-label') || '', 120);
      const title = clip(video.getAttribute('title') || '', 120);
      const labelName = aria || title;
      const label = labelName ? 'video "' + labelName + '"' : 'video';

      const start = parentAcrossShadow(video);
      let bestContainer = start;
      const adSignals = [];
      const hasBox = r.width > 0 && r.height > 0;
      let cur = start;
      for (let depth = 0; cur && depth < 7; depth++, cur = parentAcrossShadow(cur)) {
        if (cur === document.body || cur === document.documentElement) break;
        const cr = rectOf(cur);
        const hints = getAttrHints(cur);
        const adAttr = cur.getAttribute('data-ad-playing') === 'true' || cur.getAttribute('data-ad') === 'true';
        if (adAttr || AD_CONTAINER_RE.test(hints)) {
          const sig = adAttr ? 'data-ad' : clip(hints, 60);
          if (sig && adSignals.indexOf(sig) === -1 && adSignals.length < 4) adSignals.push(sig);
        }
        const bounded = hasBox
          ? cr.width <= Math.max(r.width * 2.2, r.width + 240) &&
            cr.height <= Math.max(r.height * 2.2, r.height + 240)
          : PLAYER_CONTAINER_RE.test(hints);
        if (PLAYER_CONTAINER_RE.test(hints) && bounded) {
          bestContainer = cur;
          break;
        }
        if (bounded) {
          bestContainer = cur;
        }
      }

      return {
        frameVideoIndex: idx,
        video,
        rect: r,
        visible,
        container: bestContainer,
        label,
        adSignals,
      };
    });

    // 2b. Collect candidate elements: prioritize player containers and end-of-<body> overlay portals
    //     before the general document walk so large SPAs (>6000 nodes) never miss overlays.
    const allElements = [];
    const seenWalked = new Set();
    const walkInto = (root, depth, limit) => {
      if (!root || depth > 8 || allElements.length >= limit) return;
      if (root instanceof Element && !seenWalked.has(root)) {
        seenWalked.add(root);
        allElements.push(root);
        if (root.shadowRoot) walkInto(root.shadowRoot, depth + 1, limit);
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node && allElements.length < limit) {
        if (!seenWalked.has(node)) {
          seenWalked.add(node);
          allElements.push(node);
        }
        if (node.shadowRoot) {
          walkInto(node.shadowRoot, depth + 1, limit);
        }
        node = walker.nextNode();
      }
    };
    for (let i = 0; i < videoMeta.length; i++) {
      if (videoMeta[i].container) walkInto(videoMeta[i].container, 0, MAX_ELEMENTS);
    }
    if (document.body && document.body.children) {
      const bodyKids = document.body.children;
      const tailStart = Math.max(0, bodyKids.length - 24);
      for (let i = bodyKids.length - 1; i >= tailStart && allElements.length < MAX_ELEMENTS; i--) {
        walkInto(bodyKids[i], 0, MAX_ELEMENTS);
      }
    }
    if (document.documentElement && allElements.length < MAX_ELEMENTS) {
      walkInto(document.documentElement, 0, MAX_ELEMENTS);
    }

    const isInsideAdAncestor = (el) => {
      let cur = el;
      for (let d = 0; cur && d < 6; d++, cur = parentAcrossShadow(cur)) {
        if (cur === document.body || cur === document.documentElement) break;
        const hints = getAttrHints(cur);
        if (AD_CONTAINER_RE.test(hints) || cur.getAttribute('data-ad') === 'true' || cur.getAttribute('data-ad-playing') === 'true') {
          return true;
        }
      }
      return false;
    };

    const findOwnerVideo = (el, r) => {
      let best = { index: -1, overlapsVideo: false, insideContainer: false, score: -1 };
      for (let i = 0; i < videoMeta.length; i++) {
        const vm = videoMeta[i];
        const exactOv = overlapsRect(r, vm.rect, 0);
        const nearOv = exactOv || overlapsRect(r, vm.rect, 48);
        const inside = vm.container ? containsAcrossShadow(vm.container, el) : false;
        if (!nearOv && !inside) continue;
        const score =
          (vm.visible ? 100 : 0) +
          (exactOv ? 40 : nearOv ? 20 : 0) +
          (inside ? 30 : 0);
        if (score > best.score) {
          best = { index: i, overlapsVideo: nearOv, insideContainer: inside, score };
        }
      }
      return { index: best.index, overlapsVideo: best.overlapsVideo, insideContainer: best.insideContainer };
    };

    const parseCountdown = (text) => {
      const m = COUNTDOWN_RE.exec(text);
      if (!m) return undefined;
      for (let i = 1; i <= 3; i++) {
        if (m[i]) {
          const n = Number.parseInt(m[i], 10);
          if (Number.isFinite(n) && n >= 0 && n <= 3600) return n;
        }
      }
      return undefined;
    };

    const parseAdPod = (text, requireAdPrefix) => {
      const m = requireAdPrefix ? AD_POD_PREFIXED_RE.exec(text) : AD_POD_RE.exec(text);
      if (!m) return undefined;
      const cur = Number.parseInt(requireAdPrefix ? m[2] : m[1], 10);
      const tot = Number.parseInt(requireAdPrefix ? m[3] : m[2], 10);
      if (!Number.isFinite(cur) || !Number.isFinite(tot) || cur < 1 || tot < 2 || cur > tot || tot > 20) {
        return undefined;
      }
      return { current: cur, total: tot, remainingAfterCurrent: tot - cur };
    };

    const parseRemainingSeconds = (text, clockOnly) => {
      const clock = AD_DURATION_CLOCK_RE.exec(text);
      if (clock) {
        const mins = Number.parseInt(clock[1], 10);
        const secs = Number.parseInt(clock[2], 10);
        const total = mins * 60 + secs;
        if (Number.isFinite(total) && total >= 0 && total <= 3600) return total;
      }
      if (clockOnly) return undefined;
      const secMatch = AD_DURATION_SEC_RE.exec(text);
      if (secMatch) {
        const secs = Number.parseInt(secMatch[1], 10);
        if (Number.isFinite(secs) && secs >= 0 && secs <= 3600) return secs;
      }
      return undefined;
    };

    // 3. Inspect candidate elements.
    const matchedByEl = new Map();
    const candidates = [];

    for (let i = 0; i < allElements.length; i++) {
      const rawEl = allElements[i];
      const tag = (rawEl.tagName || '').toUpperCase();
      if (tag === 'VIDEO' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'META' || tag === 'HTML' || tag === 'HEAD' || tag === 'BODY') {
        continue;
      }
      // Never classify a player wrapper that wraps a <video> itself as a clickable overlay button.
      if (videos.some((v) => containsAcrossShadow(rawEl, v))) continue;

      const rawText = clip(rawEl.innerText || rawEl.textContent || '', 140);
      const aria = clip(rawEl.getAttribute('aria-label') || '', 120);
      const title = clip(rawEl.getAttribute('title') || '', 120);
      const hints = getAttrHints(rawEl);
      const combinedText = clip([aria, title, rawText].filter(Boolean).join(' '), 200);
      if (!combinedText && !hints) continue;
      // Skip large multi-sentence containers that are obviously page content, not player controls.
      if (rawText.length > 100 && !SKIP_AD_HINT_RE.test(hints) && !AD_CLOSE_HINT_RE.test(hints) && !COUNTDOWN_HINT_RE.test(hints)) {
        continue;
      }

      const rawIsActionSignal =
        SKIP_AD_TEXT_RE.test(combinedText) ||
        SKIP_AD_HINT_RE.test(hints) ||
        SKIP_SHORT_RE.test(rawText) ||
        SKIP_SHORT_RE.test(aria) ||
        SKIP_INTRO_RE.test(combinedText) ||
        SKIP_INTRO_HINT_RE.test(hints) ||
        SKIP_RECAP_RE.test(combinedText) ||
        SKIP_RECAP_HINT_RE.test(hints) ||
        SKIP_CREDITS_RE.test(combinedText) ||
        SKIP_CREDITS_HINT_RE.test(hints) ||
        AD_CLOSE_TEXT_RE.test(combinedText) ||
        AD_CLOSE_HINT_RE.test(hints) ||
        GENERIC_CLOSE_TEXT_RE.test(rawText) ||
        GENERIC_CLOSE_TEXT_RE.test(aria) ||
        GENERIC_CLOSE_TEXT_RE.test(title);
      const rawIsInfoSignal =
        COUNTDOWN_RE.test(combinedText) ||
        COUNTDOWN_HINT_RE.test(hints) ||
        AD_POD_PREFIXED_RE.test(combinedText) ||
        AD_BADGE_TEXT_RE.test(rawText) ||
        AD_BADGE_HINT_RE.test(hints);
      if (!rawIsActionSignal && !rawIsInfoSignal) continue;

      // Do not promote passive badges/countdowns onto enclosing ad click-through links.
      const el = rawIsActionSignal && !COUNTDOWN_RE.test(combinedText) ? promoteInteractive(rawEl, null) : rawEl;
      if (matchedByEl.has(el) || videos.some((v) => containsAcrossShadow(el, v))) continue;

      const r = rectOf(el);
      const style = window.getComputedStyle(el);
      if (!isVisible(el, r, style)) continue;
      // Reject huge overlays covering >85% of viewport as a single clickable element.
      if (r.width > 900 && r.height > 500) continue;

      const owner = findOwnerVideo(el, r);
      const inAdAncestor = isInsideAdAncestor(el);
      const hasVideosInFrame = videoMeta.length > 0;
      const nearVideo = owner.overlapsVideo || owner.insideContainer;

      // Re-read text/attrs from the promoted element.
      const elText = clip(el.innerText || el.textContent || rawText, 120);
      const elAria = clip(el.getAttribute('aria-label') || aria, 120);
      const elTitle = clip(el.getAttribute('title') || title, 120);
      const elHints = getAttrHints(el) || hints;
      const elCombined = clip([elAria, elTitle, elText].filter(Boolean).join(' '), 200);
      const interactive = isInteractiveTag(el) || style.cursor === 'pointer';

      let kind = null;
      let countdownSeconds = parseCountdown(elCombined);
      const hasCountdown = countdownSeconds !== undefined || COUNTDOWN_RE.test(elCombined) || COUNTDOWN_HINT_RE.test(elHints);
      const inVideoOrAdContext = nearVideo || inAdAncestor || !IS_MAIN_FRAME;

      if (SKIP_INTRO_RE.test(elCombined) || SKIP_INTRO_HINT_RE.test(elHints)) {
        if (nearVideo || !IS_MAIN_FRAME) kind = 'skip_intro';
      } else if (SKIP_RECAP_RE.test(elCombined) || SKIP_RECAP_HINT_RE.test(elHints)) {
        if (nearVideo || !IS_MAIN_FRAME) kind = 'skip_recap';
      } else if (SKIP_CREDITS_RE.test(elCombined) || SKIP_CREDITS_HINT_RE.test(elHints)) {
        if (nearVideo || !IS_MAIN_FRAME) kind = 'skip_credits';
      } else if (hasCountdown && inVideoOrAdContext) {
        kind = 'ad_countdown';
      } else if ((SKIP_AD_TEXT_RE.test(elCombined) || SKIP_AD_HINT_RE.test(elHints)) && inVideoOrAdContext) {
        kind = 'skip_ad';
      } else if ((SKIP_SHORT_RE.test(elText) || SKIP_SHORT_RE.test(elAria)) && interactive && inVideoOrAdContext) {
        kind = 'skip_ad';
      } else if ((AD_CLOSE_TEXT_RE.test(elCombined) || AD_CLOSE_HINT_RE.test(elHints)) && inVideoOrAdContext) {
        kind = 'ad_close';
      } else if (
        (GENERIC_CLOSE_TEXT_RE.test(elText) || GENERIC_CLOSE_TEXT_RE.test(elAria) || GENERIC_CLOSE_TEXT_RE.test(elTitle)) &&
        interactive &&
        ((owner.overlapsVideo && (inAdAncestor || owner.insideContainer)) || (!hasVideosInFrame && !IS_MAIN_FRAME && inAdAncestor))
      ) {
        kind = 'ad_close';
      } else if (
        (AD_BADGE_TEXT_RE.test(elText) || AD_POD_PREFIXED_RE.test(elCombined) || AD_BADGE_HINT_RE.test(elHints)) &&
        inVideoOrAdContext
      ) {
        kind = 'ad_badge';
      }

      if (!kind) continue;

      const isAdBadgeOrCountdown = kind === 'ad_badge' || kind === 'ad_countdown';
      const adPod = isAdBadgeOrCountdown
        ? parseAdPod(elCombined, !(inAdAncestor || AD_BADGE_HINT_RE.test(elHints)))
        : undefined;
      const remainingSeconds = isAdBadgeOrCountdown
        ? parseRemainingSeconds(elCombined, kind === 'ad_countdown' && countdownSeconds !== undefined)
        : undefined;

      const disabled =
        Boolean(el.disabled) ||
        el.getAttribute('aria-disabled') === 'true' ||
        style.pointerEvents === 'none';

      const actionable =
        kind !== 'ad_countdown' &&
        kind !== 'ad_badge' &&
        !disabled &&
        !hasCountdown;

      const displayName = elAria || elTitle || elText || kind.replace(/_/g, ' ');
      const rolePrefix = interactive ? 'button' : 'overlay';
      const label = rolePrefix + ' "' + clip(displayName, 80) + '"';

      matchedByEl.set(el, true);
      candidates.push({
        el,
        kind,
        actionable,
        label,
        text: clip(elText || elAria || elTitle, 120),
        ...(countdownSeconds !== undefined ? { countdownSeconds } : {}),
        ...(remainingSeconds !== undefined ? { remainingSeconds } : {}),
        ...(adPod ? { adPod } : {}),
        frameVideoIndex: owner.index,
        rect: r,
        overlapsVideo: owner.overlapsVideo,
        ...(disabled ? { disabled: true } : {}),
      });
    }

    // 4. Deduplicate nested elements of the same kind (prefer inner/outer interactive button).
    const deduped = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      let shadowed = false;
      for (let j = 0; j < candidates.length; j++) {
        if (i === j) continue;
        const other = candidates[j];
        if (other.kind !== c.kind) continue;
        if (containsAcrossShadow(other.el, c.el)) {
          // Prefer the outer interactive button over an inner text span, unless inner is interactive and outer is not.
          if (isInteractiveTag(other.el) || !isInteractiveTag(c.el)) {
            shadowed = true;
            break;
          }
        }
        if (containsAcrossShadow(c.el, other.el) && !isInteractiveTag(c.el) && isInteractiveTag(other.el)) {
          shadowed = true;
          break;
        }
      }
      if (!shadowed) deduped.push(c);
    }

    // Sort: actionable controls first (skip_ad > ad_close > skip_intro/recap/credits > countdown > badge),
    // then cap to MAX_OVERLAYS so late-DOM skip buttons are never dropped by earlier badges.
    const PRIORITY = {
      skip_ad: 0,
      ad_close: 1,
      skip_intro: 2,
      skip_recap: 3,
      skip_credits: 4,
      ad_countdown: 5,
      ad_badge: 6,
    };
    deduped.sort((a, b) => {
      if (a.actionable !== b.actionable) return a.actionable ? -1 : 1;
      return (PRIORITY[a.kind] ?? 9) - (PRIORITY[b.kind] ?? 9);
    });
    if (deduped.length > MAX_OVERLAYS) {
      deduped.length = MAX_OVERLAYS;
    }

    store.lastOverlayVideos = videoMeta.map((vm) => vm.video);
    store.lastOverlayList = deduped.map((d) => d.el);

    const adKinds = new Set(['skip_ad', 'ad_close', 'ad_countdown', 'ad_badge']);
    const videoGroups = videoMeta.map((vm) => {
      const owned = deduped.filter((d) => d.frameVideoIndex === vm.frameVideoIndex);
      const hasAdOverlay = owned.some((d) => adKinds.has(d.kind));
      const podHit = owned.find((d) => d.adPod);
      const remHit = owned.find((d) => typeof d.remainingSeconds === 'number');
      return {
        frameVideoIndex: vm.frameVideoIndex,
        label: vm.label,
        adDetected: vm.adSignals.length > 0 || hasAdOverlay,
        ...(podHit?.adPod ? { adPod: podHit.adPod } : {}),
        ...(remHit?.remainingSeconds !== undefined ? { adRemainingSeconds: remHit.remainingSeconds } : {}),
        adSignals: vm.adSignals,
      };
    });

    const overlays = deduped.map((d, idx) => ({
      overlayListIndex: idx,
      kind: d.kind,
      actionable: d.actionable,
      label: d.label,
      text: d.text,
      ...(d.countdownSeconds !== undefined ? { countdownSeconds: d.countdownSeconds } : {}),
      ...(d.remainingSeconds !== undefined ? { remainingSeconds: d.remainingSeconds } : {}),
      ...(d.adPod ? { adPod: d.adPod } : {}),
      frameVideoIndex: d.frameVideoIndex,
      rect: d.rect,
      overlapsVideo: d.overlapsVideo,
      ...(d.disabled ? { disabled: true } : {}),
    }));

    return { videos: videoGroups, overlays };
  })()`;
}

async function resolveListBackendNodeId(
  cdp: CdpSession,
  contextId: number,
  listProp: 'lastOverlayVideos' | 'lastOverlayList',
  index: number,
): Promise<number | undefined> {
  const evalRes = await cdp
    .send<{ result?: { objectId?: string } }>(
      'Runtime.evaluate',
      {
        contextId,
        expression: `globalThis.__valkadeVideoHook?.${listProp}?.[${index}] ?? null`,
        returnByValue: false,
      },
      INSPECT_TIMEOUT_MS,
    )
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

export async function inspectVideoOverlays(
  cdp: CdpSession,
  refs: RefTable,
  opts: VideoOverlayInspectOptions = {},
): Promise<VideoOverlayInspectResult> {
  let targetBackendNodeId: number | undefined;
  if (opts.ref) {
    targetBackendNodeId = refs.resolve(opts.ref);
  }

  const tree = await cdp.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree', undefined, INSPECT_TIMEOUT_MS);
  const frames = collectFrames(tree?.frameTree);
  const refMap: Record<string, string> = {};
  const allVideos: Array<{
    target: VideoOverlayTarget;
    backendNodeId?: number;
    contextId: number;
    pendingOverlays: RawOverlayItem[];
  }> = [];
  const pendingDetached: Array<{
    contextId: number;
    frameTag: 'main' | 'iframe';
    raw: RawOverlayItem;
  }> = [];

  for (const frame of frames) {
    let contextId: number | undefined;
    try {
      const world = await cdp.send<{ executionContextId?: number }>(
        'Page.createIsolatedWorld',
        { frameId: frame.frameId, worldName: VIDEO_HOOK_WORLD_NAME },
        INSPECT_TIMEOUT_MS,
      );
      contextId = world?.executionContextId;
    } catch {
      continue;
    }
    if (typeof contextId !== 'number') continue;

    let evalOut: { result?: { value?: unknown }; exceptionDetails?: unknown } | null = null;
    try {
      evalOut = await cdp.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
        'Runtime.evaluate',
        {
          contextId,
          expression: buildOverlayScanExpression(frame.isMainFrame),
          returnByValue: true,
          awaitPromise: false,
        },
        INSPECT_TIMEOUT_MS,
      );
    } catch {
      continue;
    }
    if (evalOut?.exceptionDetails || !evalOut?.result?.value || typeof evalOut.result.value !== 'object') continue;

    const scan = evalOut.result.value as RawFrameOverlayScan;
    const rawVideos = Array.isArray(scan.videos) ? scan.videos : [];
    const rawOverlays = Array.isArray(scan.overlays) ? scan.overlays : [];
    const frameTag: 'main' | 'iframe' = frame.isMainFrame ? 'main' : 'iframe';

    const localEntries = new Map<number, (typeof allVideos)[number]>();
    for (const rv of rawVideos) {
      const backendNodeId = await resolveListBackendNodeId(cdp, contextId, 'lastOverlayVideos', rv.frameVideoIndex);
      const globalIdx = allVideos.length;
      const target: VideoOverlayTarget = {
        videoIndex: globalIdx,
        label: rv.label,
        frame: frameTag,
        adDetected: Boolean(rv.adDetected),
        ...(rv.adPod ? { adPod: rv.adPod } : {}),
        ...(typeof rv.adRemainingSeconds === 'number' ? { adRemainingSeconds: rv.adRemainingSeconds } : {}),
        adSignals: Array.isArray(rv.adSignals) ? rv.adSignals : [],
        overlays: [],
      };
      const entry = {
        target,
        ...(backendNodeId !== undefined ? { backendNodeId } : {}),
        contextId,
        pendingOverlays: [] as RawOverlayItem[],
      };
      localEntries.set(rv.frameVideoIndex, entry);
      allVideos.push(entry);
    }

    for (const ro of rawOverlays) {
      const ownerEntry = ro.frameVideoIndex >= 0 ? localEntries.get(ro.frameVideoIndex) : undefined;
      if (ownerEntry) {
        ownerEntry.pendingOverlays.push(ro);
      } else {
        pendingDetached.push({ contextId, frameTag, raw: ro });
      }
    }
  }

  let selectedEntries = allVideos;
  if (targetBackendNodeId !== undefined) {
    const match = allVideos.find((v) => v.backendNodeId === targetBackendNodeId);
    if (!match) {
      throw new BrowserAgentError('NOT_INTERACTABLE', `Ref ${opts.ref} is not an HTML5 video element on this page.`);
    }
    selectedEntries = [match];
  } else if (opts.videoIndex !== undefined) {
    if (opts.videoIndex < 0 || opts.videoIndex >= allVideos.length) {
      throw new BrowserAgentError(
        'NOT_INTERACTABLE',
        allVideos.length === 0
          ? 'No HTML5 video elements were found on this page.'
          : `No video at index ${opts.videoIndex} (found ${allVideos.length}).`,
      );
    }
    selectedEntries = [allVideos[opts.videoIndex]!];
  }

  const needsOverlayRef = (ro: RawOverlayItem): boolean =>
    Boolean(ro.actionable) ||
    ro.kind === 'skip_ad' ||
    ro.kind === 'ad_close' ||
    ro.kind === 'skip_intro' ||
    ro.kind === 'skip_recap' ||
    ro.kind === 'skip_credits';

  const selectedVideos: VideoOverlayTarget[] = [];
  for (const entry of selectedEntries) {
    const videoRef = registerOrReuseRef(refs, refMap, entry.backendNodeId, entry.target.label);
    if (videoRef) entry.target.videoRef = videoRef;
    for (const ro of entry.pendingOverlays) {
      let overlayRef: string | undefined;
      if (needsOverlayRef(ro)) {
        const backendNodeId = await resolveListBackendNodeId(cdp, entry.contextId, 'lastOverlayList', ro.overlayListIndex);
        overlayRef = registerOrReuseRef(refs, refMap, backendNodeId, ro.label);
      }
      entry.target.overlays.push({
        kind: ro.kind,
        actionable: Boolean(ro.actionable),
        ...(overlayRef ? { ref: overlayRef } : {}),
        label: ro.label,
        text: ro.text,
        ...(ro.countdownSeconds !== undefined ? { countdownSeconds: ro.countdownSeconds } : {}),
        ...(ro.remainingSeconds !== undefined ? { remainingSeconds: ro.remainingSeconds } : {}),
        ...(ro.adPod ? { adPod: ro.adPod } : {}),
        videoIndex: entry.target.videoIndex,
        ...(entry.target.videoRef ? { videoRef: entry.target.videoRef } : {}),
        frame: entry.target.frame,
        rect: ro.rect,
        overlapsVideo: Boolean(ro.overlapsVideo),
        ...(ro.disabled ? { disabled: true } : {}),
      });
    }
    selectedVideos.push(entry.target);
  }

  const detachedOverlays: VideoOverlayControl[] = [];
  for (const { contextId, frameTag, raw: ro } of pendingDetached) {
    let overlayRef: string | undefined;
    if (needsOverlayRef(ro)) {
      const backendNodeId = await resolveListBackendNodeId(cdp, contextId, 'lastOverlayList', ro.overlayListIndex);
      overlayRef = registerOrReuseRef(refs, refMap, backendNodeId, ro.label);
    }
    detachedOverlays.push({
      kind: ro.kind,
      actionable: Boolean(ro.actionable),
      ...(overlayRef ? { ref: overlayRef } : {}),
      label: ro.label,
      text: ro.text,
      ...(ro.countdownSeconds !== undefined ? { countdownSeconds: ro.countdownSeconds } : {}),
      ...(ro.remainingSeconds !== undefined ? { remainingSeconds: ro.remainingSeconds } : {}),
      ...(ro.adPod ? { adPod: ro.adPod } : {}),
      frame: frameTag,
      rect: ro.rect,
      overlapsVideo: Boolean(ro.overlapsVideo),
      ...(ro.disabled ? { disabled: true } : {}),
    });
  }

  const adKinds = new Set<VideoOverlayKind>(['skip_ad', 'ad_close', 'ad_countdown', 'ad_badge']);
  const adDetected =
    selectedVideos.some((v) => v.adDetected) ||
    detachedOverlays.some((o) => adKinds.has(o.kind));
  const adPod =
    selectedVideos.find((v) => v.adPod)?.adPod ??
    detachedOverlays.find((o) => o.adPod)?.adPod;
  const adRemainingSeconds =
    selectedVideos.find((v) => v.adRemainingSeconds !== undefined)?.adRemainingSeconds ??
    detachedOverlays.find((o) => o.remainingSeconds !== undefined)?.remainingSeconds;

  return {
    adDetected,
    ...(adPod ? { adPod } : {}),
    ...(adRemainingSeconds !== undefined ? { adRemainingSeconds } : {}),
    videos: selectedVideos,
    detachedOverlays,
    refs: refMap,
    generation: refs.generation,
  };
}
