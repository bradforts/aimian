import type { DecisionProvider, DecisionRequest, DecisionResult } from '../types.js';
import {
  fetchWithTimeout,
  redactErrorMessage,
  stripTrailingSlash,
  throwOnHttpError,
} from '../chat/utils.js';
import { validateDecisionAnswers } from './validate.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-decision-2';
const DEFAULT_TIMEOUT_MS = 4_500;
const DEFAULT_COOLDOWN_MS = 60_000;

export interface GeminiDecision2Config {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  id?: string;
  label?: string;
  timeoutMs?: number;
  cooldownMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

/**
 * Creates a DecisionProvider for Gemini Decision 2 (`/v1beta/decisions`)
 * with a 4.5s default timeout and a 60s failure circuit breaker.
 */
export function createGeminiDecision2Provider(cfg: GeminiDecision2Config): DecisionProvider {
  const id = cfg.id ?? 'gemini-decision-2';
  const model = cfg.model?.trim() || DEFAULT_MODEL;
  const label = cfg.label ?? 'Gemini Decision 2';
  const baseUrl = stripTrailingSlash(cfg.baseUrl?.trim() || DEFAULT_BASE_URL);
  const endpoint = `${baseUrl}/decisions`;
  const defaultTimeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cooldownMs = cfg.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const fetchFn = cfg.fetchFn ?? fetch;
  const now = cfg.now ?? (() => Date.now());

  let circuitOpenUntil: number | null = null;

  return {
    id,
    label,

    async decide(request: DecisionRequest): Promise<DecisionResult> {
      const startMs = now();
      if (circuitOpenUntil !== null && startMs < circuitOpenUntil) {
        const remainingMs = circuitOpenUntil - startMs;
        throw new Error(`Gemini Decision 2 circuit breaker is open (${remainingMs}ms remaining)`);
      }

      const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
      try {
        const handle = await fetchWithTimeout(
          fetchFn,
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': cfg.apiKey,
            },
            body: JSON.stringify({
              model,
              input: request.input,
              questions: request.questions,
            }),
          },
          timeoutMs,
          cfg.apiKey,
        );
        let payload: { answers?: unknown };
        try {
          await throwOnHttpError(handle.response, cfg.apiKey);
          payload = (await handle.response.json()) as { answers?: unknown };
        } finally {
          handle.clearTimeout();
        }
        const answers = validateDecisionAnswers(request.questions, payload?.answers);
        circuitOpenUntil = null;

        return {
          provider: id,
          model,
          latencyMs: Math.max(0, now() - startMs),
          answers,
        };
      } catch (err) {
        circuitOpenUntil = now() + cooldownMs;
        throw new Error(redactErrorMessage(err, cfg.apiKey));
      }
    },
  };
}
