import { Injectable, computed, inject, signal } from '@angular/core';
import {
  CLAUDE_CLI_MODELS,
  type ClaudeCliModelOption,
  type ClaudeCliSettings,
  type ClaudeCliStatus,
  type ClaudeCliUpdateState,
} from '@shared/index';
import { ElectronService } from './electron.service';

/**
 * Claude Code (Subscription) source state for this window: CLI binary detection,
 * `claude auth status`, live CLI model catalog, real rate-limit events, and local transcript usage.
 */
@Injectable({ providedIn: 'root' })
export class ClaudeCliService {
  private readonly electron = inject(ElectronService);

  readonly status = signal<ClaudeCliStatus | null>(null);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly error = signal('');

  readonly models = computed<readonly ClaudeCliModelOption[]>(() => {
    const live = this.status()?.models;
    return live && live.length > 0 ? live : CLAUDE_CLI_MODELS;
  });
  readonly installed = computed(() => this.status()?.installed === true);
  readonly loggedIn = computed(() => this.status()?.loggedIn === true);
  readonly ready = computed(() => this.installed() && this.loggedIn());
  readonly rateLimited = computed(() => {
    const st = this.status();
    const now = Date.now();
    const until = st?.rateLimitedUntil;
    if (typeof until === 'number' && until > now) {
      return true;
    }
    const fiveHour = st?.usage?.fiveHour;
    if (fiveHour?.status === 'rejected' && (!fiveHour.resetsAt || fiveHour.resetsAt > now)) {
      return true;
    }
    const sevenDay = st?.usage?.sevenDay;
    if (sevenDay?.status === 'rejected' && (!sevenDay.resetsAt || sevenDay.resetsAt > now)) {
      return true;
    }
    return false;
  });

  readonly update = signal<ClaudeCliUpdateState | null>(null);
  readonly updateAvailable = computed(() => this.update()?.updateAvailable === true);
  readonly updating = computed(() => this.update()?.phase === 'updating');

  private loadGen = 0;

  constructor() {
    this.electron.onClaudeCliUpdateState?.((next) => this.applyUpdateState(next));
  }

  async ensureLoaded(): Promise<void> {
    if (!this.status() && !this.loading()) {
      await this.refresh(false);
    }
  }

  async refresh(refresh = true): Promise<void> {
    const gen = ++this.loadGen;
    this.loading.set(true);
    void this.checkForUpdate(refresh);
    try {
      const res = await this.electron.claudeCliStatus({ refresh });
      if (gen !== this.loadGen) {
        return;
      }
      this.status.set(res.status);
      this.error.set(res.ok ? '' : res.error);
    } catch (err) {
      if (gen === this.loadGen) {
        this.error.set(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (gen === this.loadGen) {
        this.loading.set(false);
      }
    }
  }

  async setModel(modelId: string): Promise<boolean> {
    const res = await this.electron.claudeCliSetModel({ modelId });
    this.error.set(res.ok ? '' : res.error);
    return res.ok;
  }

  async setEffort(effort: string): Promise<boolean> {
    const res = await this.electron.claudeCliSetEffort({ effort });
    this.error.set(res.ok ? '' : res.error);
    return res.ok;
  }

  async updateSettings(settings: Partial<ClaudeCliSettings>): Promise<boolean> {
    this.saving.set(true);
    const gen = ++this.loadGen;
    this.loading.set(false);
    try {
      const res = await this.electron.claudeCliUpdateSettings({ settings });
      if (gen === this.loadGen && res.ok && res.status) {
        this.status.set(res.status);
      }
      if (gen === this.loadGen) {
        this.error.set(res.ok ? '' : res.error);
      }
      return res.ok;
    } finally {
      this.saving.set(false);
    }
  }

  /** Downloads and installs the newest Claude Code. Progress and the result arrive in {@link update}. */
  async runUpdate(): Promise<void> {
    if (this.updating()) {
      return;
    }
    try {
      await this.electron.claudeCliRunUpdate();
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  private async checkForUpdate(refresh: boolean): Promise<void> {
    try {
      const next = await this.electron.claudeCliCheckUpdate({ refresh });
      if (next) {
        this.applyUpdateState(next);
      }
    } catch {
      /* keep the last known state */
    }
  }

  private applyUpdateState(next: ClaudeCliUpdateState): void {
    const finished = this.updating() && next.phase === 'idle' && !next.error;
    this.update.set(next);
    // A new CLI can bring a new version, path and model list.
    if (finished && this.status()) {
      void this.refresh(true);
    }
  }

  async launchLogin(): Promise<boolean> {
    const res = await this.electron.claudeCliLogin();
    this.error.set(res.ok ? '' : res.error);
    return res.ok;
  }
}
