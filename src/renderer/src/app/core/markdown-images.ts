/**
 * Block layout for capture screenshots in rendered markdown.
 *
 * A paragraph holding only capture images (`![alt](nemo-asset://capture/<id>.png)`) becomes a
 * figure; two or more side by side (one paragraph, or consecutive image-only paragraphs) become a
 * grid of figures. Images inside running text stay inline. Only `div`, `figure` and `figcaption`
 * with classes are emitted, so the result survives Angular's HTML sanitizer; the expand buttons are
 * added afterwards by {@link MarkdownImagesDirective}.
 */

/** Only broker-generated capture PNGs may load in assistant markdown (no paths or query strings). */
const CAPTURE_IMAGE_URL = /^nemo-asset:\/\/capture\/[a-f0-9]{32}\.png$/;

export const IMAGE_CLASS = 'md-image';
export const IMAGE_TALL_CLASS = 'md-image--tall';
export const IMAGE_CAPTION_CLASS = 'md-image__caption';
export const IMAGE_EXPAND_CLASS = 'md-image__expand';
export const IMAGE_GRID_CLASS = 'md-image-grid';

/** Height/width ratio above which a lone screenshot (e.g. a full-page capture) is cropped to its top. */
export const TALL_IMAGE_RATIO = 1.5;

export function isCaptureImageUrl(src: string): boolean {
  // Comparing the whole match also rejects the trailing newline JavaScript's `$` accepts.
  return CAPTURE_IMAGE_URL.exec(src)?.[0] === src;
}

function isCaptureImage(node: Node): node is HTMLImageElement {
  return node.nodeName === 'IMG' && isCaptureImageUrl((node as Element).getAttribute('src') ?? '');
}

/** The capture images of a paragraph that holds nothing else (line breaks and spaces aside). */
function imageOnlyParagraph(el: Element | null): HTMLImageElement[] | null {
  if (el?.nodeName !== 'P') {
    return null;
  }
  const images: HTMLImageElement[] = [];
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 /* TEXT_NODE */) {
      if (child.textContent?.trim()) {
        return null;
      }
    } else if (isCaptureImage(child)) {
      images.push(child);
    } else if (child.nodeName !== 'BR') {
      return null;
    }
  }
  return images.length ? images : null;
}

/** The next element sibling, provided only whitespace separates the two. */
function adjacentElement(el: Element): Element | null {
  for (let node = el.nextSibling; node; node = node.nextSibling) {
    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      return node as Element;
    }
    if (node.nodeType === 3 && node.textContent?.trim()) {
      return null;
    }
  }
  return null;
}

function figure(doc: Document, image: HTMLImageElement): HTMLElement {
  const fig = doc.createElement('figure');
  fig.className = IMAGE_CLASS;
  fig.append(image);
  const caption = (image.getAttribute('title') || image.getAttribute('alt') || '').trim();
  if (caption) {
    const text = doc.createElement('figcaption');
    text.className = IMAGE_CAPTION_CLASS;
    text.textContent = caption;
    fig.append(text);
  }
  return fig;
}

/** Two and four images read best as 2-up; everything else as 3-up (narrow chats wrap to fewer). */
function gridColumns(count: number): number {
  return count === 2 || count === 4 ? 2 : 3;
}

/** Rewrites image-only paragraphs under `root` into figures and grids (see the file comment). */
export function groupMarkdownImages(root: ParentNode, doc: Document): void {
  const grouped = new Set<Element>();
  for (const paragraph of Array.from(root.querySelectorAll('p'))) {
    if (grouped.has(paragraph)) {
      continue;
    }
    const images = imageOnlyParagraph(paragraph);
    if (!images) {
      continue;
    }
    const run = [paragraph];
    for (let next = adjacentElement(paragraph); next; next = adjacentElement(next)) {
      const more = imageOnlyParagraph(next);
      if (!more) {
        break;
      }
      run.push(next as HTMLParagraphElement);
      grouped.add(next);
      images.push(...more);
    }
    let block: HTMLElement;
    if (images.length === 1) {
      block = figure(doc, images[0]!);
    } else {
      block = doc.createElement('div');
      block.className = `${IMAGE_GRID_CLASS} ${IMAGE_GRID_CLASS}--cols-${gridColumns(images.length)}`;
      block.setAttribute('role', 'group');
      block.setAttribute('aria-label', `${images.length} images`);
      block.append(...images.map((image) => figure(doc, image)));
    }
    paragraph.replaceWith(block);
    for (const extra of run.slice(1)) {
      extra.remove();
    }
  }
}
