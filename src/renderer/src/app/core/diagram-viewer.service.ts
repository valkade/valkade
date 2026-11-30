import { Injectable, signal } from '@angular/core';

/** A capture screenshot shown in the expanded viewer. */
export interface DiagramViewerImage {
  /** `nemo-asset://capture/<id>.png`; the viewer refuses any other source. */
  src: string;
  alt: string;
}

/** A diagram or screenshot shown in the expanded viewer overlay (exactly one of `svg` / `image`). */
export interface DiagramViewerRequest {
  /** Sanitized SVG markup (see `expandedDiagramSvg`); ids are unique to this copy. */
  svg?: string;
  /** A capture screenshot from rendered markdown (see `MarkdownImagesDirective`). */
  image?: DiagramViewerImage;
  /** Element to refocus when the viewer closes (the expand button that opened it). */
  returnFocus?: HTMLElement | null;
}

/** Opens rendered markdown diagrams and screenshots in the full-window viewer (`app-diagram-viewer`). */
@Injectable({ providedIn: 'root' })
export class DiagramViewerService {
  /** When non-null, the viewer overlay is shown. */
  readonly active = signal<DiagramViewerRequest | null>(null);

  open(request: DiagramViewerRequest): void {
    this.active.set(request);
  }

  close(): void {
    const current = this.active();
    if (!current) {
      return;
    }
    this.active.set(null);
    if (current.returnFocus?.isConnected) {
      current.returnFocus.focus();
    }
  }
}
