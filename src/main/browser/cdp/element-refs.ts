/**
 * Stable element refs (`e1`, `e2`, …) for agent snapshots. A ref maps to a CDP `backendNodeId`
 * and stays valid for the life of the document, so repeated snapshots reuse refs; a cross-document
 * navigation retires every ref (using one then is a STALE_REF, not a silent wrong click).
 */
import { BrowserAgentError } from '../browser-errors';

export class RefTable {
  private byNode = new Map<number, string>();
  private byRef = new Map<string, number>();
  private labels = new Map<string, string>();
  private retired = new Set<string>();
  private next = 1;
  private gen = 1;

  get generation(): number {
    return this.gen;
  }

  refFor(backendNodeId: number, label: string): string {
    let ref = this.byNode.get(backendNodeId);
    if (!ref) {
      ref = `e${this.next++}`;
      this.byNode.set(backendNodeId, ref);
      this.byRef.set(ref, backendNodeId);
    }
    this.labels.set(ref, label);
    return ref;
  }

  label(ref: string): string | null {
    return this.labels.get(ref) ?? null;
  }

  hasNode(backendNodeId: number): boolean {
    return this.byNode.has(backendNodeId);
  }

  refOf(backendNodeId: number): string | null {
    return this.byNode.get(backendNodeId) ?? null;
  }

  /** Return the ref `refFor(backendNodeId, ...)` would assign without mutating the table. */
  peekRefFor(backendNodeId: number): string {
    return this.byNode.get(backendNodeId) ?? `e${this.next}`;
  }

  resolve(ref: string): number {
    const node = this.byRef.get(ref);
    if (node !== undefined) return node;
    if (this.retired.has(ref)) {
      throw new BrowserAgentError('STALE_REF', `Ref ${ref} is from an earlier page; take a new snapshot.`);
    }
    throw new BrowserAgentError('REF_NOT_FOUND', `Ref ${ref} is not on this page; take a new snapshot.`);
  }

  /** The page changed document: retire every ref. Numbering continues so old refs never alias. */
  invalidate(): void {
    for (const ref of this.byRef.keys()) this.retired.add(ref);
    if (this.retired.size > 5000) this.retired = new Set([...this.retired].slice(-2500));
    this.byNode = new Map();
    this.byRef = new Map();
    this.labels = new Map();
    this.gen++;
  }
}
