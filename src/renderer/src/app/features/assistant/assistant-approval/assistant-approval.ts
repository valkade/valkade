import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import type { AssistantApproval, AssistantApprovalAnswer } from '@shared/types/assistant';
import type { QuestionPrompt } from '@shared/types/agent-question';
import { LucideAngularModule } from 'lucide-angular';
import { AssistantReplyComponent } from '../assistant-reply/assistant-reply';
import { MarkdownPipe } from '../../chat/chat-box/markdown.pipe';
import {
  approvalAnswer,
  approvalText,
  canSendAnswers,
  collectAnswers,
  deleteEntries,
  detailParts,
  initialDrafts,
  isSingleChoice,
  pickOption,
  riskText,
  writeAnswer,
  type QuestionDrafts,
} from '../assistant-approval';

/** A press this soon after the question appeared was meant for something else. */
export const ANSWER_GUARD_MS = 500;

const PLAN_OPERATIONS = { create: 'New', modify: 'Change', delete: 'Delete' } as const;

/** One question an agent waits on, with everything needed to decide and buttons that name the action. */
@Component({
  selector: 'app-assistant-approval',
  imports: [LucideAngularModule, AssistantReplyComponent],
  providers: [MarkdownPipe],
  templateUrl: './assistant-approval.html',
  styleUrl: './assistant-approval.css',
})
export class AssistantApprovalComponent {
  readonly approval = input.required<AssistantApproval>();
  readonly busy = input(false);
  readonly problem = input<string | null>(null);
  readonly answer = output<AssistantApprovalAnswer>();

  private readonly markdown = inject(MarkdownPipe);
  protected readonly drafts = signal<QuestionDrafts>({});
  protected readonly text = computed(() => approvalText(this.approval()));
  protected readonly singleChoice = computed(() => isSingleChoice(this.approval()));
  protected readonly planOperations = PLAN_OPERATIONS;
  private shownAt = 0;

  protected readonly command = computed(() => {
    const a = this.approval();
    return a.kind === 'command' ? a.payload : null;
  });
  protected readonly plan = computed(() => {
    const a = this.approval();
    return a.kind === 'plan' ? a.payload : null;
  });
  protected readonly ask = computed(() => {
    const a = this.approval();
    return a.kind === 'question' ? a.payload : null;
  });
  protected readonly deletes = computed(() => {
    const a = this.approval();
    return a.kind === 'delete' ? deleteEntries(a.payload) : [];
  });
  protected readonly risk = computed(() => {
    const command = this.command();
    return command ? riskText(command) : null;
  });
  protected readonly riskReason = computed(() => {
    const command = this.command();
    if (command?.riskAssessmentStatus !== 'ok') return '';
    const reason = command.riskDescription?.trim() ?? '';
    return reason === command.message.trim() ? '' : reason;
  });
  protected readonly details = computed(() =>
    (this.command()?.details ?? [])
      .map(detailParts)
      // The command box already shows this value.
      .filter((d) => d.name && (!d.value || d.value !== this.command()?.commandText.trim())),
  );
  protected readonly canSend = computed(() => {
    const ask = this.ask();
    return !!ask && canSendAnswers(ask.questions, this.drafts(), ask.allowSkip === true);
  });

  constructor() {
    // Pushes repeat the same question; what was picked so far must survive them.
    const requestId = computed(() => this.approval().requestId);
    effect(() => {
      requestId();
      untracked(() => {
        this.shownAt = performance.now();
        this.drafts.set(initialDrafts(this.ask()?.questions ?? []));
      });
    });
  }

  /** Messages carry inline marks (`web_search`), so they go through the sanitizing pipeline. */
  protected html(text: string): string {
    return this.markdown.transform(text);
  }

  /** False for a press that was under way before the question was there to be read. */
  private meant(): boolean {
    return !this.busy() && performance.now() - this.shownAt >= ANSWER_GUARD_MS;
  }

  protected act(action: 'confirm' | 'confirm_session' | 'cancel'): void {
    if (!this.meant()) return;
    this.answer.emit(approvalAnswer(this.approval(), action));
  }

  protected send(): void {
    const ask = this.ask();
    if (!ask || !this.canSend() || !this.meant()) return;
    this.answer.emit(approvalAnswer(this.approval(), 'confirm', collectAnswers(ask.questions, this.drafts())));
  }

  protected pick(question: QuestionPrompt, optionId: string): void {
    if (this.busy()) return;
    if (this.singleChoice()) {
      if (!this.meant()) return;
      const drafts = pickOption({}, question, optionId);
      this.answer.emit(approvalAnswer(this.approval(), 'confirm', collectAnswers([question], drafts)));
      return;
    }
    this.drafts.set(pickOption(this.drafts(), question, optionId));
  }

  protected write(question: QuestionPrompt, event: Event): void {
    this.drafts.set(writeAnswer(this.drafts(), question, (event.target as HTMLInputElement).value));
  }

  protected picked(question: QuestionPrompt, optionId: string): boolean {
    return this.drafts()[question.id]?.optionIds.includes(optionId) ?? false;
  }
}
