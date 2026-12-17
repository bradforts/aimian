import { decryptSecret } from '../security/crypto.js';
import type { ProviderDoc, ProviderOptions } from '../storage/types.js';
import { createAnthropicProvider } from './chat/anthropic.js';
import { createGeminiChatProvider } from './chat/gemini.js';
import { createOpenAiCompatProvider } from './chat/openaiCompat.js';
import { createGeminiDecision2Provider } from './decision/geminiDecision2.js';
import { createLlmDecisionFallbackProvider } from './decision/llmFallback.js';
import type {
  ChatAdapterConfig,
  ChatProvider,
  DecisionProvider,
} from './types.js';

export type ChatAdapterFactory = (cfg: ChatAdapterConfig) => ChatProvider;

export interface DecisionAdapterConfig {
  id: string;
  label: string;
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  options: ProviderOptions;
  fallbackChat?: ChatProvider;
  fetchFn?: typeof fetch;
}

export interface ProviderRegistryOptions {
  fetchFn?: typeof fetch;
}

export type DecisionAdapterFactory = (cfg: DecisionAdapterConfig) => DecisionProvider;

interface CachedChatEntry {
  updatedAtMs: number;
  adapter: string;
  provider: ChatProvider;
}

interface CachedDecisionEntry {
  updatedAtMs: number;
  adapter: string;
  fallbackChat?: ChatProvider;
  provider: DecisionProvider;
}

/**
 * Resolves `ProviderDoc` records into ChatProvider and DecisionProvider instances
 * while caching instances by `(doc.id, doc.updatedAt)` to preserve circuit-breaker state.
 */
export class ProviderRegistry {
  private readonly chatAdapters = new Map<string, ChatAdapterFactory>();
  private readonly decisionAdapters = new Map<string, DecisionAdapterFactory>();
  private readonly chatCache = new Map<string, CachedChatEntry>();
  private readonly decisionCache = new Map<string, CachedDecisionEntry>();

  private readonly fetchFn?: typeof fetch;

  constructor(
    private readonly encryptionKey: string,
    opts: ProviderRegistryOptions = {},
  ) {
    this.fetchFn = opts.fetchFn;
    this.registerChatAdapter('openai-compat', createOpenAiCompatProvider);
    this.registerChatAdapter('anthropic', createAnthropicProvider);
    this.registerChatAdapter('gemini', createGeminiChatProvider);

    this.registerDecisionAdapter('gemini-decision-2', (cfg) =>
      createGeminiDecision2Provider({
        id: cfg.id,
        label: cfg.label,
        apiKey: cfg.apiKey,
        baseUrl: cfg.baseUrl || undefined,
        model: cfg.defaultModel || undefined,
        ...(cfg.fetchFn ? { fetchFn: cfg.fetchFn } : {}),
        ...(typeof cfg.options?.timeoutMs === 'number' ? { timeoutMs: cfg.options.timeoutMs } : {}),
        ...(typeof cfg.options?.cooldownMs === 'number' ? { cooldownMs: cfg.options.cooldownMs } : {}),
      }),
    );

    this.registerDecisionAdapter('llm-decision-fallback', (cfg) => {
      if (!cfg.fallbackChat) {
        throw new Error(
          `Decision adapter "llm-decision-fallback" requires a fallback ChatProvider`,
        );
      }
      return createLlmDecisionFallbackProvider(cfg.fallbackChat, cfg.defaultModel || undefined);
    });
  }

  registerChatAdapter(name: string, factory: ChatAdapterFactory): void {
    this.chatAdapters.set(name, factory);
    for (const [docId, entry] of this.chatCache.entries()) {
      if (entry.adapter === name) {
        this.chatCache.delete(docId);
      }
    }
    for (const [docId, entry] of this.decisionCache.entries()) {
      if (entry.adapter === 'llm-decision-fallback') {
        this.decisionCache.delete(docId);
      }
    }
  }

  registerDecisionAdapter(name: string, factory: DecisionAdapterFactory): void {
    this.decisionAdapters.set(name, factory);
    for (const [docId, entry] of this.decisionCache.entries()) {
      if (entry.adapter === name) {
        this.decisionCache.delete(docId);
      }
    }
  }

  getChatProvider(doc: ProviderDoc): ChatProvider {
    const updatedAtMs = doc.updatedAt.getTime();
    const cached = this.chatCache.get(doc.id);
    if (cached && cached.updatedAtMs === updatedAtMs && cached.adapter === doc.adapter) {
      return cached.provider;
    }

    const factory = this.chatAdapters.get(doc.adapter);
    if (!factory) {
      throw new Error(`Unknown chat adapter: ${doc.adapter}`);
    }
    const apiKey = this.decryptProviderKey(doc.encryptedApiKey);
    const provider = factory({
      id: doc.id,
      label: doc.name,
      baseUrl: doc.baseUrl,
      defaultModel: doc.defaultModel,
      apiKey,
      options: doc.options,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });

    this.chatCache.set(doc.id, {
      updatedAtMs,
      adapter: doc.adapter,
      provider,
    });

    return provider;
  }

  getDecisionProvider(doc: ProviderDoc, fallbackChat?: ChatProvider): DecisionProvider {
    const updatedAtMs = doc.updatedAt.getTime();
    const usesFallbackChat = doc.adapter !== 'gemini-decision-2';
    const cacheFallbackChat = usesFallbackChat ? fallbackChat : undefined;
    const cached = this.decisionCache.get(doc.id);
    if (
      cached &&
      cached.updatedAtMs === updatedAtMs &&
      cached.adapter === doc.adapter &&
      (!usesFallbackChat || cached.fallbackChat === cacheFallbackChat)
    ) {
      return cached.provider;
    }

    const factory = this.decisionAdapters.get(doc.adapter);
    if (!factory) {
      throw new Error(`Unknown decision adapter: ${doc.adapter}`);
    }

    const apiKey = this.decryptProviderKey(doc.encryptedApiKey);
    const provider = factory({
      id: doc.id,
      label: doc.name,
      apiKey,
      baseUrl: doc.baseUrl,
      defaultModel: doc.defaultModel,
      options: doc.options,
      fallbackChat,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });

    this.decisionCache.set(doc.id, {
      updatedAtMs,
      adapter: doc.adapter,
      fallbackChat: cacheFallbackChat,
      provider,
    });

    return provider;
  }

  private decryptProviderKey(encryptedApiKey: string): string {
    if (!encryptedApiKey) {
      return '';
    }
    return decryptSecret(encryptedApiKey, this.encryptionKey);
  }
}
