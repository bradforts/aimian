import type { ChatMessage, ChatProvider } from '../providers/types.js';
import type { AimianStore, MessageDoc, SessionDoc } from '../storage/types.js';
import { joinTextBlocks } from '../providers/chat/utils.js';

const DEFAULT_MAX_RECENT_MESSAGES = 20;
const DEFAULT_COMPACT_THRESHOLD = 30;
const DEFAULT_COMPACT_TIMEOUT_MS = 20_000;
const DEFAULT_COMPACT_MAX_TOKENS = 1_024;

const activeCompactions = new Set<string>();

export interface CompactSessionOptions {
  threshold?: number;
  keepRecentMessages?: number;
  model?: string;
  timeoutMs?: number;
}

export interface CompactionResult {
  compacted: boolean;
  summarizedCount: number;
  summary?: string;
}

function toChatMessage(doc: MessageDoc): ChatMessage {
  return {
    role: doc.role,
    content: doc.content,
    ...(doc.toolCalls ? { toolCalls: doc.toolCalls } : {}),
    ...(doc.toolCallId ? { toolCallId: doc.toolCallId } : {}),
    ...(doc.toolName ? { toolName: doc.toolName } : {}),
  };
}

function formatMessageForSummary(doc: MessageDoc): string {
  const text = joinTextBlocks(doc.content).trim();
  if (doc.role === 'tool') {
    const label = doc.toolName ?? doc.toolCallId ?? 'tool';
    return `[tool:${label}] ${text}`;
  }
  if (doc.role === 'assistant' && doc.toolCalls && doc.toolCalls.length > 0) {
    const calls = doc.toolCalls
      .map((tc) => `${tc.name}(${JSON.stringify(tc.arguments ?? {})})`)
      .join(', ');
    return text ? `[assistant] ${text} [called: ${calls}]` : `[assistant called: ${calls}]`;
  }
  return `[${doc.role}] ${text}`;
}

/**
 * Chooses a compaction split index that avoids splitting an assistant `toolCalls`
 * turn from its `tool` results or splitting messages with identical `createdAt`
 * timestamps (since `markMessagesCompacted` matches `createdAt <= upToCreatedAt`).
 */
function findSafeCompactionSplit(messages: MessageDoc[], keepRecent: number): number {
  let splitIdx = Math.max(0, messages.length - keepRecent);

  while (splitIdx > 0 && messages[splitIdx]?.role === 'tool') {
    splitIdx -= 1;
  }

  if (
    splitIdx > 0 &&
    splitIdx < messages.length &&
    messages[splitIdx - 1]!.createdAt.getTime() === messages[splitIdx]!.createdAt.getTime()
  ) {
    const tiedMs = messages[splitIdx]!.createdAt.getTime();
    let backed = splitIdx;
    while (backed > 0 && messages[backed - 1]!.createdAt.getTime() === tiedMs) {
      backed -= 1;
    }
    while (backed > 0 && messages[backed]?.role === 'tool') {
      backed -= 1;
    }

    if (backed > 0) {
      return backed;
    }

    let advanced = splitIdx;
    while (advanced < messages.length && messages[advanced]!.createdAt.getTime() === tiedMs) {
      advanced += 1;
    }
    return advanced;
  }

  return splitIdx;
}

/**
 * Loads session conversation history for an LLM turn: optional rolling `session.summary`
 * prepended as a system context note plus the latest `maxRecentMessages` uncompacted messages.
 */
export async function loadSessionContext(
  store: AimianStore,
  session: SessionDoc,
  maxRecentMessages = DEFAULT_MAX_RECENT_MESSAGES,
): Promise<ChatMessage[]> {
  const result: ChatMessage[] = [];

  if (session.summary && session.summary.trim().length > 0) {
    result.push({
      role: 'system',
      content: [
        {
          type: 'text',
          text: `Previous conversation summary:\n${session.summary.trim()}`,
        },
      ],
    });
  }

  const limit = Math.max(0, Math.floor(maxRecentMessages));
  if (limit === 0) {
    return result;
  }

  const rawDocs = await store.listMessages(session.id, {
    limit,
    onlyUncompacted: true,
  });
  const uncompacted = rawDocs.filter((doc) => doc.compacted !== true);

  // If the limit slice began mid-tool-turn, drop leading orphaned tool messages
  // so providers never receive a `tool` result without its `assistant` toolCalls.
  let startIdx = 0;
  while (startIdx < uncompacted.length && uncompacted[startIdx]!.role === 'tool') {
    startIdx += 1;
  }

  for (let i = startIdx; i < uncompacted.length; i += 1) {
    result.push(toChatMessage(uncompacted[i]!));
  }

  return result;
}

/**
 * Triggers rolling summary compaction when uncompacted messages exceed `threshold`.
 * Safe for non-blocking background invocation (never throws/rejects).
 */
export async function maybeCompactSession(
  store: AimianStore,
  session: SessionDoc,
  chatProvider: ChatProvider,
  optsOrThreshold?: number | CompactSessionOptions,
): Promise<CompactionResult> {
  const opts: CompactSessionOptions =
    typeof optsOrThreshold === 'number' ? { threshold: optsOrThreshold } : optsOrThreshold ?? {};
  const threshold = Math.max(1, Math.floor(opts.threshold ?? DEFAULT_COMPACT_THRESHOLD));

  try {
    const uncompactedCount = await store.countMessages(session.id, { onlyUncompacted: true });
    if (uncompactedCount <= threshold) {
      return { compacted: false, summarizedCount: 0 };
    }

    if (activeCompactions.has(session.id)) {
      return { compacted: false, summarizedCount: 0 };
    }
    activeCompactions.add(session.id);

    try {
      const rawMessages = await store.listMessages(session.id, { onlyUncompacted: true });
      const uncompacted = rawMessages.filter((doc) => doc.compacted !== true);
      if (uncompacted.length <= threshold) {
        return { compacted: false, summarizedCount: 0 };
      }

      const keepRecent =
        opts.keepRecentMessages !== undefined
          ? Math.max(0, Math.floor(opts.keepRecentMessages))
          : Math.min(10, Math.max(1, Math.floor(threshold / 2)));

      const splitIdx = findSafeCompactionSplit(uncompacted, keepRecent);
      if (splitIdx <= 0) {
        return { compacted: false, summarizedCount: 0 };
      }

      const toCompact = uncompacted.slice(0, splitIdx);
      const freshSession = (await store.getSession(session.id)) ?? session;

      const transcript = toCompact.map(formatMessageForSummary).join('\n');
      const userPromptParts: string[] = [];
      if (freshSession.summary && freshSession.summary.trim().length > 0) {
        userPromptParts.push(`Existing summary:\n${freshSession.summary.trim()}`);
      }
      userPromptParts.push(`New messages to merge into the summary:\n${transcript}`);

      const response = await chatProvider.complete({
        ...(opts.model ? { model: opts.model } : {}),
        messages: [
          {
            role: 'system',
            content: [
              {
                type: 'text',
                text: 'Summarize the conversation into a concise rolling memory preserving user preferences, key facts, identifiers, decisions, and tool outcomes. Return only the updated summary.',
              },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'text', text: userPromptParts.join('\n\n') }],
          },
        ],
        maxTokens: DEFAULT_COMPACT_MAX_TOKENS,
        temperature: 0.2,
        timeoutMs: opts.timeoutMs ?? DEFAULT_COMPACT_TIMEOUT_MS,
      });

      const newSummary = response.content.trim();
      if (!newSummary) {
        return { compacted: false, summarizedCount: 0 };
      }

      const upToCreatedAt = toCompact[toCompact.length - 1]!.createdAt;
      await store.markMessagesCompacted(session.id, upToCreatedAt);

      const prevCount =
        typeof freshSession.metadata?.summarizedMessageCount === 'number'
          ? freshSession.metadata.summarizedMessageCount
          : 0;

      await store.updateSession(session.id, {
        summary: newSummary,
        compactedBeforeCreatedAt: upToCreatedAt,
        metadata: {
          ...(freshSession.metadata ?? {}),
          summaryUpdatedAt: new Date().toISOString(),
          summarizedMessageCount: prevCount + toCompact.length,
        },
      });

      return {
        compacted: true,
        summarizedCount: toCompact.length,
        summary: newSummary,
      };
    } finally {
      activeCompactions.delete(session.id);
    }
  } catch {
    return { compacted: false, summarizedCount: 0 };
  }
}
