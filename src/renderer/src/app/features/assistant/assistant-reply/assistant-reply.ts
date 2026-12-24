import { Component, ViewEncapsulation, computed, input } from '@angular/core';
import { MarkdownDiagramsDirective } from '../../../core/markdown-diagrams.directive';
import { MarkdownImagesDirective } from '../../../core/markdown-images.directive';
import { MarkdownPipe } from '../../chat/chat-box/markdown.pipe';
import { withoutVoiceNotes } from '../assistant-text';

/** A whole reply, rendered through the chat's markdown pipeline (which sanitizes it). */
@Component({
  selector: 'app-assistant-reply',
  imports: [MarkdownPipe, MarkdownDiagramsDirective, MarkdownImagesDirective],
  template: `<div
    class="assistant-reply"
    appMarkdownDiagrams
    appMarkdownImages
    [innerHTML]="text() | markdown"
    (click)="onClick($event)"
  ></div>`,
  styleUrl: './assistant-reply.css',
  // The markup inside is written by the markdown pipe, so scoped styles would not reach it.
  encapsulation: ViewEncapsulation.None,
})
export class AssistantReplyComponent {
  readonly markdown = input.required<string>();
  protected readonly text = computed(() => withoutVoiceNotes(this.markdown()));

  /** Web links open in the browser; nothing navigates this window. */
  protected onClick(event: MouseEvent): void {
    const link = (event.target as Element | null)?.closest?.('a[href]');
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? '';
    if (/^https?:/i.test(href)) window.open(href, '_blank', 'noopener');
  }
}
