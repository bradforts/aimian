import type { ContentBlock, ProviderOptions } from '../storage/types.js';

export type { ContentBlock, ProviderOptions };

export interface ToolCall {
  thoughtSignature?: string;
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: ContentBlock[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens: number;
  timeoutMs: number;
  jsonMode?: boolean;
}

export interface ChatUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatResponse {
  content: string;
  toolCalls?: ToolCall[];
  finishReason?: string;
  usage?: ChatUsage;
  model?: string;
}

export type ChatChunk =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; toolCall: ToolCall }
  | { type: 'done'; response?: ChatResponse };

export interface ChatAdapterConfig {
  id?: string;
  label?: string;
  baseUrl: string;
  defaultModel: string;
  apiKey: string;
  options?: ProviderOptions;
  fetchFn?: typeof fetch;
}

export interface ChatProvider {
  id: string;
  label: string;
  complete(request: ChatRequest): Promise<ChatResponse>;
  stream(request: ChatRequest): AsyncIterable<ChatChunk>;
}

export type DecisionQuestion =
  | {
      type: 'noul';
      instructions: string;
    }
  | {
      type: 'choice';
      instructions: string;
      criteria: Record<string, string>;
    };

export type DecisionAnswer =
  | {
      type: 'noul';
      noul: number;
    }
  | {
      type: 'choice';
      choice: string;
      confidence: number;
    };

export interface DecisionRequest {
  input: string;
  questions: Record<string, DecisionQuestion>;
  timeoutMs?: number;
}

export interface DecisionResult {
  provider: string;
  model: string;
  latencyMs: number;
  answers: Record<string, DecisionAnswer>;
}

export interface DecisionProvider {
  id: string;
  label: string;
  decide(request: DecisionRequest): Promise<DecisionResult>;
}
