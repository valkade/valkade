import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagramViewerService } from './diagram-viewer.service';
import { MarkdownImagesDirective } from './markdown-images.directive';

const A = `nemo-asset://capture/${'a'.repeat(32)}.png`;
const B = `nemo-asset://capture/${'b'.repeat(32)}.png`;

@Component({
  standalone: true,
  imports: [MarkdownImagesDirective],
  template: '<div class="assistant-md" appMarkdownImages [innerHTML]="html"></div>',
})
class Host {
  html = '';
}

function setNaturalSize(image: HTMLImageElement, width: number, height: number): void {
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: height });
}

describe('MarkdownImagesDirective', () => {
  let fixture: ReturnType<typeof TestBed.createComponent<Host>> | null = null;

  afterEach(() => {
    fixture?.destroy();
    fixture = null;
  });

  async function render(html: string): Promise<HTMLElement> {
    fixture = TestBed.createComponent(Host);
    fixture.componentInstance.html = html;
    fixture.detectChanges();
    await fixture.whenStable();
    // The MutationObserver runs as a microtask after the binding writes the content.
    await Promise.resolve();
    return (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.assistant-md')!;
  }

  it('gives each screenshot figure one expand button that opens the viewer', async () => {
    const el = await render(
      `<div class="md-image-grid"><figure class="md-image"><img src="${A}" alt="First"></figure>`
      + `<figure class="md-image"><img src="${B}" alt="Second"></figure></div>`,
    );
    const buttons = el.querySelectorAll<HTMLButtonElement>('.md-image__expand');
    expect(buttons).toHaveLength(2);
    expect(buttons[1]!.getAttribute('aria-label')).toBe('Expand image: Second');

    const viewer = TestBed.inject(DiagramViewerService);
    buttons[1]!.click();
    expect(viewer.active()).toEqual({ image: { src: B, alt: 'Second' }, returnFocus: buttons[1] });
  });

  it('opens a screenshot when the image itself is clicked, inline ones included', async () => {
    const el = await render(`<p>See <img src="${A}" alt="inline"> here.</p>`);
    expect(el.querySelector('.md-image__expand')).toBeNull();
    el.querySelector('img')!.click();
    expect(TestBed.inject(DiagramViewerService).active()?.image).toEqual({ src: A, alt: 'inline' });
  });

  it('ignores clicks on non-capture images and on expired figures', async () => {
    const el = await render(
      '<p><img src="data:image/png;base64,AAAA" alt="x"></p>'
      + '<figure class="md-image"><span class="capture-image-placeholder">Screenshot expired</span></figure>',
    );
    el.querySelector('img')!.click();
    el.querySelector<HTMLButtonElement>('.md-image__expand')!.click();
    expect(TestBed.inject(DiagramViewerService).active()).toBeNull();
  });

  it('marks a lone tall screenshot once it loads, but never a grid tile', async () => {
    const el = await render(
      `<figure class="md-image"><img src="${A}" alt="page"></figure>`
      + `<div class="md-image-grid"><figure class="md-image"><img src="${B}" alt="tile"></figure></div>`,
    );
    const [lone, tile] = Array.from(el.querySelectorAll('img'));
    setNaturalSize(lone!, 1280, 4096);
    setNaturalSize(tile!, 1280, 4096);
    lone!.dispatchEvent(new Event('load'));
    tile!.dispatchEvent(new Event('load'));
    expect(lone!.parentElement!.classList).toContain('md-image--tall');
    expect(tile!.parentElement!.classList).not.toContain('md-image--tall');

    setNaturalSize(lone!, 1280, 800);
    lone!.dispatchEvent(new Event('load'));
    expect(lone!.parentElement!.classList).not.toContain('md-image--tall');
  });
});
