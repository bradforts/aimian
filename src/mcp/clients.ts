import fs from 'node:fs/promises';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { assertOutboundUrlAllowed, type SsrfOptions } from '../security/ssrf.js';
import { decryptSecret } from '../security/crypto.js';
import { redactSecrets } from '../security/redact.js';
import type { McpServerDoc, NormalizedTool, ToolPolicy } from '../storage/types.js';
import type {
  AuthConfig,
  EffectiveTool,
  ToolExecutionResult,
  UpstreamAuthMap,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const TRUNCATION_SUFFIX = '\n...[truncated]';

const stdioServerEntrySchema = z.object({
  namespace: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  cwd: z.string().optional(),
  defaultPolicy: z.enum(['auto', 'confirm', 'deny']).default('confirm'),
});

const stdioConfigSchema = z.union([
  z.array(stdioServerEntrySchema),
  z.object({ servers: z.array(stdioServerEntrySchema) }).transform((v) => v.servers),
]);

export interface ExternalMcpHubOptions {
  encryptionKey: string;
  ssrf: SsrfOptions;
  allowStdioMcp: boolean;
  timeoutMs?: number;
  maxOutputChars?: number;
  fetchFn?: typeof fetch;
}

interface ResolvedMcpAuth {
  headers: Record<string, string>;
  secrets: string[];
  error?: ToolExecutionResult;
}

interface StaticStdioEntry {
  namespace: string;
  client: Client;
  transport: StdioClientTransport;
  tools: EffectiveTool[];
}

function assertNoCrlf(value: string, label: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Invalid newline character in ${label}`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return { text: text.slice(0, maxChars), truncated: true };
  }
  return {
    text: text.slice(0, maxChars - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX,
    truncated: true,
  };
}

function normalizeMcpToolName(namespace: string, rawName: string): string {
  const ns = namespace.trim();
  if (rawName.startsWith(`${ns}.`)) {
    return rawName;
  }
  return `${ns}.${rawName}`;
}

function extractCallToolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  if ('content' in result && Array.isArray(result.content)) {
    const parts: string[] = [];
    for (const block of result.content) {
      if (block && typeof block === 'object') {
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        } else if (block.type === 'resource' && 'resource' in block && block.resource) {
          const res = block.resource as { text?: unknown };
          parts.push(typeof res.text === 'string' ? res.text : JSON.stringify(block.resource));
        } else {
          parts.push(JSON.stringify(block));
        }
      }
    }
    const joined = parts.join('\n');
    if (joined.length > 0) {
      return joined;
    }
    if ('structuredContent' in result && result.structuredContent !== undefined) {
      return JSON.stringify(result.structuredContent);
    }
    return '';
  }

  if ('toolResult' in result) {
    return typeof result.toolResult === 'string'
      ? result.toolResult
      : JSON.stringify(result.toolResult);
  }

  return JSON.stringify(result);
}

function normalizeInputSchema(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    return {
      type: 'object',
      properties: {},
      ...obj,
    };
  }
  return { type: 'object', properties: {} };
}

/**
 * Manages outbound connections to external Streamable HTTP MCP servers and
 * optional static-config-only stdio MCP servers.
 */
export class ExternalMcpHub {
  private readonly encryptionKey: string;
  private readonly ssrf: SsrfOptions;
  private readonly allowStdioMcp: boolean;
  private readonly timeoutMs: number;
  private readonly maxOutputChars: number;
  private readonly fetchFn: typeof fetch;
  private readonly serverRawToolNames = new Map<string, Map<string, string>>();
  private readonly staticStdioEntries: StaticStdioEntry[] = [];

  constructor(opts: ExternalMcpHubOptions) {
    this.encryptionKey = opts.encryptionKey;
    this.ssrf = opts.ssrf;
    this.allowStdioMcp = opts.allowStdioMcp;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private resolveServerAuth(opts: {
    namespace: string;
    authConfig: AuthConfig;
    encryptedAuth?: string;
    upstreamAuth?: UpstreamAuthMap;
    requireUserAuth: boolean;
  }): ResolvedMcpAuth {
    const { namespace, authConfig, encryptedAuth, upstreamAuth, requireUserAuth } = opts;

    switch (authConfig.type) {
      case 'none':
        return { headers: {}, secrets: [] };

      case 'service_secret': {
        if (!encryptedAuth) {
          return {
            headers: {},
            secrets: [],
            error: {
              ok: false,
              errorCode: 'missing_upstream_auth',
              outputText: `Missing configured service secret for MCP namespace "${namespace}"`,
            },
          };
        }
        const secret = decryptSecret(encryptedAuth, this.encryptionKey).trim();
        if (!secret) {
          return {
            headers: {},
            secrets: [],
            error: {
              ok: false,
              errorCode: 'missing_upstream_auth',
              outputText: `Empty service secret for MCP namespace "${namespace}"`,
            },
          };
        }
        const headerName = authConfig.headerName?.trim() || 'Authorization';
        const scheme =
          authConfig.scheme !== undefined
            ? authConfig.scheme.trim()
            : headerName.toLowerCase() === 'authorization'
              ? 'Bearer'
              : '';
        const value = scheme ? `${scheme} ${secret}` : secret;
        return { headers: { [headerName]: value }, secrets: [secret] };
      }

      case 'forward_user_token': {
        // Strictly scope lookup to upstreamAuth[namespace]
        const nsEntry =
          upstreamAuth && Object.prototype.hasOwnProperty.call(upstreamAuth, namespace)
            ? upstreamAuth[namespace]
            : undefined;
        const token = nsEntry?.bearerToken?.trim();
        if (!token) {
          if (!requireUserAuth) {
            return { headers: {}, secrets: [] };
          }
          return {
            headers: {},
            secrets: [],
            error: {
              ok: false,
              errorCode: 'missing_upstream_auth',
              outputText: `Missing upstream bearer token for MCP namespace "${namespace}"`,
            },
          };
        }
        const headerName = authConfig.headerName?.trim() || 'Authorization';
        const scheme = authConfig.scheme !== undefined ? authConfig.scheme.trim() : 'Bearer';
        const value = scheme ? `${scheme} ${token}` : token;
        return { headers: { [headerName]: value }, secrets: [token] };
      }

      case 'forward_headers': {
        const nsEntry =
          upstreamAuth && Object.prototype.hasOwnProperty.call(upstreamAuth, namespace)
            ? upstreamAuth[namespace]
            : undefined;
        const allowed = authConfig.allowedHeaders ?? [];
        const sourceHeaders = nsEntry?.headers ?? {};

        const lowerToVal = new Map<string, string>();
        for (const [k, v] of Object.entries(sourceHeaders)) {
          if (typeof v === 'string') {
            lowerToVal.set(k.toLowerCase(), v);
          }
        }

        const forwarded: Record<string, string> = {};
        const secrets: string[] = [];
        for (const allowedName of allowed) {
          const hit = lowerToVal.get(allowedName.toLowerCase());
          if (hit !== undefined) {
            assertNoCrlf(hit, `forwarded header "${allowedName}"`);
            forwarded[allowedName] = hit;
            secrets.push(hit);
          }
        }

        if (allowed.length > 0 && Object.keys(forwarded).length === 0) {
          if (!requireUserAuth) {
            return { headers: {}, secrets: [] };
          }
          return {
            headers: {},
            secrets: [],
            error: {
              ok: false,
              errorCode: 'missing_upstream_auth',
              outputText: `Missing required upstream headers for MCP namespace "${namespace}"`,
            },
          };
        }

        return { headers: forwarded, secrets };
      }
    }
  }

  private createSsrfSafeFetch(): FetchLike {
    return async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const targetUrl = typeof input === 'string' ? input : input.toString();
      await assertOutboundUrlAllowed(targetUrl, this.ssrf);
      return this.fetchFn(input, init);
    };
  }

  private async withStreamableHttpClient<T>(
    doc: McpServerDoc,
    headers: Record<string, string>,
    fn: (client: Client) => Promise<T>,
  ): Promise<T> {
    await assertOutboundUrlAllowed(doc.url, this.ssrf);

    const transport = new StreamableHTTPClientTransport(new URL(doc.url), {
      requestInit: { headers },
      fetch: this.createSsrfSafeFetch(),
      redirectPolicy: 'same-origin',
    });
    const client = new Client({ name: 'aimian-mcp-hub', version: '1.0.0' });

    try {
      await client.connect(transport, { timeout: this.timeoutMs });
      return await fn(client);
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  }

  private async collectAllTools(client: Client): Promise<
    Array<{
      name: string;
      description?: string;
      inputSchema: Record<string, unknown>;
    }>
  > {
    const collected: Array<{
      name: string;
      description?: string;
      inputSchema: Record<string, unknown>;
    }> = [];
    let cursor: string | undefined;

    do {
      const res = await client.listTools(
        cursor ? { cursor } : undefined,
        { timeout: this.timeoutMs },
      );
      for (const tool of res.tools) {
        collected.push({
          name: tool.name,
          description: tool.description,
          inputSchema: normalizeInputSchema(tool.inputSchema),
        });
      }
      cursor = res.nextCursor;
    } while (cursor);

    return collected;
  }

  /**
   * Connects to an external Streamable HTTP MCP server, discovers all tools,
   * and normalizes them into Aimian `NormalizedTool[]`.
   */
  async listServerTools(
    doc: McpServerDoc,
    upstreamAuth?: UpstreamAuthMap,
  ): Promise<NormalizedTool[]> {
    const authRes = this.resolveServerAuth({
      namespace: doc.namespace,
      authConfig: doc.authConfig,
      encryptedAuth: doc.encryptedAuth,
      upstreamAuth,
      requireUserAuth: false,
    });
    if (authRes.error) {
      throw new Error(authRes.error.outputText);
    }

    const defaultPolicy: ToolPolicy = doc.defaultPolicy ?? 'confirm';

    try {
      const rawTools = await this.withStreamableHttpClient(
        doc,
        authRes.headers,
        (client) => this.collectAllTools(client),
      );

      const rawMap = new Map<string, string>();
      const normalized: NormalizedTool[] = rawTools.map((rawTool) => {
        const name = normalizeMcpToolName(doc.namespace, rawTool.name);
        rawMap.set(name, rawTool.name);
        return {
          name,
          namespace: doc.namespace,
          description: rawTool.description ?? rawTool.name,
          inputSchema: rawTool.inputSchema,
          defaultPolicy,
          tags: [doc.namespace],
          serverToolName: rawTool.name,
        };
      });

      this.serverRawToolNames.set(doc.id, rawMap);
      return normalized;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(msg, authRes.secrets));
    }
  }

  private resolveUpstreamToolName(doc: McpServerDoc, toolName: string): string {
    const cached = this.serverRawToolNames.get(doc.id)?.get(toolName);
    if (cached) {
      return cached;
    }
    const persisted = doc.cachedTools?.find((t) => t.name === toolName);
    if (persisted?.serverToolName) {
      return persisted.serverToolName;
    }
    const prefix = `${doc.namespace.trim()}.`;
    if (toolName.startsWith(prefix)) {
      const stripped = toolName.slice(prefix.length);
      if (stripped.length > 0) {
        return stripped;
      }
    }
    return toolName;
  }

  private formatCallResult(
    rawResult: Awaited<ReturnType<Client['callTool']>>,
    secrets: string[],
  ): ToolExecutionResult {
    const rawText = extractCallToolText(rawResult);
    const redacted = redactSecrets(rawText, secrets);
    const { text, truncated } = truncateText(redacted, this.maxOutputChars);
    const isError = 'isError' in rawResult && rawResult.isError === true;

    if (isError) {
      return {
        ok: false,
        errorCode: 'mcp_tool_error',
        outputText: text,
        ...(truncated ? { truncated: true } : {}),
      };
    }

    return {
      ok: true,
      outputText: text,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /**
   * Executes a tool on an external Streamable HTTP MCP server with SSRF validation,
   * namespace-scoped auth, output truncation, and secret redaction.
   */
  async callServerTool(
    doc: McpServerDoc,
    toolName: string,
    args: Record<string, unknown>,
    upstreamAuth?: UpstreamAuthMap,
  ): Promise<ToolExecutionResult> {
    if (!isPlainObject(args)) {
      return {
        ok: false,
        errorCode: 'invalid_args',
        outputText: 'Tool arguments must be a JSON object',
      };
    }

    let authRes: ResolvedMcpAuth;
    try {
      authRes = this.resolveServerAuth({
        namespace: doc.namespace,
        authConfig: doc.authConfig,
        encryptedAuth: doc.encryptedAuth,
        upstreamAuth,
        requireUserAuth: true,
      });
    } catch (err) {
      return {
        ok: false,
        errorCode: 'invalid_args',
        outputText: err instanceof Error ? err.message : String(err),
      };
    }

    if (authRes.error) {
      return authRes.error;
    }

    const upstreamToolName = this.resolveUpstreamToolName(doc, toolName);

    try {
      const rawResult = await this.withStreamableHttpClient(
        doc,
        authRes.headers,
        (client) =>
          client.callTool(
            { name: upstreamToolName, arguments: args },
            undefined,
            { timeout: this.timeoutMs },
          ),
      );

      return this.formatCallResult(rawResult, authRes.secrets);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecrets(rawMsg, authRes.secrets);
      const lower = safeMsg.toLowerCase();
      const errorCode = lower.includes('ssrf') || lower.includes('outbound') || lower.includes('disallowed')
        ? 'ssrf_blocked'
        : lower.includes('timeout') || lower.includes('timed out')
          ? 'timeout'
          : 'mcp_error';
      return {
        ok: false,
        errorCode,
        outputText: safeMsg,
      };
    }
  }

  /**
   * Loads static stdio MCP servers from a local JSON config file when explicitly
   * permitted by `allowStdioMcp`. Throws immediately when stdio is disabled.
   */
  async loadStaticStdioServers(configPath: string): Promise<void> {
    if (!this.allowStdioMcp) {
      throw new Error('Stdio MCP servers are disabled (AIMIAN_ALLOW_STDIO_MCP=false)');
    }

    const rawContent = await fs.readFile(configPath, 'utf8');
    const parsedJson = JSON.parse(rawContent) as unknown;
    const entries = stdioConfigSchema.parse(parsedJson);

    await this.closeStaticStdioEntries();

    const loaded: StaticStdioEntry[] = [];
    try {
      for (const entry of entries) {
        const transport = new StdioClientTransport({
          command: entry.command,
          args: entry.args,
          ...(entry.env ? { env: entry.env } : {}),
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
        });
        const client = new Client({ name: 'aimian-mcp-hub', version: '1.0.0' });
        try {
          await client.connect(transport, { timeout: this.timeoutMs });
          const rawTools = await this.collectAllTools(client);
          const tools: EffectiveTool[] = rawTools.map((rawTool) => ({
            name: normalizeMcpToolName(entry.namespace, rawTool.name),
            namespace: entry.namespace,
            description: rawTool.description ?? rawTool.name,
            inputSchema: rawTool.inputSchema,
            policy: entry.defaultPolicy,
            tags: [entry.namespace],
            sourceType: 'mcp_server',
            sourceId: `stdio:${entry.namespace}`,
            ownerAppId: null,
            serverToolName: rawTool.name,
          }));

          loaded.push({
            namespace: entry.namespace,
            client,
            transport,
            tools,
          });
        } catch (err) {
          await client.close().catch(() => {});
          await transport.close().catch(() => {});
          throw err;
        }
      }
      this.staticStdioEntries.push(...loaded);
    } catch (err) {
      await Promise.allSettled(
        loaded.map(async (item) => {
          await item.client.close().catch(() => {});
          await item.transport.close().catch(() => {});
        }),
      );
      throw err;
    }
  }

  /**
   * Returns all tools discovered from loaded static stdio MCP servers.
   */
  listStaticStdioTools(): EffectiveTool[] {
    return this.staticStdioEntries.flatMap((entry) => entry.tools);
  }

  /**
   * Executes a tool hosted on a loaded static stdio MCP server.
   */
  async callStaticStdioTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecutionResult> {
    if (!isPlainObject(args)) {
      return {
        ok: false,
        errorCode: 'invalid_args',
        outputText: 'Tool arguments must be a JSON object',
      };
    }

    for (const entry of this.staticStdioEntries) {
      const matched = entry.tools.find(
        (tool) => tool.name === toolName || tool.serverToolName === toolName,
      );
      if (matched) {
        try {
          const rawResult = await entry.client.callTool(
            { name: matched.serverToolName ?? toolName, arguments: args },
            undefined,
            { timeout: this.timeoutMs },
          );
          return this.formatCallResult(rawResult, []);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const errorCode = msg.toLowerCase().includes('timeout') ? 'timeout' : 'mcp_error';
          return {
            ok: false,
            errorCode,
            outputText: msg,
          };
        }
      }
    }

    return {
      ok: false,
      errorCode: 'tool_not_found',
      outputText: `Static stdio tool "${toolName}" not found`,
    };
  }

  private async closeStaticStdioEntries(): Promise<void> {
    const entries = this.staticStdioEntries.splice(0, this.staticStdioEntries.length);
    await Promise.allSettled(
      entries.map(async (entry) => {
        await entry.client.close().catch(() => {});
        await entry.transport.close().catch(() => {});
      }),
    );
  }

  /**
   * Closes all active client transports and clears cached tool metadata.
   */
  async closeAll(): Promise<void> {
    this.serverRawToolNames.clear();
    await this.closeStaticStdioEntries();
  }
}
