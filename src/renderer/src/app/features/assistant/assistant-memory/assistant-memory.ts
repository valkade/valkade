import { Component, ElementRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import type { AssistantMemoryItem, AssistantResult } from '@shared/types/assistant';
import { LucideAngularModule } from 'lucide-angular';
import { ElectronService } from '../../../core/electron.service';

interface MemoryGroup {
  id: string;
  title: string;
  items: AssistantMemoryItem[];
}

const FAILED = 'That didn’t go through. Try again.';
const DATE = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** What the assistant remembers, for the user to read, correct and delete. */
@Component({
  selector: 'app-assistant-memory',
  imports: [LucideAngularModule],
  templateUrl: './assistant-memory.html',
  styleUrl: './assistant-memory.css',
})
export class AssistantMemoryComponent {
  private readonly electron = inject(ElectronService);

  /** Changes when the assistant saved or forgot something: what is on screen is old then. */
  readonly version = input('');

  private readonly fieldRef = viewChild<ElementRef<HTMLTextAreaElement>>('field');

  protected readonly items = signal<AssistantMemoryItem[] | null>(null);
  protected readonly on = signal(true);
  protected readonly problem = signal<string | null>(null);
  /** The memory whose words are being changed, or that is about to be deleted. */
  protected readonly editing = signal<string | null>(null);
  protected readonly deleting = signal<string | null>(null);
  protected readonly busy = signal(false);

  /** About the user first, then each project by name. */
  protected readonly groups = computed<MemoryGroup[]>(() => {
    const groups = new Map<string, MemoryGroup>();
    for (const item of this.items() ?? []) {
      const id = item.project?.id ?? '';
      const group = groups.get(id) ?? { id, title: item.project?.name || (id ? 'A project' : 'About you'), items: [] };
      // The latest on top.
      group.items.unshift(item);
      groups.set(id, group);
    }
    return [...groups.values()].sort((a, b) => (a.id ? 1 : 0) - (b.id ? 1 : 0) || a.title.localeCompare(b.title));
  });

  constructor() {
    effect(() => {
      this.version();
      untracked(() => void this.load());
    });
    effect(() => {
      const field = this.fieldRef()?.nativeElement;
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    });
  }

  protected date(item: AssistantMemoryItem): string {
    const at = new Date(item.at);
    return Number.isNaN(at.getTime()) ? '' : DATE.format(at);
  }

  private async load(): Promise<void> {
    const result = await this.electron.assistantMemories().catch(() => ({ ok: false as const, error: FAILED }));
    if (result.ok) {
      this.items.set(result.items);
      this.on.set(result.on);
      this.problem.set(null);
    } else {
      this.problem.set(result.error);
    }
  }

  protected edit(item: AssistantMemoryItem): void {
    this.deleting.set(null);
    this.problem.set(null);
    this.editing.set(item.id);
  }

  protected askToDelete(item: AssistantMemoryItem): void {
    this.editing.set(null);
    this.problem.set(null);
    this.deleting.set(item.id);
  }

  protected onEditKey(event: KeyboardEvent, item: AssistantMemoryItem): void {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      // Only this field closes, not the whole view.
      event.preventDefault();
      this.editing.set(null);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.save(item, (event.target as HTMLTextAreaElement).value);
    }
  }

  protected async save(item: AssistantMemoryItem, words: string): Promise<void> {
    const text = words.replace(/\s+/g, ' ').trim();
    if (!text || text === item.text) {
      this.editing.set(null);
      return;
    }
    if (await this.attempt(this.electron.assistantMemoryEdit(item.id, text))) this.editing.set(null);
  }

  protected async remove(item: AssistantMemoryItem): Promise<void> {
    if (await this.attempt(this.electron.assistantMemoryRemove(item.id))) this.deleting.set(null);
  }

  protected async setOn(on: boolean): Promise<void> {
    await this.attempt(this.electron.assistantMemoryOn(on));
  }

  private async attempt(request: Promise<AssistantResult>): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    const result = await request.catch(() => ({ ok: false as const, error: FAILED }));
    if (result.ok) await this.load();
    else this.problem.set(result.error.trim() || FAILED);
    this.busy.set(false);
    return result.ok;
  }
}
