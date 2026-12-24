import { Component, effect, inject, input, signal, untracked } from '@angular/core';
import type { AssistantEditedFile, AssistantShown } from '@shared/types/assistant';
import { LucideAngularModule } from 'lucide-angular';
import { ElectronService } from '../../../core/electron.service';
import { ToolEditDiffComponent } from '../../chat/chat-box/tool-edit-diff/tool-edit-diff';

type DiffState = { status: 'loading' | 'missing' } | { status: 'ready'; diff: string };

/** The files a turn or an agent changed. One is open at a time; a turn's lone file opens by itself. */
@Component({
  selector: 'app-assistant-edits',
  imports: [LucideAngularModule, ToolEditDiffComponent],
  templateUrl: './assistant-edits.html',
  styleUrl: './assistant-edits.css',
})
export class AssistantEditsComponent {
  private readonly electron = inject(ElectronService);

  readonly edits = input.required<Extract<AssistantShown, { kind: 'edits' }>>();

  /** Where the diffs come from when it was not a turn. */
  readonly load = input<((path: string) => Promise<string>) | null>(null);

  protected readonly openPath = signal<string | null>(null);
  protected readonly diffs = signal<Record<string, DiffState>>({});

  /** What the shown diff of a file was made from: an agent at work goes on changing it. */
  private readonly counted = new Map<string, string>();

  constructor() {
    let shownId = '';
    effect(() => {
      const edits = this.edits();
      untracked(() => {
        if (edits.id === shownId) {
          const open = edits.files.find((f) => f.relativePath === this.openPath());
          if (open && this.counted.get(open.relativePath) !== this.countOf(open)) void this.fetch(open);
          return;
        }
        shownId = edits.id;
        this.openPath.set(null);
        this.diffs.set({});
        this.counted.clear();
        if (edits.files.length === 1 && !this.load()) this.toggle(edits.files[0]);
      });
    });
  }

  private countOf(file: AssistantEditedFile): string {
    return `${file.additions}:${file.deletions}`;
  }

  protected toggle(file: AssistantEditedFile): void {
    const path = file.relativePath;
    if (this.openPath() === path) {
      this.openPath.set(null);
      return;
    }
    this.openPath.set(path);
    if (this.diffs()[path]?.status !== 'ready' || this.counted.get(path) !== this.countOf(file)) void this.fetch(file);
  }

  /** The diff on screen stays until its newer one is there. */
  private async fetch(file: AssistantEditedFile): Promise<void> {
    const { id, turnId } = this.edits();
    const path = file.relativePath;
    const count = this.countOf(file);
    this.counted.set(path, count);
    if (this.diffs()[path]?.status !== 'ready') this.put(path, { status: 'loading' });
    const load = this.load();
    const diff = await (load ? load(path) : this.electron.assistantEditDiff(turnId, path)).catch(() => '');
    if (this.edits().id !== id || this.counted.get(path) !== count) return;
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
