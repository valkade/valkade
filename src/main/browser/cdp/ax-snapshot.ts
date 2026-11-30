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

export interface AxSnapshotOptions {
  maxChars: number;
  maxNodes: number;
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
const FLATTENED_ROLES = new Set(['generic', 'none', 'presentation', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'WebArea', 'Section', 'paragraph', 'group', 'div']);
const SHOWN_STATES = ['checked', 'selected', 'expanded', 'pressed', 'disabled', 'required', 'focused', 'readonly', 'invalid'];
const MAX_NAME = 200;

function str(value: AXValue | undefined): string {
  const v = value?.value;
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_NAME ? `${oneLine.slice(0, MAX_NAME - 1)}…` : oneLine;
}

function quote(text: string): string {
  return JSON.stringify(clip(text));
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

export function buildAxSnapshot(nodes: readonly AXNode[], refs: RefTable, opts: AxSnapshotOptions = DEFAULT_AX_SNAPSHOT_OPTIONS): AxSnapshot {
  const byId = new Map(nodes.map((n) => [n.nodeId, n] as const));
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId));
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
      const parts = [role];
      if (name.trim()) parts.push(quote(name));
      const focusable = prop(node, 'focusable') === true;
      if ((INTERACTIVE_ROLES.has(role) || focusable) && typeof node.backendDOMNodeId === 'number' && prop(node, 'disabled') !== true) {
        const label = name.trim() ? `${role} ${quote(name)}` : role;
        const ref = refs.refFor(node.backendDOMNodeId, label);
        parts.push(`[ref=${ref}]`);
        refLabels[ref] = label;
        refCount++;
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
      childDepth = depth + 1;
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child && !walk(child, childDepth, name)) return false;
    }
    return true;
  };

  if (root) walk(root, 0, '');
  if (truncated) lines.push('- … (snapshot truncated; scroll or narrow the page and snapshot again)');
  return { text: lines.join('\n'), refCount, truncated, refs: refLabels };
}
