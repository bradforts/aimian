import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { AimianStore } from '../storage/types.js';
import { resolveEffectiveToolsForApp } from './router.js';
import type {
  EffectiveTool,
  ToolExecutionResult,
  UpstreamAuthMap,
} from './types.js';

export interface McpRequestAuthContext {
  appId?: string | null;
  allowedNamespaces?: string[];
}

export interface McpServerExecuteToolInput {
  tool: EffectiveTool;
  args: Record<string, unknown>;
  appId: string | null;
  upstreamAuth?: UpstreamAuthMap;
}

export interface McpServerEndpointDeps {
  store: AimianStore;
  executeTool: (input: McpServerExecuteToolInput) => Promise<ToolExecutionResult>;
  getStaticStdioTools?: () => EffectiveTool[];
  resolveAuth?: (req: FastifyRequest) => McpRequestAuthContext | undefined;
}

function normalizeJsonInputSchema(schema: Record<string, unknown> | undefined): {
  type: 'object';
  properties?: Record<string, object>;
  required?: string[];
  [key: string]: unknown;
} {
  const base = schema && typeof schema === 'object' && !Array.isArray(schema) ? schema : {};
  return {
    ...base,
    type: 'object',
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Filters tools for the optional `/mcp` server endpoint, strictly exposing
 * ONLY `policy === 'auto'` non-meta tools within the caller's `allowedNamespaces`.
 */
export function filterToolsForExposedMcpServer(
  tools: EffectiveTool[],
  allowedNamespaces?: string[],
): EffectiveTool[] {
  const restrictByNamespace =
    allowedNamespaces !== undefined && !allowedNamespaces.includes('*');
  const allowedSet = restrictByNamespace ? new Set(allowedNamespaces) : null;

  return tools.filter((tool) => {
    if (tool.policy !== 'auto') {
      return false;
    }
    if (tool.sourceType === 'meta') {
      return false;
    }
    if (allowedSet && !allowedSet.has(tool.namespace)) {
      return false;
    }
    return true;
  });
}

function sendMethodNotAllowed(_req: FastifyRequest, reply: FastifyReply): void {
  void reply
    .code(405)
    .header('Allow', 'POST')
    .send({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed in stateless /mcp mode',
      },
      id: null,
    });
}

/**
 * Mounts the optional stateless Streamable HTTP `/mcp` server endpoint on a Fastify
 * instance, strictly exposing only `policy === 'auto'` tools within `req.auth.allowedNamespaces`.
 */
export function registerMcpServerEndpoint(
  app: FastifyInstance,
  deps: McpServerEndpointDeps,
): void {
  app.post('/mcp', async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = deps.resolveAuth
      ? deps.resolveAuth(req)
      : (req as FastifyRequest & { auth?: McpRequestAuthContext }).auth;

    // Fail-closed: if auth context is absent, expose zero namespaces
    const appId = auth?.appId ?? null;
    const allowedNamespaces = auth ? (auth.allowedNamespaces ?? []) : [];

    const allTools = await resolveEffectiveToolsForApp(
      deps.store,
      appId,
      deps.getStaticStdioTools?.() ?? [],
    );
    const exposedTools = filterToolsForExposedMcpServer(allTools, allowedNamespaces);
    const toolsByName = new Map<string, EffectiveTool>(
      exposedTools.map((tool) => [tool.name, tool]),
    );

    const server = new Server(
      { name: 'aimian-mcp-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: exposedTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: normalizeJsonInputSchema(tool.inputSchema),
      })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = toolsByName.get(request.params.name);
      if (!tool) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Tool "${request.params.name}" is not available`,
            },
          ],
          isError: true,
        };
      }

      const rawArgs = request.params.arguments;
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Tool arguments must be a JSON object',
            },
          ],
          isError: true,
        };
      }

      const result = await deps.executeTool({
        tool,
        args: rawArgs ?? {},
        appId,
      });

      return {
        content: [{ type: 'text' as const, text: result.outputText }],
        ...(result.ok ? {} : { isError: true }),
      };
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    const cleanup = () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    };

    reply.raw.once('close', cleanup);
    reply.hijack();

    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      if (!reply.raw.headersSent) {
        reply.raw.statusCode = 500;
        reply.raw.setHeader('content-type', 'application/json');
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Internal MCP server error',
            },
            id: null,
          }),
        );
      }
    } finally {
      reply.raw.off('close', cleanup);
      cleanup();
    }
  });

  app.get('/mcp', sendMethodNotAllowed);
  app.delete('/mcp', sendMethodNotAllowed);
}
