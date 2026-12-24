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
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { AssistantAgent, AssistantAgentExchange } from '@shared/types/assistant';
import { ThemeEngineService } from '../../../core/theme/theme-engine.service';
import { agentsOnWave, doingWords, projectWords } from '../assistant-agents';
import { AgentThreads, spreadAgents } from './agent-threads';
import { StrandCanvas, StrandColors, type Pace, type Scene } from './strand-canvas';
import { LoudnessTrail, drawStrands, mixColors } from './strands-draw';
import { drawThreads, hangFromWave } from './threads-draw';

/** Keep drawing this long after the wave stops, so it settles instead of freezing mid-swing. */
const SETTLE_MS = 900;
/** The wave's own height; what is more than that belongs to the agents under it. */
export const WAVE_HEIGHT = 84;
/** With agents under it. The same for one and for a dozen, so nothing moves as they come and go. */
export const AGENTS_HEIGHT = 168;
const ROWS = { alone: 118, lead: 100, member: 138 };
/** Room a point needs to have its name under it, and how many names are still calm. */
const NAME_ROOM = 92;
const MOST_NAMES = 6;

/** A point as something to press, and to hear. */
interface PointButton {
  id: string;
  name: string;
  doing: string;
  label: string;
  /** Its team's strands go down from it, so its name stands beside it. */
  lead: boolean;
}

/**
 * The assistant's voice as one twisting wave of fine lines: gold when it speaks, ivory when the user
 * does, a calm line in between. `level` and `speaker` are read once per frame, outside Angular.
 * Its agents are strands that part from it, each with a point at its end.
 */
@Component({
  selector: 'app-strands-wave',
  templateUrl: './strands-wave.html',
  styleUrl: './strands-wave.css',
})
export class StrandsWaveComponent implements AfterViewInit, Scene {
  /** Loudness now, 0 to 1. */
  readonly level = input.required<() => number>();
  readonly speaker = input<() => 'you' | 'assistant' | null>(() => 'assistant');
  /** False rests the animation; the last frames settle first. */
  readonly running = input(true);
  readonly agents = input<readonly AssistantAgent[]>([]);
  readonly exchanges = input<readonly AssistantAgentExchange[]>([]);
  /** There is room for the agents under the wave. */
  readonly roomy = input(true);
  readonly choose = output<string>();

  private readonly canvasRef = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly zone = inject(NgZone);
  private readonly colors = new StrandColors(inject(ThemeEngineService));

  private canvas: StrandCanvas | null = null;
  private readonly trail = new LoudnessTrail();
  private time = 0;
  /** 0 is the assistant's gold, 1 the user's ivory. */
  private tint = 0;
  private stopAt = 0;

  private readonly threads = new AgentThreads(true);
  private placedFor = '';
  /** The agents fade while the component opens to show something else. */
  private agentsFade = 0;

  /** Agents are on the picture, also one whose strand is still on its way back. */
  readonly peopled = signal(false);
  protected readonly room = signal(0);

  protected readonly points = computed<PointButton[]>(() => {
    if (!this.roomy()) return [];
    const agents = new Map(this.agents().map((a) => [a.id, a]));
    const shown = agentsOnWave(this.agents()).filter((a) => a.shown);
    return shown.map(({ id }) => {
      const agent = agents.get(id)!;
      const doing = doingWords(agent);
      return {
        id,
        name: agent.name,
        doing,
        label: `${agent.name}, ${doing}, ${projectWords(agent)}`,
        lead: shown.some((a) => a.parent === id),
      };
    });
  });

  protected readonly named = computed(() => this.room() >= NAME_ROOM && this.points().length <= MOST_NAMES);

  constructor() {
    effect(() => {
      this.running();
      // Read here too, so the still picture changes color with the speaker.
      this.speaker()();
      this.wake();
    });
    effect(() => {
      const agents = agentsOnWave(this.agents());
      const exchanges = this.exchanges();
      const roomy = this.roomy();
      untracked(() => {
        // Behind something else that is open nobody sees a handoff, and it is not shown afterwards.
        this.threads.sync(agents, exchanges, Date.now(), roomy && (this.canvas?.animated ?? false));
        this.arrange(true);
        this.wake();
      });
    });
    // A still picture draws no next frame to bring new buttons to their points.
    afterRenderEffect(() => {
      this.points();
      this.moveButtons(this.canvas?.width ?? 0);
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
    this.arrange(false);
    this.wake();
  }

  private wake(): void {
    this.zone.runOutsideAngular(() => this.canvas?.wake());
  }

  /** Give every point its place again when one came or went, or the width changed. */
  private arrange(glide: boolean): void {
    const width = this.canvas?.width ?? 0;
    const key = `${this.threads.revision}:${width}`;
    if (key === this.placedFor) return;
    this.placedFor = key;
    const { places, room } = spreadAgents([...this.threads.nodes.values()], width, ROWS);
    this.threads.place(places, glide);
    this.room.set(room);
    this.peopled.set(this.threads.nodes.size > 0);
  }

  step(seconds: number, now: number): Pace {
    this.time += seconds;
    const running = this.running();
    this.threads.step(seconds);
    this.arrange(true);
    const motion = this.threads.motion();
    const fade = this.roomy() ? 1 : 0;
    this.agentsFade += Math.sign(fade - this.agentsFade) * Math.min(Math.abs(fade - this.agentsFade), seconds * 4);
    if (running || motion !== 'still' || this.agentsFade !== fade) this.stopAt = now + SETTLE_MS;

    this.trail.push(running || motion === 'living' ? this.level()() : 0, seconds);
    const target = this.speaker()() === 'you' ? 1 : 0;
    this.tint += (target - this.tint) * (1 - Math.exp(-seconds * 5));
    if (now >= this.stopAt) return 'rest';
    return running || motion === 'acting' || this.agentsFade !== fade ? 'full' : 'quiet';
  }

  settle(): void {
    this.trail.settle(this.running() ? 0.45 : 0);
    this.tint = this.speaker()() === 'you' ? 1 : 0;
    this.time = 1.2;
    this.threads.settle();
    this.agentsFade = this.roomy() ? 1 : 0;
    this.arrange(false);
  }

  paint(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    // The width glides when the component changes size, and the points go along with it.
    this.arrange(false);
    const field = { width, height: Math.min(height, WAVE_HEIGHT), time: this.time, loudness: this.trail.value() };
    const colors = { ...this.colors.gold, ...mixColors(this.colors.gold, this.colors.ivory, this.tint) };
    const picture = this.agentsFade > 0 ? hangFromWave(this.threads, field, this.colors.gold) : null;
    drawStrands(ctx, width, field.height, field.time, field.loudness, colors, picture?.parted);
    if (!picture) return;
    ctx.globalAlpha = this.agentsFade;
    drawThreads(ctx, this.threads, picture, this.colors.gold);
    ctx.globalAlpha = 1;
    this.moveButtons(width);
  }

  /** The buttons go with their points, frame by frame. */
  private moveButtons(width: number): void {
    for (const button of this.host.querySelectorAll<HTMLElement>('[data-agent]')) {
      const node = this.threads.nodes.get(button.dataset['agent'] ?? '');
      if (!node || Number.isNaN(node.x)) continue;
      button.style.transform = `translate(${node.x.toFixed(1)}px, ${node.y.toFixed(1)}px)`;
      button.style.opacity = `${Math.max(0, node.out * 2 - 1)}`;
      button.style.setProperty('--free', `${Math.max(node.x, width - node.x).toFixed(0)}px`);
      button.dataset['side'] = node.x < 150 ? 'start' : node.x > width - 150 ? 'end' : 'middle';
    }
  }
}
