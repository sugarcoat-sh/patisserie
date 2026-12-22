import { BaseStorage } from "@/utils/base-storage";
import { reactive } from "vue";
import type { HarnessId, HarnessInfo, TurnModel } from "@patisserie/core";
import { videoType } from "@/lib/file-links";
import { keepSaved } from "@/lib/keep-saved";

import type { Servers } from "./servers";
import type { Threads } from "./threads";

/** A reasoning effort level a model offers */
export type ReasoningLevel = {
  id: string;
  label: string;
  description: string;
}

export type Model = {
  id: string;
  label: string;
  /** The agent that runs it */
  harness: HarnessId;
  /** Reasoning levels this model supports, least to most. Any number */
  reasoning: ReasoningLevel[];
  /** Level a thread starts on with this model */
  defaultReasoning: string;
}

const level = (id: string, label: string, description: string): ReasoningLevel => ({ id, label, description });
const OFF = level('off', 'Off', 'Answers straight away without thinking first. Fastest.');
const LOW = level('low', 'Low', 'Quick answers with a little thinking. Best for simple edits and questions.');
const MEDIUM = level('medium', 'Medium', 'Balanced thinking for most tasks.');
const HIGH = level('high', 'High', 'Thinks longer before acting. Best for tricky bugs and bigger changes.');
const MAX = level('max', 'Max', 'Thinks as long as it needs. Slowest; for the hardest problems.');

/** Until a server says what it offers (or with none connected yet), offer Claude's models */
const FALLBACK_MODELS: Model[] = [
  { id: 'claude-opus-5-6', label: 'Opus 5.6', harness: 'claude', reasoning: [LOW, MEDIUM, HIGH, MAX], defaultReasoning: 'high' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', harness: 'claude', reasoning: [LOW, MEDIUM, HIGH, MAX], defaultReasoning: 'high' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', harness: 'claude', reasoning: [OFF, LOW, MEDIUM, HIGH], defaultReasoning: 'medium' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', harness: 'claude', reasoning: [OFF, LOW, MEDIUM], defaultReasoning: 'off' },
];

export const HARNESS_NAMES: Record<HarnessId, string> = { claude: 'Claude Code', codex: 'Codex', pi: 'pi', antigravity: 'Antigravity' };

/** Models a server's harnesses offer, counting only harnesses that are installed and signed in */
const modelsOf = (harnesses: HarnessInfo[]): Model[] => harnesses
  .filter((harness) => harness.installed && harness.authed)
  .flatMap((harness) => harness.models.map((model) => ({
    id: model.id, label: model.label, harness: harness.id, reasoning: model.efforts, defaultReasoning: model.defaultEffort,
  })));

/** A level id, as offered by the selected model */
export type ReasoningEffort = string;

/** How much the agent may do without asking */
export type ApprovalMode = 'ask' | 'risky' | 'auto';

export type ComposerOptions = {
  model: string;
  harness: HarnessId;
  effort: ReasoningEffort;
  approval: ApprovalMode;
  /** An explicit choice on a thread that already exists */
  selection?: TurnModel;
  /** False: the agent doesn't compact the conversation by itself during the turn this message starts */
  autoCompact?: boolean;
}

export type Attachment = {
  id: string;
  file: File;
  /** Object URL for previews (images and videos); revoked when removed */
  previewUrl: string | null;
}

/** Everything typed into a thread's composer but not sent yet */
export type ComposerState = ComposerOptions & {
  /** The revision this choice replaces, so a later switch from any device takes precedence */
  selectionBase?: number;
  /** The user said not to compact during the next message's turn: until it's sent */
  noCompact?: boolean;
  draft: string;
  attachments: Attachment[];
}

export type ComposerDeps = {
  storage: BaseStorage;
  servers: Servers;
  threads: Threads;
}

const DEFAULT_OPTIONS: ComposerOptions = { model: FALLBACK_MODELS[0]!.id, harness: 'claude', effort: FALLBACK_MODELS[0]!.defaultReasoning, approval: 'risky' };

const findModel = (models: Model[], modelId: string, harness: HarnessId): Model =>
  models.find((model) => model.id === modelId && model.harness === harness)
  ?? models.find((model) => model.id === modelId)
  ?? models[0]!;

/** Keep the model to one the server offers, and the effort to one the model offers, falling back to defaults */
const withValidChoice = <T extends ComposerOptions>(options: T, models: Model[]): T => {
  const model = findModel(models, options.model, options.harness);
  options.model = model.id;
  options.harness = model.harness;
  if (!model.reasoning.some((level) => level.id === options.effort)) options.effort = model.defaultReasoning;
  return options;
};

/**
 * Per-thread composer state, so switching threads keeps each draft and its options.
 * Drafts and the last-used options are persisted; attachments live in memory only.
 */
export class Composer {
  public readonly storage: BaseStorage;
  public readonly servers: Servers;
  public readonly threads: Threads;

  private states: Record<string, ComposerState> = reactive({});
  /** Options a thread starts with: whatever was used last */
  private defaults: ComposerOptions = { ...DEFAULT_OPTIONS };

  public constructor(deps: ComposerDeps) {
    this.storage = deps.storage;
    this.servers = deps.servers;
    this.threads = deps.threads;
  }

  static async from(deps: ComposerDeps): Promise<Composer> {
    const composer = new Composer(deps);
    await composer.start();

    return composer;
  }

  public async start(): Promise<void> {
    const defaults = await this.storage.get('defaults');
    const saved = await this.storage.get('threads');

    this.defaults = { ...DEFAULT_OPTIONS, ...(defaults ?? {}) };
    for (const [threadId, state] of Object.entries<Partial<ComposerState>>(saved ?? {})) {
      this.states[threadId] = { ...this.defaults, ...state, draft: state.draft ?? '', attachments: [] };
    }

    // Persist drafts and options (not attachments: files can't be stored this way)
    keepSaved(() => {
      const serialisable = Object.fromEntries(
        Object.entries(this.states).map(([threadId, { attachments: _attachments, ...rest }]) => [threadId, rest]),
      );
      void this.storage.set('threads', serialisable);
    });
  }

  /** The composer state for a thread, created on first use */
  public for(threadId: string): ComposerState {
    if (!this.states[threadId]) {
      this.states[threadId] = { ...this.defaults, draft: '', attachments: [] };
    }
    return this.states[threadId];
  }

  /** What the thread's server can run, grouped by harness in the order it reports them */
  public models(threadId: string): Model[] {
    const thread = this.threads.get(threadId);
    const info = thread && this.servers.get(thread.serverId)?.info;
    const offered = info ? modelsOf(info.harnesses) : [];
    const meta = thread?.meta;
    if (!meta) return offered.length > 0 ? offered : FALLBACK_MODELS;
    const models = offered.filter((model) => model.harness === meta.harness || meta.switchableHarnesses?.includes(model.harness));
    if (!models.some((model) => model.harness === meta.harness && model.id === (meta.model ?? ''))) {
      models.unshift({ id: meta.model ?? '', label: meta.model ?? 'Harness default', harness: meta.harness, reasoning: [], defaultReasoning: meta.effort ?? '' });
    }
    return models;
  }

  /** The model the next message goes to: the chosen one, if the server still offers it */
  public model(threadId: string): Model {
    const models = this.models(threadId);
    const options = this.options(threadId);
    return models.find((model) => model.id === options.model && model.harness === options.harness) ?? {
      id: options.model, label: options.model, harness: options.harness, reasoning: [], defaultReasoning: options.effort,
    };
  }

  /** The options to send with, checked against what the server offers right now */
  public options(threadId: string): ComposerOptions {
    const state = this.for(threadId);
    const { model, harness, effort, approval } = state;
    const meta = this.threads.get(threadId)?.meta;
    if (meta) {
      const compact = state.noCompact && meta.compaction?.skip ? { autoCompact: false } : {};
      if (meta.modelRevision && state.selection && state.selectionBase === meta.modelRevision) {
        return { ...state.selection, harness: state.selection.harness ?? meta.harness, approval, selection: { ...state.selection }, ...compact };
      }
      return { model: meta.model ?? '', effort: meta.effort ?? '', harness: meta.harness, approval, ...compact };
    }
    return withValidChoice({ model, harness, effort, approval }, this.models(threadId));
  }

  public setOption<K extends keyof ComposerOptions>(threadId: string, key: K, value: ComposerOptions[K], harness?: HarnessId): void {
    const state = this.for(threadId);
    const meta = this.threads.get(threadId)?.meta;
    if (meta && (key === 'model' || key === 'effort')) {
      if (!meta.modelRevision) return;
      const options = this.options(threadId);
      options[key] = value;
      const model = this.models(threadId).find((model) => model.id === options.model && model.harness === (harness ?? options.harness));
      if (!model?.id) return;
      if (!model.reasoning.some((level) => level.id === options.effort)) options.effort = model.defaultReasoning;
      state.selection = { harness: model.harness, model: model.id, effort: options.effort };
      state.selectionBase = meta.modelRevision;
      this.defaults = { ...this.defaults, ...state.selection, harness: model.harness };
      void this.storage.set('defaults', this.defaults);
      return;
    }
    const options: ComposerOptions = state;
    options[key] = value;
    // Switching model picks its harness, and may drop the current effort level
    if (key === 'model' && harness) state.harness = harness;
    if (key === 'model') withValidChoice(state, this.models(threadId));
    this.defaults = { ...this.defaults, [key]: value, ...(key === 'model' ? { harness: state.harness, effort: state.effort } : {}) };
    void this.storage.set('defaults', this.defaults);
  }

  public addFiles(threadId: string, files: Iterable<File>): void {
    const state = this.for(threadId);
    for (const file of files) {
      state.attachments.push({
        id: crypto.randomUUID(),
        file,
        previewUrl: file.type.startsWith('image/') || file.type.startsWith('video/') || videoType(file.name) ? URL.createObjectURL(file) : null,
      });
    }
  }

  public removeAttachment(threadId: string, attachmentId: string): void {
    const state = this.for(threadId);
    const attachment = state.attachments.find((a) => a.id === attachmentId);
    if (attachment?.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    state.attachments = state.attachments.filter((a) => a.id !== attachmentId);
  }

  /** Empty the composer after sending. Attachment URLs stay valid: the sent message uses them */
  public clear(threadId: string): void {
    const state = this.for(threadId);
    state.draft = '';
    state.attachments = [];
    // Said for the message just sent
    state.noCompact = false;
  }
}
