import { Component, effect, inject, input, signal, untracked } from '@angular/core';
import type { AssistantEditedFile, AssistantShown } from '@shared/types/assistant';
import { LucideAngularModule } from 'lucide-angular';
import { ElectronService } from '../../../core/electron.service';
import { ToolEditDiffComponent } from '../../chat/chat-box/tool-edit-diff/tool-edit-diff';

type DiffState = { status: 'loading' | 'missing' } | { status: 'ready'; diff: string };

/** The files a turn changed. One is open at a time; a lone file opens by itself. */
@Component({
  selector: 'app-assistant-edits',
  imports: [LucideAngularModule, ToolEditDiffComponent],
  templateUrl: './assistant-edits.html',
  styleUrl: './assistant-edits.css',
})
export class AssistantEditsComponent {
  private readonly electron = inject(ElectronService);

  readonly edits = input.required<Extract<AssistantShown, { kind: 'edits' }>>();

  protected readonly openPath = signal<string | null>(null);
  protected readonly diffs = signal<Record<string, DiffState>>({});

  constructor() {
    let shownId = '';
    effect(() => {
      const edits = this.edits();
      if (edits.id === shownId) return;
      shownId = edits.id;
      untracked(() => {
        this.openPath.set(null);
        this.diffs.set({});
        if (edits.files.length === 1) this.toggle(edits.files[0]);
      });
    });
  }

  protected toggle(file: AssistantEditedFile): void {
    const path = file.relativePath;
    if (this.openPath() === path) {
      this.openPath.set(null);
      return;
    }
    this.openPath.set(path);
    if (this.diffs()[path]?.status !== 'ready') void this.load(path);
  }

  private async load(path: string): Promise<void> {
    const { id, turnId } = this.edits();
    this.put(path, { status: 'loading' });
    const diff = await this.electron.assistantEditDiff(turnId, path).catch(() => '');
    if (this.edits().id !== id) return;
    this.put(path, diff.trim() ? { status: 'ready', diff } : { status: 'missing' });
  }

  private put(path: string, state: DiffState): void {
    this.diffs.update((all) => ({ ...all, [path]: state }));
  }

  protected folder(path: string): string {
    return path.slice(0, path.lastIndexOf('/') + 1);
  }

  protected name(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
  }
}
