import yaml from 'yaml';
import type {
  HttpParamBinding,
  ManifestEndpoint,
  NormalizedTool,
  ToolPolicy,
} from './types.js';

export type { ManifestEndpoint };

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SUPPORTED_OPENAPI_METHODS = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
]);
const MAX_TOOL_NAME_LENGTH = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid base URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Base URL must use http or https protocol: ${rawUrl}`);
  }
  return trimmed;
}

function joinUrlTemplate(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

function sanitizeNamespacePrefix(namespace: string): string {
  const trimmed = namespace.trim();
  if (!trimmed) {
    throw new Error('Namespace must be a non-empty string');
  }
  const sanitized = trimmed.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!sanitized) {
    throw new Error(`Namespace "${namespace}" contains no valid identifier characters`);
  }
  return sanitized;
}

function synthesizeLocalName(method: string, path: string): string {
  const methodPart = method.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const pathPart = path
    .replace(/[{}]/g, '')
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return pathPart ? `${methodPart}_${pathPart}` : `${methodPart}_root`;
}

function allocateToolName(
  nsPrefix: string,
  rawName: string | undefined,
  fallbackMethod: string,
  fallbackPath: string,
  usedNames: Set<string>,
): string {
  let local = rawName?.trim() ?? '';
  if (local.startsWith(`${nsPrefix}.`)) {
    local = local.slice(nsPrefix.length + 1);
  }
  local = local
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!local) {
    local = synthesizeLocalName(fallbackMethod, fallbackPath);
  }

  const baseFull = `${nsPrefix}.${local}`.slice(0, MAX_TOOL_NAME_LENGTH);
  let candidate = baseFull;
  let counter = 2;
  while (usedNames.has(candidate)) {
    const suffix = `_${counter}`;
    const maxBase = Math.max(1, MAX_TOOL_NAME_LENGTH - suffix.length);
    candidate = `${baseFull.slice(0, maxBase)}${suffix}`;
    counter += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function defaultPolicyForMethod(method: string, defaultWritePolicy?: ToolPolicy): ToolPolicy {
  const upper = method.toUpperCase();
  if (READ_METHODS.has(upper)) {
    return 'auto';
  }
  return defaultWritePolicy ?? 'confirm';
}

function decodeJsonPointerSegment(segment: string): string {
  const unescaped = segment.replace(/~1/g, '/').replace(/~0/g, '~');
  try {
    return decodeURIComponent(unescaped);
  } catch {
    return unescaped;
  }
}

function resolveLocalPointer(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    if (ref === '#') return root;
    throw new Error(`Unsupported external or non-JSON-pointer $ref: ${ref}`);
  }
  const segments = ref.slice(2).split('/').map(decodeJsonPointerSegment);
  let current: unknown = root;
  for (const seg of segments) {
    if (Array.isArray(current)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        throw new Error(`Unresolvable $ref pointer: ${ref}`);
      }
      current = current[idx];
    } else if (isPlainObject(current)) {
      if (!(seg in current)) {
        throw new Error(`Unresolvable $ref pointer: ${ref}`);
      }
      current = current[seg];
    } else {
      throw new Error(`Unresolvable $ref pointer: ${ref}`);
    }
  }
  return current;
}

function resolveTopLevelRef(
  value: unknown,
  root: Record<string, unknown>,
  seen: ReadonlySet<string> = new Set(),
): Record<string, unknown> | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (typeof value.$ref !== 'string') {
    return value;
  }
  const ref = value.$ref;
  if (seen.has(ref)) {
    return null;
  }
  const target = resolveLocalPointer(root, ref);
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  const resolvedTarget = resolveTopLevelRef(target, root, nextSeen);
  if (!resolvedTarget) {
    return null;
  }

  const siblings: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k !== '$ref') {
      siblings[k] = v;
    }
  }
  return { ...resolvedTarget, ...siblings };
}

function resolveRefsDeep(
  value: unknown,
  root: Record<string, unknown>,
  seen: ReadonlySet<string> = new Set(),
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolveRefsDeep(item, root, seen));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  if (typeof value.$ref === 'string') {
    const ref = value.$ref;
    if (seen.has(ref)) {
      return { type: 'object' };
    }
    const target = resolveLocalPointer(root, ref);
    const nextSeen = new Set(seen);
    nextSeen.add(ref);
    const resolvedTarget = resolveRefsDeep(target, root, nextSeen);

    const siblings: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k !== '$ref') {
        siblings[k] = resolveRefsDeep(v, root, seen);
      }
    }

    if (isPlainObject(resolvedTarget)) {
      return { ...resolvedTarget, ...siblings };
    }
    return resolvedTarget;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = resolveRefsDeep(v, root, seen);
  }
  return out;
}

function extractOpenApiBaseUrl(doc: Record<string, unknown>, baseUrlOverride?: string): string {
  if (baseUrlOverride?.trim()) {
    return normalizeBaseUrl(baseUrlOverride);
  }

  if (Array.isArray(doc.servers) && doc.servers.length > 0) {
    const first = doc.servers[0];
    if (isPlainObject(first) && typeof first.url === 'string' && first.url.trim()) {
      let url = first.url.trim();
      if (isPlainObject(first.variables)) {
        for (const [varName, varDef] of Object.entries(first.variables)) {
          if (isPlainObject(varDef) && typeof varDef.default === 'string') {
            url = url.replaceAll(`{${varName}}`, varDef.default);
          }
        }
      }
      return normalizeBaseUrl(url);
    }
  }

  // Swagger 2.0 fallback if host is provided
  if (typeof doc.host === 'string' && doc.host.trim()) {
    const schemes = Array.isArray(doc.schemes) ? doc.schemes : [];
    const scheme = typeof schemes[0] === 'string' ? schemes[0] : 'https';
    const basePath = typeof doc.basePath === 'string' ? doc.basePath : '';
    return normalizeBaseUrl(`${scheme}://${doc.host.trim()}${basePath}`);
  }

  throw new Error('OpenAPI spec does not define servers[0].url and no baseUrlOverride was provided');
}

function pickRequestBodySchema(
  requestBody: Record<string, unknown>,
): { schema: Record<string, unknown>; required: boolean } | null {
  if (!isPlainObject(requestBody.content)) {
    return null;
  }
  const content = requestBody.content;
  const preferredMedia =
    (isPlainObject(content['application/json']) && content['application/json']) ||
    Object.entries(content).find(
      ([mediaType, val]) =>
        (mediaType.toLowerCase().includes('json') || mediaType === '*/*') && isPlainObject(val),
    )?.[1];

  if (!isPlainObject(preferredMedia) || !isPlainObject(preferredMedia.schema)) {
    return null;
  }

  return {
    schema: preferredMedia.schema,
    required: requestBody.required === true,
  };
}

function buildInputSchema(params: HttpParamBinding[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const param of params) {
    if (!(param.name in properties)) {
      properties[param.name] = param.schema ?? { type: 'string' };
    }
    if (param.required && !required.includes(param.name)) {
      required.push(param.name);
    }
  }

  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

/**
 * Parses an OpenAPI 3.x (or Swagger 2.0) JSON/YAML specification into normalized MCP tools.
 */
export function parseOpenApiSpec(input: {
  namespace: string;
  spec: string | Record<string, unknown>;
  baseUrlOverride?: string;
  defaultWritePolicy?: ToolPolicy;
}): { baseUrl: string; tools: NormalizedTool[] } {
  const namespace = input.namespace.trim();
  const nsPrefix = sanitizeNamespacePrefix(namespace);

  let rawDoc: unknown;
  if (typeof input.spec === 'string') {
    rawDoc = yaml.parse(input.spec);
  } else {
    rawDoc = input.spec;
  }

  if (!isPlainObject(rawDoc)) {
    throw new Error('OpenAPI spec must parse to a JSON/YAML object');
  }

  const baseUrl = extractOpenApiBaseUrl(rawDoc, input.baseUrlOverride);
  const pathsObj = rawDoc.paths;
  if (!isPlainObject(pathsObj)) {
    return { baseUrl, tools: [] };
  }

  const usedNames = new Set<string>();
  const tools: NormalizedTool[] = [];

  for (const [rawPath, rawPathItem] of Object.entries(pathsObj)) {
    const pathItem = resolveTopLevelRef(rawPathItem, rawDoc);
    if (!pathItem) continue;

    const pathParamsRaw = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const [methodKey, rawOperation] of Object.entries(pathItem)) {
      const lowerMethod = methodKey.toLowerCase();
      if (!SUPPORTED_OPENAPI_METHODS.has(lowerMethod)) continue;

      const operation = resolveTopLevelRef(rawOperation, rawDoc);
      if (!operation) continue;

      const method = lowerMethod.toUpperCase();
      const opParamsRaw = Array.isArray(operation.parameters) ? operation.parameters : [];

      // Merge path-level and operation-level parameters; operation overrides same (in, name)
      const mergedParamsMap = new Map<string, Record<string, unknown>>();
      for (const candidate of [...pathParamsRaw, ...opParamsRaw]) {
        const resolved = resolveTopLevelRef(candidate, rawDoc);
        if (!resolved) continue;
        if (typeof resolved.name !== 'string' || typeof resolved.in !== 'string') continue;
        if (
          resolved.in !== 'path' &&
          resolved.in !== 'query' &&
          resolved.in !== 'header'
        ) {
          continue;
        }
        mergedParamsMap.set(`${resolved.in}:${resolved.name}`, resolved);
      }

      const bindings: HttpParamBinding[] = [];
      for (const param of mergedParamsMap.values()) {
        const paramIn = param.in as 'path' | 'query' | 'header';
        const resolvedSchema =
          param.schema !== undefined ? resolveRefsDeep(param.schema, rawDoc) : undefined;
        const baseSchema: Record<string, unknown> = isPlainObject(resolvedSchema)
          ? { ...resolvedSchema }
          : { type: 'string' };
        if (typeof param.description === 'string' && !baseSchema.description) {
          baseSchema.description = param.description;
        }
        bindings.push({
          name: param.name as string,
          in: paramIn,
          required: paramIn === 'path' ? true : param.required === true,
          schema: baseSchema,
        });
      }

      let hasBody = false;
      if (isPlainObject(operation.requestBody)) {
        const resolvedBody = resolveTopLevelRef(operation.requestBody, rawDoc);
        if (resolvedBody) {
          const bodySpec = pickRequestBodySchema(resolvedBody);
          if (bodySpec) {
            const resolvedBodySchema = resolveRefsDeep(bodySpec.schema, rawDoc);
            if (isPlainObject(resolvedBodySchema)) {
              hasBody = true;
              bindings.push({
                name: 'body',
                in: 'body',
                required: bodySpec.required,
                schema: resolvedBodySchema,
              });
            }
          }
        }
      }

      const toolName = allocateToolName(
        nsPrefix,
        typeof operation.operationId === 'string' ? operation.operationId : undefined,
        method,
        rawPath,
        usedNames,
      );

      const summary = typeof operation.summary === 'string' ? operation.summary.trim() : '';
      const desc = typeof operation.description === 'string' ? operation.description.trim() : '';
      const description =
        summary && desc && summary !== desc
          ? `${summary} — ${desc}`
          : summary || desc || `${method} ${rawPath}`;

      const tags = Array.isArray(operation.tags)
        ? [...new Set(operation.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0))]
        : [];

      tools.push({
        name: toolName,
        namespace,
        description,
        inputSchema: buildInputSchema(bindings),
        defaultPolicy: defaultPolicyForMethod(method, input.defaultWritePolicy),
        tags,
        httpBinding: {
          method,
          urlTemplate: joinUrlTemplate(baseUrl, rawPath),
          params: bindings,
          ...(hasBody ? { hasBody: true } : {}),
        },
      });
    }
  }

  return { baseUrl, tools };
}

function sanitizeParamSubschema(rawSchema: unknown): Record<string, unknown> {
  if (!isPlainObject(rawSchema)) {
    return { type: 'string' };
  }
  if (typeof rawSchema.required === 'boolean') {
    const { required: _omit, ...rest } = rawSchema;
    return rest;
  }
  return { ...rawSchema };
}

function extractManifestParamMap(
  raw: Record<string, unknown> | undefined,
  paramIn: 'query' | 'header',
): HttpParamBinding[] {
  if (!raw || !isPlainObject(raw)) return [];

  if (raw.type === 'object' && isPlainObject(raw.properties)) {
    const requiredSet = new Set(
      Array.isArray(raw.required)
        ? raw.required.filter((r): r is string => typeof r === 'string')
        : [],
    );
    return Object.entries(raw.properties).map(([name, schema]) => ({
      name,
      in: paramIn,
      required: requiredSet.has(name),
      schema: sanitizeParamSubschema(schema),
    }));
  }

  return Object.entries(raw).map(([name, schema]) => {
    const isRequired = isPlainObject(schema) && schema.required === true;
    return {
      name,
      in: paramIn,
      required: isRequired,
      schema: sanitizeParamSubschema(schema),
    };
  });
}

/**
 * Compiles a JSON endpoint manifest into normalized MCP tools.
 */
export function parseJsonManifest(input: {
  namespace: string;
  baseUrl: string;
  endpoints: ManifestEndpoint[];
  defaultWritePolicy?: ToolPolicy;
}): NormalizedTool[] {
  const namespace = input.namespace.trim();
  const nsPrefix = sanitizeNamespacePrefix(namespace);
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const usedNames = new Set<string>();

  return input.endpoints.map((ep) => {
    const method = ep.method.trim().toUpperCase();
    const path = ep.path.trim();
    const bindings: HttpParamBinding[] = [];

    // Path parameters from explicit pathParams map and any {placeholder} in path
    const declaredPathParams = new Set<string>();
    if (isPlainObject(ep.pathParams)) {
      for (const [name, schema] of Object.entries(ep.pathParams)) {
        declaredPathParams.add(name);
        bindings.push({
          name,
          in: 'path',
          required: true,
          schema: sanitizeParamSubschema(schema),
        });
      }
    }
    for (const match of path.matchAll(/\{([^}]+)\}/g)) {
      const paramName = match[1];
      if (!declaredPathParams.has(paramName)) {
        declaredPathParams.add(paramName);
        bindings.push({
          name: paramName,
          in: 'path',
          required: true,
          schema: { type: 'string' },
        });
      }
    }

    bindings.push(...extractManifestParamMap(ep.querySchema, 'query'));
    bindings.push(...extractManifestParamMap(ep.headers, 'header'));

    let hasBody = false;
    if (isPlainObject(ep.bodySchema)) {
      hasBody = true;
      const bodyRequired =
        Array.isArray(ep.bodySchema.required) && ep.bodySchema.required.length > 0;
      bindings.push({
        name: 'body',
        in: 'body',
        required: bodyRequired,
        schema: ep.bodySchema,
      });
    }

    const name = allocateToolName(nsPrefix, ep.name, method, path, usedNames);
    const tags = Array.isArray(ep.tags)
      ? [...new Set(ep.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0))]
      : [];

    return {
      name,
      namespace,
      description: ep.description?.trim() || `${method} ${path}`,
      inputSchema: buildInputSchema(bindings),
      defaultPolicy: ep.policy ?? defaultPolicyForMethod(method, input.defaultWritePolicy),
      tags,
      httpBinding: {
        method,
        urlTemplate: joinUrlTemplate(baseUrl, path),
        params: bindings,
        ...(hasBody ? { hasBody: true } : {}),
      },
    };
  });
}
