import type {
  ChatProvider,
  DecisionProvider,
  DecisionRequest,
  DecisionResult,
} from '../types.js';
import { validateDecisionAnswers } from './validate.js';

const DEFAULT_FALLBACK_TIMEOUT_MS = 10_000;
const DEFAULT_FALLBACK_MAX_TOKENS = 512;

const SYSTEM_PROMPT = [
  'You are a strict JSON classification engine.',
  'Given an input string and a map of named questions, respond with ONLY a valid JSON object of the form:',
  '{"answers": { "<questionKey>": <answer> }}',
  'Rules for each question type:',
  '- For type "noul": {"type": "noul", "noul": <number between 0 and 1>}',
  '- For type "choice": {"type": "choice", "choice": "<exact key from question.criteria>", "confidence": <number between 0 and 1>}',
  'Return JSON only with no markdown or extra commentary.',
].join('\n');

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Creates a fallback DecisionProvider backed by any ChatProvider using JSON mode.
 */
export function createLlmDecisionFallbackProvider(
  chatProvider: ChatProvider,
  modelOverride?: string,
): DecisionProvider {
  return {
    id: 'llm-decision-fallback',
    label: `LLM Decision Fallback (${chatProvider.label})`,

    async decide(request: DecisionRequest): Promise<DecisionResult> {
      const startMs = Date.now();
      const response = await chatProvider.complete({
        ...(modelOverride ? { model: modelOverride } : {}),
        messages: [
          {
            role: 'system',
            content: [{ type: 'text', text: SYSTEM_PROMPT }],
          },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  input: request.input,
                  questions: request.questions,
                }),
              },
            ],
          },
        ],
        temperature: 0,
        maxTokens: DEFAULT_FALLBACK_MAX_TOKENS,
        timeoutMs: request.timeoutMs ?? DEFAULT_FALLBACK_TIMEOUT_MS,
        jsonMode: true,
      });

      const cleaned = stripCodeFences(response.content);
      let parsed: unknown;
      try {
        parsed = JSON.parse(cleaned);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`LLM decision fallback returned invalid JSON: ${msg}`);
      }

      const rawAnswers =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as { answers?: unknown }).answers
          : undefined;
      const answers = validateDecisionAnswers(request.questions, rawAnswers);

      return {
        provider: 'llm-decision-fallback',
        model: response.model ?? modelOverride ?? chatProvider.id,
        latencyMs: Math.max(0, Date.now() - startMs),
        answers,
      };
    },
  };
}
