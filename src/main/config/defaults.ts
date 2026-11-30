import { defaultLspServersSettings } from '../../shared/lsp-settings';
import { defaultSubagentsConfig } from '../../shared/subagents-config';
import { randomUUID } from 'crypto';
import { DEFAULT_SCREENSHOT_RETENTION } from '../../shared/screenshot-retention';
import { normalizeBrowserSettings } from '../../shared/browser/browser-settings';
import { existsSync } from 'fs';
import { homedir } from 'os';
import path = require('path');
import type {
  AppConfig,
  AudioTranscriptionConfig,
  HealthMonitorConfig,
  LlmModelProfile,
  LlmProviderConfig,
  ModelManagerConfig,
  Workspace,
  WorkspaceToolsConfig,
} from '../../shared';
import {
  DEFAULT_CHAT_CONTAINER_SIZE,
  DEFAULT_CHAT_THINKING_DISPLAY,
  DEFAULT_MANAGED_LLAMA_CHAT_RUN_COMMAND,
  DEFAULT_MANAGED_LLAMA_SOURCE_NAME,
  DEFAULT_URL_SOURCE_NAME,
  DEFAULT_KOKORO_TTS_VOICE,
  DEFAULT_OPENAI_TTS_BASE_URL,
  DEFAULT_TTS_PROVIDER,
  DEFAULT_WHISPER_MODEL,
  defaultLlamaCppManaged,
  defaultMonacoWorkspaceEditorSettings,
  getDefaultContextCompression,
  inferContextWindowTokens,
  DEFAULT_CLAUDE_CLI_MODEL_ID,
  DEFAULT_CLAUDE_CLI_SETTINGS,
  PINNED_LM_STUDIO_PROVIDER_ID,
  PINNED_LLAMA_SERVER_URL_PROVIDER_ID,
  PINNED_OPENROUTER_PROVIDER_ID,
  PINNED_ANTHROPIC_PROVIDER_ID,
  PINNED_CLAUDE_CLI_PROVIDER_ID,
  OPENROUTER_DEFAULT_BASE_URL,
  TTS_SPEECH_SPEED_DEFAULT,
} from '../../shared';
import { SecretValue } from '../../shared/types/app-config';
import { createDefaultTutorialProgress } from '../../shared/types/tutorial';
import { FIRST_THEME_ID } from '../constants';

/** Bump when persisted `config.json` needs a one-time migration step (see `migrateConfig`). */
export const APP_CONFIG_SCHEMA_VERSION = 10;

function defaultLmStudioModelProfile(): LlmModelProfile {
  const defaultLmStudioModel = process.env.LM_STUDIO_MODEL || 'local-model';
  return {
    id: 'default-lmstudio',
    name: 'LM Studio Local',
    model: defaultLmStudioModel,
    contextWindowTokens: inferContextWindowTokens(defaultLmStudioModel, 'lmstudio'),
    reasoningEffort: '',
    thinkingMode: 'default',
    samplingPreset: 'provider-default',
    architectureHint: 'auto',
    temperature: 0,
    parallelToolCalls: true,
    optimizationPreset: 'generic',
    maxOutputTokens: 0,
  };
}

/** Pinned LM Studio row for Settings (stable id; never deleted in UI). */
export function createPinnedLmStudioProvider(): LlmProviderConfig {
  return {
    id: PINNED_LM_STUDIO_PROVIDER_ID,
    name: 'LM Studio',
    provider: 'lmstudio',
    baseUrl: process.env.LM_STUDIO_BASE_URL || 'http://127.0.0.1:1234/v1',
    apiKey: SecretValue.of(process.env.LM_STUDIO_API_KEY || 'lm-studio'),
    models: [defaultLmStudioModelProfile()],
  };
}

/** The managed llama-server source a new config starts with; an ordinary source the user can remove. */
function createLocalManagedLlamaProvider(): LlmProviderConfig {
  const defaultLlamacppModel = process.env.LLAMACPP_MODEL || 'local-model';
  const chatRunCommand =
    process.env.LLAMACPP_CHAT_RUN_COMMAND ||
    DEFAULT_MANAGED_LLAMA_CHAT_RUN_COMMAND;
  const embeddingRunCommand = process.env.LLAMACPP_EMBEDDING_RUN_COMMAND || '';
  return {
    id: randomUUID(),
    name: DEFAULT_MANAGED_LLAMA_SOURCE_NAME,
    provider: 'llamacpp',
    baseUrl: process.env.LLAMACPP_BASE_URL || 'http://127.0.0.1:8080/v1',
    apiKey: SecretValue.of(process.env.LLAMACPP_API_KEY || ''),
    models: [
      {
        id: randomUUID(),
        name: 'Model 1',
        model: defaultLlamacppModel,
        contextWindowTokens: inferContextWindowTokens(defaultLlamacppModel, 'llamacpp'),
        reasoningEffort: '',
        thinkingMode: 'default',
        samplingPreset: 'provider-default',
        architectureHint: 'auto',
        temperature: 0,
        parallelToolCalls: true,
        optimizationPreset: 'generic',
        maxOutputTokens: 0,
        llamaCppManaged: {
          ...defaultLlamaCppManaged(),
          chatRunCommand,
          embeddingRunCommand,
        },
      },
    ],
  };
}
function defaultLlamacppUrlModelProfile(): LlmModelProfile {
  const defaultM = process.env.LLAMA_SERVER_DEFAULT_MODEL || '';
  return {
    id: 'default-llama-server-url',
    name: 'Llama server (URL)',
    model: defaultM,
    contextWindowTokens: inferContextWindowTokens(defaultM, 'openai-compatible'),
    reasoningEffort: '',
    thinkingMode: 'default',
    samplingPreset: 'provider-default',
    architectureHint: 'auto',
    temperature: 0,
    parallelToolCalls: true,
    optimizationPreset: 'generic',
    maxOutputTokens: 0,
  };
}

/** Pinned row for any server with an OpenAI-compatible API (no managed Start). */
export function createPinnedLlamaServerUrlProvider(): LlmProviderConfig {
  const chatBase = process.env.LLAMA_SERVER_BASE_URL || 'http://127.0.0.1:8080/v1';
  return {
    id: PINNED_LLAMA_SERVER_URL_PROVIDER_ID,
    name: DEFAULT_URL_SOURCE_NAME,
    provider: 'openai-compatible',
    baseUrl: chatBase,
    apiKey: SecretValue.of(process.env.LLAMA_SERVER_API_KEY || ''),
    models: [defaultLlamacppUrlModelProfile()],
  };
}

function defaultOpenRouterModelProfile(): LlmModelProfile {
  return {
    id: 'default-openrouter',
    name: 'OpenRouter',
    model: '',
    contextWindowTokens: inferContextWindowTokens('', 'openrouter'),
    reasoningEffort: '',
    thinkingMode: 'default',
    samplingPreset: 'provider-default',
    architectureHint: 'auto',
    temperature: 0,
    parallelToolCalls: true,
    optimizationPreset: 'generic',
    maxOutputTokens: 0,
  };
}

/** Pinned OpenRouter row (stable id; never deleted in UI). */
export function createPinnedOpenRouterProvider(): LlmProviderConfig {
  return {
    id: PINNED_OPENROUTER_PROVIDER_ID,
    name: 'OpenRouter',
    provider: 'openrouter',
    baseUrl: process.env.OPENROUTER_BASE_URL || OPENROUTER_DEFAULT_BASE_URL,
    apiKey: SecretValue.of(process.env.OPENROUTER_API_KEY || ''),
    models: [defaultOpenRouterModelProfile()],
  };
}

function defaultAnthropicModelProfile(): LlmModelProfile {
  return {
    id: 'default-anthropic',
    name: 'Claude',
    model: '',
    contextWindowTokens: inferContextWindowTokens('', 'anthropic'),
    reasoningEffort: '',
    thinkingMode: 'default',
    samplingPreset: 'provider-default',
    architectureHint: 'auto',
    temperature: 0,
    parallelToolCalls: true,
    optimizationPreset: 'generic',
    maxOutputTokens: 0,
  };
}

/**
 * Pinned Claude row (stable id; never deleted in UI). ``apiKey`` stays empty: the key lives in
 * main's keychain store (``anthropic-key-store``) and is never part of the config.
 */
export function createPinnedAnthropicProvider(): LlmProviderConfig {
  return {
    id: PINNED_ANTHROPIC_PROVIDER_ID,
    name: 'Claude',
    provider: 'anthropic',
    baseUrl: '',
    apiKey: SecretValue.of(''),
    models: [defaultAnthropicModelProfile()],
  };
}

function defaultClaudeCliModelProfile(): LlmModelProfile {
  return {
    id: 'default-claude-cli',
    name: 'Opus 5.5',
    model: DEFAULT_CLAUDE_CLI_MODEL_ID,
    contextWindowTokens: 1_000_000,
    reasoningEffort: 'high',
    thinkingMode: 'default',
    samplingPreset: 'provider-default',
    architectureHint: 'auto',
    temperature: 0,
    parallelToolCalls: true,
    optimizationPreset: 'generic',
    maxOutputTokens: 0,
  };
}

/**
 * Pinned Claude Code (Subscription) row (stable id; never deleted in UI). Uses the locally
 * installed `claude` CLI authenticated via `claude auth login` — never carries an API key.
 */
export function createPinnedClaudeCliProvider(): LlmProviderConfig {
  return {
    id: PINNED_CLAUDE_CLI_PROVIDER_ID,
    name: 'Claude Code',
    provider: 'claude-cli',
    baseUrl: '',
    apiKey: SecretValue.of(''),
    claudeCli: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
    models: [defaultClaudeCliModelProfile()],
  };
}

export function getDefaultLlmProviders(): LlmProviderConfig[] {
  return [
    createPinnedLmStudioProvider(),
    createPinnedLlamaServerUrlProvider(),
    createPinnedOpenRouterProvider(),
    createPinnedAnthropicProvider(),
    createPinnedClaudeCliProvider(),
    createLocalManagedLlamaProvider(),
  ];
}

export function getDefaultAudioTranscription(): AudioTranscriptionConfig {
  return {
    provider: 'whisper',
    baseUrl: process.env.OPENAI_BASE_URL || '',
    model: DEFAULT_WHISPER_MODEL,
    apiKey: SecretValue.of(''),
    talkInputDeviceId: 'default',
    talkSilenceThresholdSeconds: 2,
    ttsVoice: DEFAULT_KOKORO_TTS_VOICE,
    ttsSpeechSpeed: TTS_SPEECH_SPEED_DEFAULT,
    ttsProvider: DEFAULT_TTS_PROVIDER,
    ttsBaseUrl: DEFAULT_OPENAI_TTS_BASE_URL,
    ttsApiKey: SecretValue.of(''),
    ttsDefaultInstructions: '',
  };
}

export function getDefaultWorkspaceTools(): WorkspaceToolsConfig {
  return {
    editToolsMode: 'standard',
    maxFileReadLines: 400,
    maxSearchResults: 40,
    enforceToolLimits: false,
    defaultWorkspaceEncoding: 'utf-8',
    defaultWorkspaceNewline: 'lf',
    allowStagingOverlayCommands: false,
    commandLineExplainStep: false,
    exposeAllWorkspaceFiles: false,
    allowWebAccess: false,
    allowBrowserControl: false,
    searxngBaseUrl: '',
    webSearchProvider: 'auto',
    webSearchEngines: [],
    webSearchUserAgent: '',
    webSearchCooldownSeconds: 300,
    screenshotRetention: { ...DEFAULT_SCREENSHOT_RETENTION },
    extraUserPath: '',
    enableAgentFormatters: false,
    verifyAfterEdits: false,
    verifyMaxFixRounds: 2,
  };
}

export function getDefaultHealthMonitor(): HealthMonitorConfig {
  return {
    logLevel: 'info',
    metricsEnabled: false,
  };
}

/** Library root earlier releases created by default. */
export const LEGACY_DEFAULT_CUSTOM_MODELS_DIR_NAME = 'ClaraCoder';

/**
 * Default on-disk library for downloaded / local GGUF models.
 * Lives under the user home (not app install or ``userData``) so large
 * weights do not bloat the ValkAde app directory.
 * Linux: ``~/ValkAde/models`` · Windows: ``%USERPROFILE%\ValkAde\models``.
 * An existing ``~/ClaraCoder/models`` keeps being used, so weights downloaded by
 * Clara Coder are never moved or orphaned; only new installs get the new folder.
 */
export function getDefaultCustomModelsDir(home: string = homedir()): string {
  const legacy = path.join(home, LEGACY_DEFAULT_CUSTOM_MODELS_DIR_NAME, 'models');
  if (existsSync(legacy)) {
    return legacy;
  }
  return path.join(home, 'ValkAde', 'models');
}

export function getDefaultModelManagerConfig(): ModelManagerConfig {
  return {
    customModelsDir: getDefaultCustomModelsDir(),
    huggingFaceToken: SecretValue.of(''),
  };
}

/** Fresh config file shape before first save. */
export function createDefaultConfig(): AppConfig {
  const llmProviders = getDefaultLlmProviders();
  return {
    configSchemaVersion: APP_CONFIG_SCHEMA_VERSION,
    tutorial: createDefaultTutorialProgress(),
    currentWorkspaceId: null,
    defaultHomePageOnStart: false,
    lastActiveConversationByWorkspaceId: {},
    workspaceMonacoScrollByWorkspaceId: {},
    workspaceOpenTabsByWorkspaceId: {},
    workspaces: [],
    themeId: FIRST_THEME_ID,
    activeLlmModelId: llmProviders[0]?.models[0]?.id ?? 'default-lmstudio',
    llmProviders,
    audioTranscription: getDefaultAudioTranscription(),
    workspaceTools: getDefaultWorkspaceTools(),
    browser: normalizeBrowserSettings(undefined),
    mcpServers: [],
    contextCompression: getDefaultContextCompression(),
    healthMonitor: getDefaultHealthMonitor(),
    modelManager: getDefaultModelManagerConfig(),
    chatFontSizeRem: 0.9,
    uiFontSizeRem: 1.1,
    chatSidebarWidthPercent: 1 / 3,
    chatSidebarCollapsed: false,
    chatExpandedToMainPanel: false,
    chatContainerSize: DEFAULT_CHAT_CONTAINER_SIZE,
    chatThinkingDisplay: DEFAULT_CHAT_THINKING_DISPLAY,
    confirmMove: true,
    uiFontFamily: '',
    codeFontFamily: '',
    monacoWorkspaceEditor: defaultMonacoWorkspaceEditorSettings(),
    lspServers: defaultLspServersSettings(),
    subagents: defaultSubagentsConfig(),
  };
}

/** Build a workspace row when migrating legacy `currentWorkspace` string paths. */
export function workspaceFromLegacyPath(oldPath: string): Workspace {
  return {
    id: randomUUID(),
    name: path.basename(oldPath) || 'Default Workspace',
    path: oldPath,
    createdAt: new Date().toISOString(),
    lastOpenedAt: new Date().toISOString(),
  };
}
