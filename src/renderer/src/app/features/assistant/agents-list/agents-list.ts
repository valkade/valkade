import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import type { AssistantAgent, AssistantAgentExchange } from '@shared/types/assistant';
import { LucideAngularModule } from 'lucide-angular';
import { ThemeEngineService } from '../../../core/theme/theme-engine.service';
import { agentsInList, arrangeAgents, doingWords, hasEnded, projectWords, stopWords, type AgentTeam } from '../assistant-agents';
import { AgentThreads, type Place } from '../strands-wave/agent-threads';
import { StrandCanvas, StrandColors, type Pace, type Scene } from '../strands-wave/strand-canvas';
import { drawThreads, hangInRows } from '../strands-wave/threads-draw';

interface Row {
  agent: AssistantAgent;
  ended: boolean;
  /** Name of the lead it stands under. */
  lead: string | null;
  members: number;
}

interface Section {
  id: string;
  title: string;
  rows: Row[];
  /** Nobody in it works any more. */
  past: boolean;
}

function rowsOf({ top, members }: AgentTeam): Row[] {
  return [
    { agent: top, ended: hasEnded(top), lead: null, members: members.length },
    ...members.map((agent) => ({ agent, ended: hasEnded(agent), lead: top.name, members: 0 })),
  ];
}

/**
 * Every agent and what it does now, by the project it works in. A team hangs together on the same
 * strands as under the wave, and what its agents say to each other runs along them.
 */
@Component({
  selector: 'app-agents-list',
  imports: [LucideAngularModule],
  templateUrl: './agents-list.html',
  styleUrl: './agents-list.css',
})
export class AgentsListComponent implements AfterViewInit, Scene {
  readonly agents = input.required<readonly AssistantAgent[]>();
  readonly exchanges = input<readonly AssistantAgentExchange[]>([]);
  readonly stopping = input<ReadonlySet<string>>(new Set());
  readonly choose = output<string>();
  readonly stopAgent = output<string>();

  private readonly canvasRef = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly zone = inject(NgZone);
  private readonly colors = new StrandColors(inject(ThemeEngineService));
  private readonly threads = new AgentThreads(false);
  private canvas: StrandCanvas | null = null;

  private readonly arranged = computed(() => arrangeAgents(this.agents()));

  protected readonly sections = computed<Section[]>(() => {
    const { projects, ended } = this.arranged();
    const sections = projects.map(({ id, name, teams }) => ({
      id: `project:${id}`,
      title: name,
      rows: teams.flatMap(rowsOf),
      past: false,
    }));
    if (ended.length === 0) return sections;
    const title = 'Finished. Ask me, and they go on where they left off.';
    return [...sections, { id: 'past', title, rows: ended.flatMap(rowsOf), past: true }];
  });

  protected readonly nobody = computed(() => {
    if (this.agents().length === 0) return 'No agents yet. When I hand work to one, you can follow it here.';
    return this.arranged().projects.length === 0 ? 'Nobody is working right now.' : '';
  });

  protected readonly project = projectWords;
  protected readonly stopWords = stopWords;

  constructor() {
    // After the rows are there: the strands go to where they stand.
    afterRenderEffect(() => {
      const agents = agentsInList(this.arranged().projects);
      const exchanges = this.exchanges();
      untracked(() => {
        this.threads.sync(agents, exchanges, Date.now(), this.canvas?.animated ?? false);
        this.measure(true);
        this.zone.runOutsideAngular(() => this.canvas?.wake());
      });
    });
    effect(() => {
      this.colors.read();
      this.canvas?.paint();
    });
    inject(DestroyRef).onDestroy(() => this.canvas?.destroy());
  }

  ngAfterViewInit(): void {
    this.zone.runOutsideAngular(() => {
      this.canvas = new StrandCanvas(this.canvasRef().nativeElement, this.host, this);
    });
  }

  protected doing(agent: AssistantAgent): string {
    return this.stopping().has(agent.id) ? 'Stopping' : doingWords(agent);
  }

  protected icon(agent: AssistantAgent): string {
    return agent.state === 'done' ? 'check' : agent.state === 'failed' ? 'triangle-alert' : 'square';
  }

  /** Every working agent's point stands where its row has kept the room for it. */
  private measure(glide: boolean): void {
    const from = this.host.getBoundingClientRect();
    const places = new Map<string, Place>();
    for (const mark of this.host.querySelectorAll<HTMLElement>('[data-mark]')) {
      const at = mark.getBoundingClientRect();
      places.set(mark.dataset['mark'] ?? '', {
        x: at.left - from.left + at.width / 2,
        y: at.top - from.top + at.height / 2,
      });
    }
    this.threads.place(places, glide);
  }

  step(seconds: number): Pace {
    this.threads.step(seconds);
    const motion = this.threads.motion();
    return motion === 'acting' ? 'full' : motion === 'living' ? 'quiet' : 'rest';
  }

  settle(): void {
    this.threads.settle();
  }

  paint(ctx: CanvasRenderingContext2D): void {
    drawThreads(ctx, this.threads, hangInRows(this.threads, this.colors.gold), this.colors.gold);
  }
}
