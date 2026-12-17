import type {
  AuthConfig,
  AuthConfigType,
  HttpBinding,
  HttpParamBinding,
  NormalizedTool,
  ToolPolicy,
} from '../storage/types.js';

export type {
  AuthConfig,
  AuthConfigType,
  HttpBinding,
  HttpParamBinding,
  NormalizedTool,
  ToolPolicy,
};

/**
 * Per-namespace transient upstream credentials supplied at request time.
 * Never persisted to MongoDB or logged.
 */
export interface NamespaceUpstreamAuth {
  bearerToken?: string;
  headers?: Record<string, string>;
}

/**
 * Map of `namespace -> credentials` isolating upstream tokens per namespace.
 */
export type UpstreamAuthMap = Record<string, NamespaceUpstreamAuth>;

export type ToolExecutionErrorCode =
  | 'ssrf_blocked'
  | 'missing_upstream_auth'
  | 'invalid_args'
  | 'http_error'
  | 'network_error'
  | 'timeout'
  | (string & {});

/**
 * Result returned by HTTP or external MCP tool execution.
 */
export interface ToolExecutionResult {
  ok: boolean;
  outputText: string;
  statusCode?: number;
  errorCode?: ToolExecutionErrorCode;
  truncated?: boolean;
}

/**
 * Resolved tool ready for routing, guardrail checks, and execution across
 * API-to-MCP specs, external MCP servers, and Aimian meta-tools.
 */
export interface EffectiveTool {
  name: string;
  namespace: string;
  description: string;
  inputSchema: Record<string, unknown>;
  policy: ToolPolicy;
  tags: string[];
  sourceType: 'api' | 'mcp_server' | 'meta';
  sourceId: string;
  ownerAppId: string | null;
  httpBinding?: HttpBinding;
  serverToolName?: string;
}

/**
 * Endpoint definition accepted by `parseJsonManifest`.
 */
export interface ManifestEndpoint {
  name: string;
  description?: string;
  method: string;
  path: string;
  pathParams?: Record<string, Record<string, unknown>>;
  querySchema?: Record<string, unknown>;
  bodySchema?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  policy?: ToolPolicy;
  tags?: string[];
}
