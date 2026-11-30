import { AfterViewInit, Directive, ElementRef, NgZone, OnDestroy, inject } from '@angular/core';
import { DiagramViewerService } from './diagram-viewer.service';
import { EXPAND_ICON } from './markdown-diagrams';
import {
  IMAGE_CLASS,
  IMAGE_EXPAND_CLASS,
  IMAGE_GRID_CLASS,
  IMAGE_TALL_CLASS,
  TALL_IMAGE_RATIO,
  isCaptureImageUrl,
} from './markdown-images';

/**
 * Makes capture screenshots in rendered markdown expandable (see `groupMarkdownImages`).
 *
 * Works with any writer of the host's content (`[innerHTML]`, the streaming reconciler): a
 * MutationObserver gives each screenshot figure an expand button like a diagram's, and clicking the
 * button or any screenshot opens it in the full-window {@link DiagramViewerService}. A lone very tall
 * screenshot (a full-page capture) is marked so CSS can crop it to its top.
 */
@Directive({
  selector: '[appMarkdownImages]',
  standalone: true,
})
export class MarkdownImagesDirective implements AfterViewInit, OnDestroy {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly viewer = inject(DiagramViewerService);
  private readonly zone = inject(NgZone);
  private observer: MutationObserver | null = null;

  // Buttons are inserted outside Angular templates, so clicks are delegated from the host.
  private readonly onClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    const button = target?.closest?.(`.${IMAGE_EXPAND_CLASS}`) as HTMLElement | null;
    const image = button
      ? button.closest(`.${IMAGE_CLASS}`)?.querySelector(':scope > img')
      : target instanceof HTMLImageElement ? target : null;
    if (!image || !this.host.contains(image)) {
      return;
    }
    const src = image.getAttribute('src') ?? '';
    if (!isCaptureImageUrl(src)) {
      return;
    }
    event.preventDefault();
    const returnFocus = button ?? (image.closest(`.${IMAGE_CLASS}`)?.querySelector<HTMLElement>(`.${IMAGE_EXPAND_CLASS}`) ?? null);
    this.zone.run(() => this.viewer.open({ image: { src, alt: (image as HTMLImageElement).alt }, returnFocus }));
  };

  // Image load events do not bubble, so the delegated listener runs in the capture phase.
  private readonly onLoad = (event: Event): void => {
    if (event.target instanceof HTMLImageElement && this.host.contains(event.target)) {
      this.markTall(event.target);
    }
  };

  ngAfterViewInit(): void {
    this.zone.runOutsideAngular(() => {
      this.host.addEventListener('click', this.onClick);
      this.host.addEventListener('load', this.onLoad, true);
      this.observer = new MutationObserver(() => this.scan());
      this.observer.observe(this.host, { childList: true, subtree: true });
      this.scan();
    });
  }

  ngOnDestroy(): void {
    this.host.removeEventListener('click', this.onClick);
    this.host.removeEventListener('load', this.onLoad, true);
    this.observer?.disconnect();
    this.observer = null;
  }

  private scan(): void {
    const doc = this.host.ownerDocument;
    for (const figure of Array.from(this.host.querySelectorAll(`.${IMAGE_CLASS}`))) {
      const image = figure.querySelector<HTMLImageElement>(':scope > img');
      if (image?.complete) {
        this.markTall(image);
      }
      if (figure.querySelector(`:scope > .${IMAGE_EXPAND_CLASS}`)) {
        continue;
      }
      const label = image?.alt ? `Expand image: ${image.alt}` : 'Expand image';
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = IMAGE_EXPAND_CLASS;
      button.title = 'Expand image';
      button.setAttribute('aria-label', label);
      button.innerHTML = EXPAND_ICON;
      figure.append(button);
    }
  }

  /** Grid tiles are already cropped to a fixed ratio; only a lone screenshot needs the tall crop. */
  private markTall(image: HTMLImageElement): void {
    const figure = image.parentElement;
    if (!figure?.classList.contains(IMAGE_CLASS) || figure.parentElement?.classList.contains(IMAGE_GRID_CLASS)) {
      return;
    }
    const tall = image.naturalWidth > 0 && image.naturalHeight / image.naturalWidth > TALL_IMAGE_RATIO;
    figure.classList.toggle(IMAGE_TALL_CLASS, tall);
  }
}
