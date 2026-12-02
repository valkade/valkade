/**
 * Accessibility-tree snapshot as compact text for the agent:
 *
 *   - heading "Sign in" [level=1]
 *   - textbox "Email" [ref=e3] [focused]
 *   - button "Continue" [ref=e4]
 *
 * Interactive and focusable nodes get refs; structural noise (generic/none/ignored) is flattened.
 * Pure: input is `Accessibility.getFullAXTree` nodes.
 */
import type { RefTable } from './element-refs';

export interface AXValue {
  type?: string;
  value?: unknown;
}

export interface AXProperty {
  name: string;
  value: AXValue;
}

export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: AXProperty[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

export interface MediaElementHint {
  backendNodeId: number;
  kind: 'image' | 'canvas' | 'svg' | 'video';
  name: string;
  width: number;
  height: number;
}

export interface DomSnapshotDocument {
  nodes?: {
    parentIndex?: number[];
    nodeName?: number[];
    backendNodeId?: number[];
    attributes?: number[][];
  };
  layout?: {
    nodeIndex?: number[];
    bounds?: number[][];
    styles?: number[][];
  };
}

export interface DomSnapshotPayload {
  documents?: DomSnapshotDocument[];
  strings?: string[];
}

export interface AxSnapshotOptions {
  maxChars: number;
  maxNodes: number;
  mediaHints?: readonly MediaElementHint[];
}

export interface AxSnapshot {
  text: string;
  refCount: number;
  truncated: boolean;
  /** Ref → `role "name"` label for every ref in `text`. */
  refs: Record<string, string>;
}

export const DEFAULT_AX_SNAPSHOT_OPTIONS: AxSnapshotOptions = { maxChars: 30_000, maxNodes: 1500 };

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem',
  'textarea', 'ComboBoxMenuButton', 'PopUpButton', 'ToggleButton',
]);
const MEDIA_ROLES = new Set([
  'image', 'canvas', 'Canvas', 'figure', 'video', 'Video',
  'graphics-document', 'graphics-object', 'graphics-symbol',
  'SvgRoot', 'SVGRoot', 'imageMap',
]);
const FLATTENED_ROLES = new Set(['generic', 'none', 'presentation', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'WebArea', 'Section', 'paragraph', 'group', 'div']);
const SHOWN_STATES = ['checked', 'selected', 'expanded', 'pressed', 'disabled', 'required', 'focused', 'readonly', 'invalid'];
const MAX_NAME = 200;
const MAX_LABEL = 240;
const MIN_SUPPLEMENTAL_MEDIA_PX = 24;
const MIN_SUPPLEMENTAL_SVG_PX = 48;
const MAX_SUPPLEMENTAL_MEDIA = 60;
const MAX_SRC_FILENAME = 60;

function str(value: AXValue | undefined): string {
  const v = value?.value;
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

function clip(text: string): string {
  const oneLine = text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_NAME ? `${oneLine.slice(0, MAX_NAME - 1)}…` : oneLine;
}

function quote(text: string): string {
  return JSON.stringify(clip(text));
}

/**
 * Format a ref label (`role "name"` or `role`) guaranteed to stay within `MAX_LABEL` characters
 * so Electron's `RefTable` and Python's 240-char `_clean()` cache always agree verbatim.
 */
function formatRefLabel(role: string, name: string): { label: string; quotedName: string } {
  const cleaned = clip(name);
  if (!cleaned) return { label: role, quotedName: '' };
  let quoted = JSON.stringify(cleaned);
  let label = `${role} ${quoted}`;
  if (label.length <= MAX_LABEL) return { label, quotedName: quoted };
  const budget = Math.max(8, MAX_LABEL - role.length - 1);
  let end = cleaned.length;
  while (end > 1) {
    end = Math.max(1, end - Math.max(1, Math.ceil((quoted.length - budget) / 2)));
    quoted = JSON.stringify(`${cleaned.slice(0, end)}…`);
    if (quoted.length <= budget) break;
  }
  label = `${role} ${quoted}`;
  if (label.length > MAX_LABEL) {
    label = label.slice(0, MAX_LABEL);
  }
  return { label, quotedName: quoted };
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

function safeSrcFilename(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /^(?:data|blob|javascript|about):/i.test(trimmed)) return '';
  const noQuery = trimmed.split(/[?#]/, 1)[0] ?? '';
  const seg = noQuery.split('/').filter(Boolean).pop() ?? '';
  if (!seg || seg === '.' || seg === '..') return '';
  let decoded = seg;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    // Keep raw segment if percent-encoding is malformed.
  }
  const clean = decoded.replace(/\s+/g, ' ').trim();
  if (!clean || !/[A-Za-z0-9]/.test(clean)) return '';
  return clean.length > MAX_SRC_FILENAME ? `${clean.slice(0, MAX_SRC_FILENAME - 1)}…` : clean;
}

function mediaKindForTag(tagName: string): MediaElementHint['kind'] | null {
  switch (tagName.toUpperCase()) {
    case 'IMG':
      return 'image';
    case 'CANVAS':
      return 'canvas';
    case 'SVG':
      return 'svg';
    case 'VIDEO':
      return 'video';
    default:
      return null;
  }
}

/**
 * Extract rendered visual elements (`img`, `canvas`, `svg`, `video`) from a CDP
 * `DOMSnapshot.captureSnapshot({ computedStyles: ['visibility', 'opacity'] })` payload.
 * Bounds from Chromium DOMSnapshot are in device pixels, so divide by `scaleFactor` to obtain CSS px.
 */
export function extractMediaElementHints(snapshot: DomSnapshotPayload | null | undefined, scaleFactor = 1): MediaElementHint[] {
  if (!snapshot || !Array.isArray(snapshot.documents) || !Array.isArray(snapshot.strings)) return [];
  const dpr = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const strings = snapshot.strings;
  const seen = new Set<number>();
  const hints: MediaElementHint[] = [];

  for (const doc of snapshot.documents) {
    const nodeNames = doc.nodes?.nodeName;
    const backendIds = doc.nodes?.backendNodeId;
    const parentIndices = doc.nodes?.parentIndex;
    const attributes = doc.nodes?.attributes;
    const layoutNodes = doc.layout?.nodeIndex;
    const layoutBounds = doc.layout?.bounds;
    const layoutStyles = doc.layout?.styles;
    if (!Array.isArray(nodeNames) || !Array.isArray(backendIds) || !Array.isArray(layoutNodes) || !Array.isArray(layoutBounds)) {
      continue;
    }

    const isNestedSvg = (nodeIdx: number): boolean => {
      if (!Array.isArray(parentIndices)) return false;
      let cur = parentIndices[nodeIdx];
      let hops = 0;
      while (typeof cur === 'number' && cur >= 0 && cur < nodeNames.length && hops++ < 64) {
        const parentTag = strings[nodeNames[cur]!] ?? '';
        if (parentTag.toUpperCase() === 'SVG') return true;
        const next = parentIndices[cur];
        if (next === cur) break;
        cur = next;
      }
      return false;
    };

    const layoutIndexByNode = new Map<number, number>();
    for (let li = 0; li < layoutNodes.length; li++) {
      const ni = layoutNodes[li];
      if (typeof ni === 'number' && !layoutIndexByNode.has(ni)) {
        layoutIndexByNode.set(ni, li);
      }
    }

    const hasZeroOpacityAncestor = (nodeIdx: number): boolean => {
      if (!Array.isArray(parentIndices) || !Array.isArray(layoutStyles)) return false;
      let cur = parentIndices[nodeIdx];
      let hops = 0;
      while (typeof cur === 'number' && cur >= 0 && cur < nodeNames.length && hops++ < 64) {
        const pli = layoutIndexByNode.get(cur);
        if (pli !== undefined) {
          const pStyles = layoutStyles[pli];
          if (Array.isArray(pStyles) && pStyles[1] !== undefined) {
            const opStr = strings[pStyles[1]!] ?? '';
            if (opStr !== '') {
              const opacity = Number(opStr);
              if (Number.isFinite(opacity) && opacity <= 0) return true;
            }
          }
        }
        const next = parentIndices[cur];
        if (next === cur) break;
        cur = next;
      }
      return false;
    };

    for (let li = 0; li < layoutNodes.length; li++) {
      const ni = layoutNodes[li]!;
      const tag = strings[nodeNames[ni]!] ?? '';
      const kind = mediaKindForTag(tag);
      if (!kind) continue;
      if (kind === 'svg' && isNestedSvg(ni)) continue;
      const backendNodeId = backendIds[ni];
      if (typeof backendNodeId !== 'number' || backendNodeId <= 0 || seen.has(backendNodeId)) continue;

      const styles = Array.isArray(layoutStyles) ? layoutStyles[li] : undefined;
      if (Array.isArray(styles)) {
        const vis = styles[0] !== undefined ? (strings[styles[0]!] ?? '').toLowerCase() : '';
        if (vis === 'hidden' || vis === 'collapse') continue;
        const opStr = styles[1] !== undefined ? (strings[styles[1]!] ?? '') : '';
        if (opStr !== '') {
          const opacity = Number(opStr);
          if (Number.isFinite(opacity) && opacity <= 0) continue;
        }
      }
      if (hasZeroOpacityAncestor(ni)) continue;

      const bounds = layoutBounds[li];
      if (!Array.isArray(bounds) || bounds.length < 4) continue;
      const rawX = bounds[0]!;
      const rawY = bounds[1]!;
      const rawW = bounds[2]!;
      const rawH = bounds[3]!;
      if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawW) || !Number.isFinite(rawH)) continue;
      if (rawX + rawW <= 0 || rawY + rawH <= 0) continue;
      const width = Math.round(rawW / dpr);
      const height = Math.round(rawH / dpr);
      if (width < 1 || height < 1) continue;

      let alt = '';
      let ariaLabel = '';
      let title = '';
      let src = '';
      const attrPairs = Array.isArray(attributes) ? attributes[ni] : undefined;
      if (Array.isArray(attrPairs)) {
        for (let ai = 0; ai + 1 < attrPairs.length; ai += 2) {
          const attrName = (strings[attrPairs[ai]!] ?? '').toLowerCase();
          const attrVal = strings[attrPairs[ai + 1]!] ?? '';
          if (attrName === 'alt') alt = attrVal;
          else if (attrName === 'aria-label') ariaLabel = attrVal;
          else if (attrName === 'title') title = attrVal;
          else if (attrName === 'src') src = attrVal;
        }
      }
      const name = clip(alt) || clip(ariaLabel) || clip(title) || (kind === 'image' ? safeSrcFilename(src) : '');
      seen.add(backendNodeId);
      hints.push({ backendNodeId, kind, name, width, height });
    }
  }
  return hints;
}

export function buildAxSnapshot(nodes: readonly AXNode[], refs: RefTable, opts: AxSnapshotOptions = DEFAULT_AX_SNAPSHOT_OPTIONS): AxSnapshot {
  const byId = new Map(nodes.map((n) => [n.nodeId, n] as const));
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId));
  const hintsByNode = new Map<number, MediaElementHint>();
  for (const hint of opts.mediaHints ?? []) {
    hintsByNode.set(hint.backendNodeId, hint);
  }
  const emittedNodes = new Set<number>();
  const lines: string[] = [];
  let chars = 0;
  let visited = 0;
  let refCount = 0;
  let truncated = false;
  const refLabels: Record<string, string> = {};

  const emit = (depth: number, line: string): boolean => {
    const full = `${'  '.repeat(Math.min(depth, 20))}- ${line}`;
    if (chars + full.length + 1 > opts.maxChars || visited > opts.maxNodes) {
      truncated = true;
      return false;
    }
    lines.push(full);
    chars += full.length + 1;
    return true;
  };

  const walk = (node: AXNode, depth: number, parentName: string): boolean => {
    if (++visited > opts.maxNodes) {
      truncated = true;
      return false;
    }
    const role = str(node.role);
    const name = str(node.name);
    let childDepth = depth;
    if (!node.ignored && role === 'StaticText') {
      if (name.trim() && clip(name) !== clip(parentName)) {
        if (!emit(depth, `text ${quote(name)}`)) return false;
      }
      return true;
    }
    if (!node.ignored && !FLATTENED_ROLES.has(role) && role) {
      const isMedia = MEDIA_ROLES.has(role);
      const hint = isMedia && typeof node.backendDOMNodeId === 'number' ? hintsByNode.get(node.backendDOMNodeId) : undefined;
      const effectiveName = name.trim() || (hint?.name ?? '');
      const formatted = formatRefLabel(role, effectiveName);
      const parts = [role];
      if (formatted.quotedName) parts.push(formatted.quotedName);
      const focusable = prop(node, 'focusable') === true;
      const interactive = (INTERACTIVE_ROLES.has(role) || focusable) && prop(node, 'disabled') !== true;
      const needsRef = (interactive || isMedia) && typeof node.backendDOMNodeId === 'number';
      const pendingRef = needsRef ? refs.peekRefFor(node.backendDOMNodeId!) : undefined;
      if (pendingRef) {
        parts.push(`[ref=${pendingRef}]`);
      }
      if (hint) {
        parts.push(`[${hint.width}x${hint.height}]`);
      }
      const level = prop(node, 'level');
      if (typeof level === 'number') parts.push(`[level=${level}]`);
      const value = str(node.value);
      const isProtected = prop(node, 'protected') === true;
      if (value && !isProtected && (role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton' || role === 'slider')) {
        parts.push(`[value=${quote(value)}]`);
      }
      for (const state of SHOWN_STATES) {
        const v = prop(node, state);
        if (v === true || v === 'true' || v === 'mixed') parts.push(v === 'mixed' ? `[${state}=mixed]` : `[${state}]`);
      }
      if (role === 'link') {
        const url = prop(node, 'url');
        if (typeof url === 'string' && url && !url.startsWith('javascript:')) parts.push(`[url=${clip(url)}]`);
      }
      if (!emit(depth, parts.join(' '))) return false;
      if (needsRef) {
        const ref = refs.refFor(node.backendDOMNodeId!, formatted.label);
        refLabels[ref] = formatted.label;
        refCount++;
        emittedNodes.add(node.backendDOMNodeId!);
      }
      childDepth = depth + 1;
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child && !walk(child, childDepth, name)) return false;
    }
    return true;
  };

  if (root) walk(root, 0, '');

  // Append substantial rendered visual elements the AX tree ignored (e.g. `<img alt="">`, unlabeled `<canvas>`/`<svg>`).
  if (!truncated && opts.mediaHints?.length) {
    let added = 0;
    for (const hint of opts.mediaHints) {
      if (added >= MAX_SUPPLEMENTAL_MEDIA) break;
      if (emittedNodes.has(hint.backendNodeId)) continue;
      const minSize = hint.kind === 'svg' ? MIN_SUPPLEMENTAL_SVG_PX : MIN_SUPPLEMENTAL_MEDIA_PX;
      if (hint.width < minSize || hint.height < minSize) continue;
      const formatted = formatRefLabel(hint.kind, hint.name);
      const pendingRef = refs.peekRefFor(hint.backendNodeId);
      visited++;
      if (!emit(0, `${formatted.label} [ref=${pendingRef}] [${hint.width}x${hint.height}]`)) break;
      const ref = refs.refFor(hint.backendNodeId, formatted.label);
      refLabels[ref] = formatted.label;
      refCount++;
      emittedNodes.add(hint.backendNodeId);
      added++;
    }
  }

  if (truncated) lines.push('- … (snapshot truncated; scroll or narrow the page and snapshot again)');
  return { text: lines.join('\n'), refCount, truncated, refs: refLabels };
}
