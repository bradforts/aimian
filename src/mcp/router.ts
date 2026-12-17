import type { DecisionProvider, DecisionQuestion } from '../providers/types.js';
import type {
  AimianStore,
  AssistantDoc,
  McpToolPolicyDoc,
  NormalizedTool,
} from '../storage/types.js';
import type { EffectiveTool, ToolExecutionResult } from './types.js';

export const AIMIAN_SEARCH_TOOLS_NAME = 'aimian.search_tools';
const DEFAULT_MAX_TOOLS = 20;
const DECISION_NAMESPACE_THRESHOLD = 0.3;

export interface SelectToolsForTurnOptions {
  allTools: EffectiveTool[];
  assistant: AssistantDoc;
  userInput: string;
  decisionProvider?: DecisionProvider;
  decisionTagHits?: string[];
  maxTools?: number;
}

export interface SelectToolsResult {
  tools: EffectiveTool[];
  metaSearchEnabled: boolean;
  allAllowedTools: EffectiveTool[];
}

export interface SearchToolsMetaToolBundle {
  definition: EffectiveTool;
  execute: (args: Record<string, unknown>) => ToolExecutionResult;
}

function tokenize(text: string): string[] {
  const normalized = text.toLowerCase().trim();
  if (!normalized) return [];
  const rawTokens = normalized.split(/[\s.,;:!?()[\]{}"'`/\\_-]+/).filter(Boolean);
  return [...new Set(rawTokens)];
}

function scoreToolByKeywords(tool: EffectiveTool, queryTokens: string[]): number {
  if (queryTokens.length === 0) return 0;

  const nameLower = tool.name.toLowerCase();
  const nsLower = tool.namespace.toLowerCase();
  const descLower = tool.description.toLowerCase();
  const tagsLower = tool.tags.map((t) => t.toLowerCase());

  let score = 0;
  for (const token of queryTokens) {
    if (token.length < 2 && !/[\u0E00-\u0E7F]/.test(token)) continue;
    if (nameLower === token || nameLower.endsWith(`.${token}`)) score += 5;
    else if (nameLower.includes(token)) score += 3;
    if (nsLower === token || nsLower.includes(token)) score += 2;
    if (tagsLower.some((tag) => tag === token || tag.includes(token))) score += 3;
    if (descLower.includes(token)) score += 2;
  }
  return score;
}

function applyToolPolicyOverrides(
  tool: EffectiveTool,
  platformPolicy: McpToolPolicyDoc | undefined,
  appPolicy: McpToolPolicyDoc | undefined,
): EffectiveTool {
  const effectivePolicy = appPolicy?.policy ?? platformPolicy?.policy ?? tool.policy;
  const effectiveTags = appPolicy?.tags ?? platformPolicy?.tags ?? tool.tags;
  const effectiveDescription =
    appPolicy?.descriptionOverride ?? platformPolicy?.descriptionOverride ?? tool.description;

  return {
    ...tool,
    policy: effectivePolicy,
    tags: effectiveTags,
    description: effectiveDescription,
  };
}

function toEffectiveTool(
  normalized: NormalizedTool,
  sourceType: 'api' | 'mcp_server',
  sourceId: string,
  ownerAppId: string | null,
): EffectiveTool {
  return {
    name: normalized.name,
    namespace: normalized.namespace,
    description: normalized.description,
    inputSchema: normalized.inputSchema,
    policy: normalized.defaultPolicy,
    tags: normalized.tags,
    sourceType,
    sourceId,
    ownerAppId,
    ...(normalized.httpBinding ? { httpBinding: normalized.httpBinding } : {}),
    ...(normalized.serverToolName ? { serverToolName: normalized.serverToolName } : {}),
  };
}

/**
 * Loads all visible API specs, external MCP servers, and optional static stdio tools
 * for `appId`, applying platform and tenant `mcp_tool_policies` overrides.
 */
export async function resolveEffectiveToolsForApp(
  store: AimianStore,
  appId: string | null,
  staticStdioTools: EffectiveTool[] = [],
): Promise<EffectiveTool[]> {
  const [apiSpecs, mcpServers, policyDocs] = await Promise.all([
    store.findVisibleApiSpecs(appId),
    store.findVisibleMcpServers(appId),
    store.listToolPolicies(appId),
  ]);

  const platformPolicies = new Map<string, McpToolPolicyDoc>();
  const appPolicies = new Map<string, McpToolPolicyDoc>();
  for (const doc of policyDocs) {
    if (doc.ownerAppId === null) {
      platformPolicies.set(doc.toolName, doc);
    } else if (appId !== null && doc.ownerAppId === appId) {
      appPolicies.set(doc.toolName, doc);
    }
  }

  const rawTools: EffectiveTool[] = [];
  for (const spec of apiSpecs) {
    for (const tool of spec.normalizedTools) {
      rawTools.push(toEffectiveTool(tool, 'api', spec.id, spec.ownerAppId));
    }
  }
  for (const server of mcpServers) {
    for (const tool of server.cachedTools) {
      rawTools.push(toEffectiveTool(tool, 'mcp_server', server.id, server.ownerAppId));
    }
  }
  for (const stdioTool of staticStdioTools) {
    rawTools.push(stdioTool);
  }

  return rawTools.map((tool) =>
    applyToolPolicyOverrides(
      tool,
      platformPolicies.get(tool.name),
      appPolicies.get(tool.name),
    ),
  );
}

/**
 * Filters tools by tenant visibility, assistant namespace/tool allowlists,
 * assistant `deniedTools`, and `policy !== 'deny'`.
 */
export function filterAllowedTools(
  allTools: EffectiveTool[],
  assistant: AssistantDoc,
): EffectiveTool[] {
  const deniedSet = new Set(assistant.deniedTools);
  const allowedNsSet = new Set(assistant.allowedNamespaces);
  const allowedToolsSet = new Set(assistant.allowedTools);
  const allowAllNamespaces = allowedNsSet.has('*');

  return allTools.filter((tool) => {
    if (tool.ownerAppId !== null && tool.ownerAppId !== assistant.appId) {
      return false;
    }
    if (tool.policy === 'deny') {
      return false;
    }
    if (deniedSet.has(tool.name)) {
      return false;
    }
    if (allowedNsSet.size === 0 && allowedToolsSet.size === 0) {
      return false;
    }
    if (allowedNsSet.size > 0 && !allowAllNamespaces && !allowedNsSet.has(tool.namespace)) {
      return false;
    }
    if (allowedToolsSet.size > 0 && !allowedToolsSet.has(tool.name)) {
      return false;
    }
    return true;
  });
}

async function narrowByDecisionProvider(
  allAllowed: EffectiveTool[],
  userInput: string,
  decisionProvider: DecisionProvider,
  queryTokens: string[],
  maxTools: number,
): Promise<EffectiveTool[] | null> {
  const byNamespace = new Map<string, EffectiveTool[]>();
  for (const tool of allAllowed) {
    const list = byNamespace.get(tool.namespace) ?? [];
    list.push(tool);
    byNamespace.set(tool.namespace, list);
  }

  if (byNamespace.size <= 1) {
    return null;
  }

  const questions: Record<string, DecisionQuestion> = {};
  for (const [ns, nsTools] of byNamespace.entries()) {
    const sample = nsTools
      .slice(0, 5)
      .map((t) => `${t.name}: ${t.description}`)
      .join('; ');
    questions[`ns_${ns}`] = {
      type: 'noul',
      instructions: `Relevance (0 to 1) of namespace "${ns}" for fulfilling the user request. Tools include: ${sample}`,
    };
  }

  try {
    const decision = await decisionProvider.decide({
      input: userInput,
      questions,
    });

    const nsScores = new Map<string, number>();
    for (const ns of byNamespace.keys()) {
      const answer = decision.answers[`ns_${ns}`];
      if (answer?.type === 'noul' && typeof answer.noul === 'number') {
        nsScores.set(ns, answer.noul);
      }
    }

    const matchedNamespaces = [...nsScores.entries()]
      .filter(([, score]) => score >= DECISION_NAMESPACE_THRESHOLD)
      .sort((a, b) => b[1] - a[1]);

    if (matchedNamespaces.length === 0) {
      return null;
    }

    const selectedPool = matchedNamespaces.flatMap(([ns, score]) =>
      (byNamespace.get(ns) ?? []).map((tool) => ({
        tool,
        combinedScore: score * 100 + scoreToolByKeywords(tool, queryTokens),
      })),
    );

    if (selectedPool.length <= maxTools) {
      return selectedPool.map((item) => item.tool);
    }

    selectedPool.sort((a, b) => b.combinedScore - a.combinedScore);
    return selectedPool.slice(0, maxTools).map((item) => item.tool);
  } catch {
    return null;
  }
}

/**
 * Selects the active tool set for a turn, applying assistant scope/policy filters
 * and narrowing sets larger than `maxTools` via Decision tags, DecisionProvider,
 * or keyword scoring while signaling `metaSearchEnabled` for `aimian.search_tools`.
 */
export async function selectToolsForTurn(
  opts: SelectToolsForTurnOptions,
): Promise<SelectToolsResult> {
  const maxTools = Math.max(1, opts.maxTools ?? DEFAULT_MAX_TOOLS);
  const allAllowed = filterAllowedTools(opts.allTools, opts.assistant);

  if (allAllowed.length <= maxTools) {
    return {
      tools: allAllowed,
      metaSearchEnabled: false,
      allAllowedTools: allAllowed,
    };
  }

  const queryTokens = tokenize(opts.userInput);

  // 1. Pre-computed decision tag hits take precedence when available
  if (opts.decisionTagHits && opts.decisionTagHits.length > 0) {
    const hitSet = new Set(opts.decisionTagHits.map((t) => t.toLowerCase()));
    const tagMatched = allAllowed.filter(
      (tool) =>
        hitSet.has(tool.namespace.toLowerCase()) ||
        tool.tags.some((tag) => hitSet.has(tag.toLowerCase())),
    );
    if (tagMatched.length > 0) {
      const sorted =
        tagMatched.length <= maxTools
          ? tagMatched
          : [...tagMatched]
              .sort(
                (a, b) =>
                  scoreToolByKeywords(b, queryTokens) - scoreToolByKeywords(a, queryTokens),
              )
              .slice(0, maxTools);
      return {
        tools: sorted,
        metaSearchEnabled: true,
        allAllowedTools: allAllowed,
      };
    }
  }

  // 2. DecisionProvider namespace scoring
  if (opts.decisionProvider) {
    const decided = await narrowByDecisionProvider(
      allAllowed,
      opts.userInput,
      opts.decisionProvider,
      queryTokens,
      maxTools,
    );
    if (decided && decided.length > 0) {
      return {
        tools: decided,
        metaSearchEnabled: true,
        allAllowedTools: allAllowed,
      };
    }
  }

  // 3. Keyword scoring fallback
  const scored = allAllowed.map((tool, index) => ({
    tool,
    score: scoreToolByKeywords(tool, queryTokens),
    index,
  }));
  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  return {
    tools: scored.slice(0, maxTools).map((entry) => entry.tool),
    metaSearchEnabled: true,
    allAllowedTools: allAllowed,
  };
}

/**
 * Executes the `aimian.search_tools` meta-tool against an assistant's full
 * allowed tool catalog when a turn's initial tool list was narrowed.
 */
export function executeSearchToolsMetaTool(
  allAllowedTools: EffectiveTool[],
  args: Record<string, unknown>,
): ToolExecutionResult {
  const rawQuery = typeof args.query === 'string' ? args.query : '';
  const rawNamespace = typeof args.namespace === 'string' ? args.namespace.trim() : '';
  const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 10;
  const limit = Math.min(20, Math.max(1, Math.floor(rawLimit)));

  const candidates = rawNamespace
    ? allAllowedTools.filter((t) => t.namespace === rawNamespace)
    : allAllowedTools;

  const tokens = tokenize(rawQuery);
  const scored = candidates.map((tool, index) => ({
    tool,
    score: scoreToolByKeywords(tool, tokens),
    index,
  }));

  const matched =
    tokens.length > 0
      ? scored
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score || a.index - b.index)
          .slice(0, limit)
      : scored.slice(0, limit);

  const payload = matched.map(({ tool }) => ({
    name: tool.name,
    namespace: tool.namespace,
    description: tool.description,
    policy: tool.policy,
    tags: tool.tags,
    inputSchema: tool.inputSchema,
  }));

  return {
    ok: true,
    outputText: JSON.stringify(payload),
  };
}

/**
 * Builds the `aimian.search_tools` meta-tool definition and bound executor.
 */
export function createSearchToolsMetaTool(
  allAllowedTools: EffectiveTool[],
): SearchToolsMetaToolBundle {
  const definition: EffectiveTool = {
    name: AIMIAN_SEARCH_TOOLS_NAME,
    namespace: 'aimian',
    description:
      'Search across all allowed tools by keyword or namespace to discover additional tools not in the initial turn selection.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords describing the capability or action needed',
        },
        namespace: {
          type: 'string',
          description: 'Optional tool namespace to filter results',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of matching tools to return (1-20, default 10)',
        },
      },
      required: ['query'],
    },
    policy: 'auto',
    tags: ['aimian', 'meta'],
    sourceType: 'meta',
    sourceId: 'aimian',
    ownerAppId: null,
  };

  return {
    definition,
    execute: (args) => executeSearchToolsMetaTool(allAllowedTools, args),
  };
}
