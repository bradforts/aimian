import { Ajv } from 'ajv';
import { describe, it, expect, vi } from 'vitest';
import { parseOpenApiSpec, parseJsonManifest } from '../../src/mcp/parser.js';
import { executeHttpTool } from '../../src/mcp/executor.js';

describe('API-to-MCP parser & HTTP executor', () => {
  it('parses OpenAPI 3.x YAML with local $ref, synthesizes missing operationId, and assigns GET=auto / POST=confirm', () => {
    const yamlSpec = `
openapi: 3.0.3
servers: [{ url: https://api.taskflow.example }]
components:
  schemas:
    CreateTask:
      type: object
      required: [title]
      properties:
        title: { type: string }
paths:
  /tasks/{id}:
    get:
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
  /tasks:
    post:
      operationId: createTask
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/CreateTask' }
`;
    const { baseUrl, tools } = parseOpenApiSpec({ namespace: 'taskflow', spec: yamlSpec });
    expect(baseUrl).toBe('https://api.taskflow.example');
    const getTool = tools.find((t) => t.httpBinding?.method === 'GET')!;
    const postTool = tools.find((t) => t.name === 'taskflow.createTask')!;
    expect(getTool.name).toMatch(/^taskflow\.get_tasks_id$/);
    expect(getTool.defaultPolicy).toBe('auto');
    expect(postTool.defaultPolicy).toBe('confirm');
    expect((postTool.inputSchema as any).properties.body.properties.title.type).toBe('string');
  });

  it('enforces strict namespace-scoped upstreamAuth and blocks redirects / huge responses', async () => {
    const [tool] = parseJsonManifest({
      namespace: 'crm',
      baseUrl: 'https://api.crm.example',
      endpoints: [
        {
          name: 'get_customer',
          description: 'Get',
          method: 'GET',
          path: '/customers/{id}',
          pathParams: { id: { type: 'string' } },
        },
      ],
    });
    const ssrf = {
      allowlistOrigins: [],
      domainAllowlist: [],
      domainDenylist: [],
      lookup: async () => ['93.184.216.34'],
    };

    // Missing crm token even though taskflow token is present -> MUST NOT leak taskflow token
    const missing = await executeHttpTool({
      tool,
      args: { id: 'c1' },
      authConfig: { type: 'forward_user_token' },
      upstreamAuth: { taskflow: { bearerToken: 'secret-taskflow-token' } },
      ssrf,
      fetchFn: vi.fn(),
    });
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe('missing_upstream_auth');

    // Redirect to internal IP blocked
    const redirectFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9000/admin' } }),
      );
    const redir = await executeHttpTool({
      tool,
      args: { id: 'c1' },
      authConfig: { type: 'forward_user_token' },
      upstreamAuth: { crm: { bearerToken: 'crm-tok' } },
      ssrf,
      fetchFn: redirectFetch,
    });
    expect(redir.ok).toBe(false);
    expect(redir.errorCode).toBe('ssrf_blocked');

    // Huge response truncated safely to maxOutputChars
    const bigFetch = vi.fn().mockResolvedValueOnce(new Response('x'.repeat(20_000), { status: 200 }));
    const big = await executeHttpTool({
      tool,
      args: { id: 'c1' },
      authConfig: { type: 'none' },
      ssrf,
      maxOutputChars: 8000,
      fetchFn: bigFetch,
    });
    expect(big.ok).toBe(true);
    expect(big.outputText.length).toBeLessThanOrEqual(8000);
  });

  it('handles cyclic $ref, path-level param overrides, duplicate name deduplication, and baseUrlOverride', () => {
    const spec = {
      openapi: '3.0.3',
      servers: [{ url: 'https://ignored.example/v1/' }],
      components: {
        schemas: {
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              child: { $ref: '#/components/schemas/Node' },
            },
          },
        },
        parameters: {
          IdParam: {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        },
      },
      paths: {
        '/nodes/{id}': {
          parameters: [{ $ref: '#/components/parameters/IdParam' }],
          get: {
            operationId: 'getNode',
            parameters: [
              { name: 'id', in: 'path', required: true, description: 'Overridden', schema: { type: 'integer' } },
              { name: 'depth', in: 'query', schema: { type: 'integer' } },
            ],
            tags: ['graph'],
          },
          delete: {
            operationId: 'getNode', // intentional duplicate operationId
            tags: ['graph'],
          },
        },
        '/nodes': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Node' },
                },
              },
            },
          },
        },
      },
    };

    const { baseUrl, tools } = parseOpenApiSpec({
      namespace: 'graph',
      spec,
      baseUrlOverride: 'https://override.example/api/',
      defaultWritePolicy: 'deny',
    });

    expect(baseUrl).toBe('https://override.example/api');
    expect(tools).toHaveLength(3);

    const getTool = tools.find((t) => t.name === 'graph.getNode')!;
    const delTool = tools.find((t) => t.name === 'graph.getNode_2')!;
    const postTool = tools.find((t) => t.name === 'graph.post_nodes')!;

    expect(getTool.defaultPolicy).toBe('auto');
    expect((getTool.inputSchema as any).properties.id.type).toBe('integer');
    expect((getTool.inputSchema as any).properties.depth.type).toBe('integer');

    expect(delTool.defaultPolicy).toBe('deny');
    expect(delTool.httpBinding?.urlTemplate).toBe('https://override.example/api/nodes/{id}');

    expect(postTool.defaultPolicy).toBe('deny');
    expect((postTool.inputSchema as any).properties.body.properties.label.type).toBe('string');
    expect((postTool.inputSchema as any).properties.body.properties.child).toBeDefined();
  });

  it('supports service_secret and forward_headers allowlist, binds path/query/header/body, and strips auth on cross-origin redirect', async () => {
    const tools = parseJsonManifest({
      namespace: 'billing',
      baseUrl: 'https://api.billing.example/v1',
      endpoints: [
        {
          name: 'update_invoice',
          description: 'Update invoice',
          method: 'PATCH',
          path: '/invoices/{invoiceId}',
          pathParams: { invoiceId: { type: 'string' } },
          querySchema: { dryRun: { type: 'boolean' } },
          headers: { 'X-Idempotency-Key': { type: 'string' } },
          bodySchema: {
            type: 'object',
            required: ['amount'],
            properties: { amount: { type: 'number' } },
          },
        },
        {
          name: 'list_invoices',
          method: 'GET',
          path: '/invoices',
        },
      ],
    });

    const patchTool = tools.find((t) => t.name === 'billing.update_invoice')!;
    const getTool = tools.find((t) => t.name === 'billing.list_invoices')!;
    expect(patchTool.defaultPolicy).toBe('confirm');
    expect(getTool.defaultPolicy).toBe('auto');

    const ssrf = {
      allowlistOrigins: [],
      domainAllowlist: [],
      domainDenylist: [],
      lookup: async () => ['93.184.216.34'],
    };

    // 1. service_secret with custom headerName
    const secretFetch = vi.fn().mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const secretRes = await executeHttpTool({
      tool: patchTool,
      args: {
        invoiceId: 'inv/1',
        dryRun: true,
        'X-Idempotency-Key': 'idem-1',
        body: { amount: 150 },
      },
      authConfig: { type: 'service_secret', headerName: 'X-Api-Key' },
      decryptedServiceSecret: 'svc-secret-123',
      ssrf,
      fetchFn: secretFetch,
    });
    expect(secretRes.ok).toBe(true);
    const [calledUrl, calledInit] = secretFetch.mock.calls[0];
    expect(calledUrl).toBe('https://api.billing.example/v1/invoices/inv%2F1?dryRun=true');
    const hdrs = new Headers(calledInit.headers);
    expect(hdrs.get('x-api-key')).toBe('svc-secret-123');
    expect(hdrs.get('x-idempotency-key')).toBe('idem-1');
    expect(JSON.parse(calledInit.body as string)).toEqual({ amount: 150 });

    // 2. forward_headers only forwards allowlisted headers (case-insensitive)
    const fwdFetch = vi.fn().mockResolvedValueOnce(new Response('[]', { status: 200 }));
    const fwdRes = await executeHttpTool({
      tool: getTool,
      args: {},
      authConfig: { type: 'forward_headers', allowedHeaders: ['X-Tenant-Id'] },
      upstreamAuth: {
        billing: { headers: { 'x-tenant-id': 't-42', 'X-Evil-Header': 'nope' } },
      },
      ssrf,
      fetchFn: fwdFetch,
    });
    expect(fwdRes.ok).toBe(true);
    const fwdHeaders = new Headers(fwdFetch.mock.calls[0][1].headers);
    expect(fwdHeaders.get('x-tenant-id')).toBe('t-42');
    expect(fwdHeaders.get('x-evil-header')).toBeNull();

    // 3. Cross-origin redirect to allowed public host strips Authorization header
    const crossOriginFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://cdn.other.example/data.json' } }),
      )
      .mockResolvedValueOnce(new Response('{"from":"cdn"}', { status: 200 }));
    const crossRes = await executeHttpTool({
      tool: getTool,
      args: {},
      authConfig: { type: 'forward_user_token' },
      upstreamAuth: { billing: { bearerToken: 'user-secret-tok' } },
      ssrf,
      fetchFn: crossOriginFetch,
    });
    expect(crossRes.ok).toBe(true);
    expect(crossRes.outputText).toBe('{"from":"cdn"}');
    const secondHeaders = new Headers(crossOriginFetch.mock.calls[1][1].headers);
    expect(secondHeaders.get('authorization')).toBeNull();
  });

  it('retries GET once on 5xx/network error, does not retry POST, caps stream bytes, and redacts secrets in errors', async () => {
    const [getTool, postTool] = parseJsonManifest({
      namespace: 'jobs',
      baseUrl: 'https://api.jobs.example',
      endpoints: [
        { name: 'get_job', method: 'GET', path: '/jobs' },
        { name: 'create_job', method: 'POST', path: '/jobs' },
      ],
    });
    const ssrf = {
      allowlistOrigins: [],
      domainAllowlist: [],
      domainDenylist: [],
      lookup: async () => ['93.184.216.34'],
    };

    // GET retries once on 503 then succeeds
    const getRetryFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"jobs":[]}', { status: 200 }));
    const getRes = await executeHttpTool({
      tool: getTool,
      args: {},
      authConfig: { type: 'none' },
      ssrf,
      fetchFn: getRetryFetch,
    });
    expect(getRes.ok).toBe(true);
    expect(getRetryFetch).toHaveBeenCalledTimes(2);

    // POST does NOT retry on 500
    const postNoRetryFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('server error', { status: 500 }));
    const postRes = await executeHttpTool({
      tool: postTool,
      args: {},
      authConfig: { type: 'none' },
      ssrf,
      fetchFn: postNoRetryFetch,
    });
    expect(postRes.ok).toBe(false);
    expect(postRes.errorCode).toBe('http_error');
    expect(postRes.statusCode).toBe(500);
    expect(postNoRetryFetch).toHaveBeenCalledTimes(1);

    // Secret redaction when fetch throws an error mentioning the token
    const leakingFetch = vi
      .fn()
      .mockRejectedValue(new Error('Upstream rejected Bearer super-secret-xyz-999'));
    const errRes = await executeHttpTool({
      tool: postTool,
      args: {},
      authConfig: { type: 'forward_user_token' },
      upstreamAuth: { jobs: { bearerToken: 'super-secret-xyz-999' } },
      ssrf,
      fetchFn: leakingFetch,
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.errorCode).toBe('network_error');
    expect(errRes.outputText).not.toContain('super-secret-xyz-999');
    expect(errRes.outputText).toContain('***');

    // maxResponseBytes caps stream read before exceeding memory
    let chunksRead = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead += 1;
        controller.enqueue(new Uint8Array(1024).fill(97)); // 'a' x 1024
        if (chunksRead >= 500) {
          controller.close();
        }
      },
    });
    const streamFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(hugeStream, { status: 200 }));
    const cappedRes = await executeHttpTool({
      tool: getTool,
      args: {},
      authConfig: { type: 'none' },
      ssrf,
      maxResponseBytes: 4096,
      maxOutputChars: 8000,
      fetchFn: streamFetch,
    });
    expect(cappedRes.ok).toBe(true);
    expect(cappedRes.truncated).toBe(true);
    expect(chunksRead).toBeLessThan(20);
    expect(cappedRes.outputText.length).toBeLessThanOrEqual(4096 + 64);
  });

  it('strips boolean required from manifest param subschemas, ignores unused OpenAPI $refs, and rejects CRLF forward_headers + dot-segment path traversal', async () => {
    // 1. Manifest boolean `required` stripped so Ajv compiles cleanly
    const [manifestTool] = parseJsonManifest({
      namespace: 'orders',
      baseUrl: 'https://api.orders.example',
      endpoints: [
        {
          name: 'get_order',
          method: 'GET',
          path: '/orders/{id}',
          pathParams: { id: { type: 'string', required: true } },
          querySchema: { includeItems: { type: 'boolean', required: true } },
          headers: { 'X-Trace': { type: 'string', required: false } },
        },
      ],
    });
    expect((manifestTool.inputSchema as any).properties.id.required).toBeUndefined();
    expect((manifestTool.inputSchema as any).properties.includeItems.required).toBeUndefined();
    expect((manifestTool.inputSchema as any).properties['X-Trace'].required).toBeUndefined();
    expect((manifestTool.inputSchema as any).required).toEqual(['id', 'includeItems']);

    const ajv = new Ajv({ allErrors: true, strict: false });
    const validate = ajv.compile(manifestTool.inputSchema);
    expect(validate({ id: 'ord_1', includeItems: true })).toBe(true);

    // 2. OpenAPI unused responses / callbacks / examples $ref ignored while pathItem/parameters/requestBody resolve
    const openApiWithExternalUnusedRefs = {
      openapi: '3.0.3',
      servers: [{ url: 'https://api.items.example' }],
      components: {
        pathItems: {
          ItemsPath: {
            parameters: [{ $ref: '#/components/parameters/OrgParam' }],
            post: {
              operationId: 'createItem',
              requestBody: { $ref: '#/components/requestBodies/ItemBody' },
              callbacks: {
                onEvent: { '{$request.body#/cbUrl}': { $ref: './external-callback.yaml#/Cb' } },
              },
              responses: {
                '200': { $ref: './external-errors.yaml#/OkResponse' },
              },
            },
          },
        },
        parameters: {
          OrgParam: {
            name: 'org',
            in: 'query',
            required: true,
            schema: { type: 'string' },
            examples: { sample: { $ref: './external-ex.yaml#/OrgEx' } },
          },
        },
        requestBodies: {
          ItemBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { name: { type: 'string' } } },
                examples: { sample: { $ref: './external-ex.yaml#/BodyEx' } },
              },
            },
          },
        },
      },
      paths: {
        '/items': { $ref: '#/components/pathItems/ItemsPath' },
      },
    };
    const parsed = parseOpenApiSpec({ namespace: 'items', spec: openApiWithExternalUnusedRefs });
    expect(parsed.tools).toHaveLength(1);
    expect(parsed.tools[0]!.name).toBe('items.createItem');
    expect((parsed.tools[0]!.inputSchema as any).properties.org.type).toBe('string');
    expect((parsed.tools[0]!.inputSchema as any).properties.body.properties.name.type).toBe('string');

    // 3. executeHttpTool catches CRLF in forward_headers and rejects '.' / '..' path params
    const ssrf = {
      allowlistOrigins: [],
      domainAllowlist: [],
      domainDenylist: [],
      lookup: async () => ['93.184.216.34'],
    };
    const fetchSpy = vi.fn();

    const crlfRes = await executeHttpTool({
      tool: manifestTool,
      args: { id: 'ord_1', includeItems: true },
      authConfig: { type: 'forward_headers', allowedHeaders: ['X-Auth'] },
      upstreamAuth: { orders: { headers: { 'X-Auth': 'val\r\nX-Evil: injected' } } },
      ssrf,
      fetchFn: fetchSpy,
    });
    expect(crlfRes.ok).toBe(false);
    expect(crlfRes.errorCode).toBe('invalid_args');
    expect(fetchSpy).not.toHaveBeenCalled();

    for (const badSegment of ['.', '..']) {
      const travRes = await executeHttpTool({
        tool: manifestTool,
        args: { id: badSegment, includeItems: true },
        authConfig: { type: 'none' },
        ssrf,
        fetchFn: fetchSpy,
      });
      expect(travRes.ok).toBe(false);
      expect(travRes.errorCode).toBe('invalid_args');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
