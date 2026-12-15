import { callerHeaders } from './caller.js';
import { describeRefusal } from './refusal.js';
import { injectsConnectionKey } from './validate.js';
import { checkPassthroughAccess, IDENTITY_HEADERS, AccessDeniedError, writeMethodOfAction, WRITE_CONFIRMATION_HINT } from './access-gate.js';
import { getAccessControlFromAllSources, getConnectUserId } from './config.js';
import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type {
  Connection,
  ConnectionRef,
  ConnectionsResponse,
  Platform,
  PlatformsResponse,
  AvailableAction,
  ActionDetails,
  ExecuteActionArgs,
  ExecutePassthroughResponse,
  SanitizedRequestConfig,
  ApiResponseWithMeta,
  WhoAmIResponse,
  FindIntent,
  FoundActions,
  KeyAccessDocument,
  AccessControlSettings,
  ViewerAccessLevel,
  RelayFormField,
  ReachableConnection,
  ConnectUser,
} from './types.js';

export class ApiError extends Error {
  constructor(public status: number, message: string, public retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * True if a `Content-Type` names a textual format that should be rendered as a
 * string, not treated as binary. Covers `text/*` plus the common textual
 * `application/*` types (JSON, XML, JS, form-encoded, YAML, and `+json`/`+xml`
 * structured-suffix variants), ignoring any `; charset=…` parameter. See #163.
 */
export function isTextualContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase().split(';')[0].trim();
  if (ct.startsWith('text/')) return true;
  if (ct.endsWith('+json') || ct.endsWith('+xml')) return true;
  return [
    'application/json',
    'application/xml',
    'application/javascript',
    'application/ecmascript',
    'application/x-www-form-urlencoded',
    'application/yaml',
    'application/x-yaml',
    'application/csv',
  ].includes(ct);
}

/**
 * Heuristic: does a UTF-8-decoded body look like human-readable text rather than
 * binary? The API proxy mislabels text endpoints as `application/octet-stream`
 * (#163), so when the content-type is unhelpful we sniff the decoded string. A
 * NUL byte or a U+FFFD replacement char (invalid UTF-8) means binary; otherwise
 * we allow a small fraction of control characters (some text legitimately
 * contains the odd control byte) before calling it binary.
 */
export function looksLikeText(s: string): boolean {
  if (s.length === 0) return true;
  if (s.includes('\u0000') || s.includes('\uFFFD')) return false;
  let control = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // Allow tab (0x09), LF (0x0a), CR (0x0d), and (rarely) other whitespace;
    // count the remaining C0 control chars as binary signal.
    if ((c < 0x09 || (c > 0x0d && c < 0x20)) || c === 0x7f) control++;
  }
  return control / s.length < 0.05;
}

/** Parse a Retry-After header value (either delta-seconds or HTTP-date). */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = parseInt(value, 10);
  if (!isNaN(seconds)) return seconds;
  const dateMs = Date.parse(value);
  if (!isNaN(dateMs)) {
    const delta = Math.ceil((dateMs - Date.now()) / 1000);
    return delta > 0 ? delta : 0;
  }
  return undefined;
}

/** Follow ordinary API redirects without sending credentials to another origin. */
async function fetchApi(url: string, init: RequestInit): Promise<Response> {
  let currentUrl = url;
  let request = { ...init, redirect: 'manual' as const };
  for (let redirects = 0; ; redirects++) {
    // The same signal is carried through same-origin redirects. A cancellation
    // during response cleanup must not dispatch the next request.
    request.signal?.throwIfAborted();
    const response = await fetch(currentUrl, request);
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      await response.body?.cancel();
      throw new ApiError(response.status, 'Invalid API redirect URL');
    }
    if (nextUrl.username || nextUrl.password || nextUrl.origin !== new URL(currentUrl).origin) {
      await response.body?.cancel();
      // Name the origin only: a redirect's path and query can carry tokens.
      const target = nextUrl.origin === 'null' ? nextUrl.protocol : nextUrl.origin;
      throw new ApiError(response.status, `Refusing cross-origin or credentialed API redirect to ${target}`);
    }
    // Native fetch follows 20 redirects and fails on the 21st.
    if (redirects >= 20) {
      await response.body?.cancel();
      throw new ApiError(response.status, 'Too many API redirects');
    }
    const method = (request.method ?? 'GET').toUpperCase();
    if ((response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && method === 'POST')) {
      const headers = new Headers(request.headers);
      for (const name of ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']) {
        headers.delete(name);
      }
      request = { ...request, method: 'GET', body: undefined, headers };
    }
    await response.body?.cancel();
    currentUrl = nextUrl.href;
  }
}

/** A skill stored in a One account (personal, organization or project). */
export interface AiSkill {
  id: string;
  name: string;
  description: string;
  content: string;
  version: string;
  updatedAt: string;
  active: boolean;
  latestPublishedVersionId: string | null;
  organizationId: string | null;
  projectId: string | null;
  tags?: string[];
  argumentHint?: string | null;
  allowedTools?: unknown;
  model?: string | null;
  context?: string | null;
  agent?: string | null;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
}

/** One published, immutable version of an account skill. */
export interface AiSkillVersion extends Omit<AiSkill, 'id' | 'version' | 'updatedAt' | 'active' | 'latestPublishedVersionId' | 'organizationId' | 'projectId'> {
  id: string;
  aiSkillId: string;
  versionNumber: number;
  publishedAt: string;
  yankedAt?: string | null;
}

export class OneApi {
  private apiBase: string;

  /**
   * The local access settings every passthrough call is checked against.
   * Read from config and `.onerc` at call time unless a caller supplies them.
   */
  private accessSettings?: AccessControlSettings;
  /**
   * Set by commands that run writes an agent did not spell out one by one
   * (flows): when true, a request that writes is refused unless the user
   * confirmed writes with --confirm-write. See WRITE_CONFIRMATION_HINT.
   */
  requireWriteConfirmation = false;

  /**
   * The Connect user the key acts for, sent on every request beside it. Read
   * from `ONE_CONNECT_USER_ID` unless a caller supplies it; `null` for an
   * ordinary key.
   */
  private connectUser: ConnectUser | null;

  constructor(
    private apiKey: string,
    apiBase?: string,
    accessSettings?: AccessControlSettings,
    connectUser: string | null = getConnectUserId()
  ) {
    this.accessSettings = accessSettings;
    this.apiBase = apiBase ?? 'https://api.withone.ai/v1';
    this.connectUser = connectUser ? parseConnectUser(connectUser) : null;
  }

  /** The `cu_…` id the key acts for, or `null` for an ordinary key. */
  get connectUserId(): string | null {
    return this.connectUser?.id ?? null;
  }

  /**
   * The key, and the Connect user it acts for when there is one. One reads a
   * grant's tenant from the space headers, and a call naming none runs in the
   * user's personal space.
   */
  private credentialHeaders(): Record<string, string> {
    if (!this.connectUser) return { 'x-one-secret': this.apiKey };
    const { id, organizationId, projectId } = this.connectUser;
    return {
      'x-one-secret': this.apiKey,
      'x-one-connect-user-id': id,
      ...(organizationId && { 'x-one-organization-id': organizationId }),
      ...(projectId && { 'x-one-project-id': projectId }),
    };
  }

  /**
   * The error for a refused call, in words rather than One's raw JSON: one
   * sentence per Connect refusal when the key acts for a user (revoked,
   * paused, bad key, outside the grant), else One's own message with its
   * reference. See refusal.ts.
   */
  private apiError(status: number, text: string, retryAfterSeconds?: number): ApiError {
    return new ApiError(status, describeRefusal(status, text, this.connectUser?.id ?? null), retryAfterSeconds);
  }

  private async request<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.requestFull<T>({ path, signal });
  }

  private async requestFull<T>(opts: {
    path: string;
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    queryParams?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<T> {
    let url = `${this.apiBase}${opts.path}`;
    if (opts.queryParams && Object.keys(opts.queryParams).length > 0) {
      const params = new URLSearchParams(opts.queryParams);
      url += `?${params.toString()}`;
    }

    const headers: Record<string, string> = {
      ...this.credentialHeaders(),
      'Content-Type': 'application/json',
      ...opts.headers,
    };

    const fetchOpts: RequestInit = {
      method: opts.method || 'GET',
      headers,
      signal: opts.signal,
    };

    if (opts.body !== undefined) {
      fetchOpts.body = JSON.stringify(opts.body);
    }

    const response = await fetchApi(url, fetchOpts);

    if (!response.ok) {
      const text = await response.text();
      throw this.apiError(response.status, text);
    }

    const text = await response.text();
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  /**
   * The calling key's own access, as One enforces it: `GET /v1/access/me`.
   * Resolves `null` for a key with no restrictions. Throws `ApiError` when the
   * API does not answer it (for example an older backend without the route).
   */
  async getOwnAccess(): Promise<KeyAccessDocument | null> {
    const body = await this.request<KeyAccessDocument | null | Record<string, never>>('/access/me');
    if (body === null) return null;
    if (typeof body !== 'object' || !('rules' in body || 'methods' in body)) {
      throw new ApiError(502, 'Unexpected answer from /access/me');
    }
    const doc = body as KeyAccessDocument;
    return { methods: doc.methods ?? null, rules: doc.rules ?? null };
  }

  async whoami(): Promise<WhoAmIResponse> {
    return this.request<WhoAmIResponse>('/users/whoami');
  }

  async validateApiKey(): Promise<WhoAmIResponse | false> {
    try {
      return await this.whoami();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return false;
      }
      throw error;
    }
  }

  /**
   * The connections a Connect grant reaches, each with the access it confers
   * (`GET /v1/connections/reachable`, the route a grant may list).
   */
  async listReachable(signal?: AbortSignal): Promise<ReachableConnection[]> {
    const reachable: ReachableConnection[] = [];
    let page = 1;
    let totalPages = 1;

    do {
      const response = await this.request<{ rows?: ReachableConnection[]; pages?: number }>(
        `/connections/reachable?page=${page}&limit=100`,
        signal
      );
      reachable.push(...(response.rows || []));
      totalPages = response.pages || 1;
      page++;
    } while (page <= totalPages);

    return reachable;
  }

  async listConnections(signal?: AbortSignal): Promise<Connection[]> {
    if (this.connectUserId) return (await this.listReachable(signal)).map(asConnection);

    const allConnections: Connection[] = [];
    let page = 1;
    let totalPages = 1;

    do {
      const response = await this.request<ConnectionsResponse>(`/vault/connections?page=${page}&limit=100`, signal);
      allConnections.push(...(response.rows || []));
      totalPages = response.pages || 1;
      page++;
    } while (page <= totalPages);

    return allConnections;
  }

  /**
   * The person's own level on each connection key (`GET /v1/connections`, the
   * route that carries `viewerAccessLevel`). Empty from an older backend that
   * sends none.
   */
  async listViewerLevels(): Promise<Map<string, ViewerAccessLevel>> {
    const levels = new Map<string, ViewerAccessLevel>();
    let page = 1;
    let totalPages = 1;

    do {
      const response = await this.request<{ rows?: { key: string; viewerAccessLevel?: ViewerAccessLevel }[]; pages?: number }>(
        `/connections?page=${page}&limit=100`
      );
      for (const row of response.rows || []) {
        if (row.viewerAccessLevel) levels.set(row.key, row.viewerAccessLevel);
      }
      totalPages = response.pages || 1;
      page++;
    } while (page <= totalPages);

    return levels;
  }

  async deleteConnection(id: string): Promise<void> {
    await this.requestFull({ path: `/vault/connections/${id}`, method: 'DELETE' });
  }

  /**
   * Set the tag set on a connection (replaces existing tags). Backs
   * `one add <platform> --tag <name>`, which tags a connection right after
   * the OAuth flow creates it so sync/flow profiles can reference it via
   * `connection: { platform, tag }` when several connections share a platform.
   * Maps to `PATCH /v1/vault/connections/{id}` (UpdateConnection { tags }).
   */
  async updateConnectionTags(id: string, tags: string[]): Promise<void> {
    await this.requestFull({ path: `/vault/connections/${id}`, method: 'PATCH', body: { tags } });
  }

  /**
   * Resolve a late-bound `ConnectionRef` to a current `Connection`. Pass
   * `cache` (a pre-fetched connection list) when resolving many refs in a
   * loop, so each resolve doesn't repeat the listConnections round-trip.
   *
   * Errors are deliberately verbose: a sync profile or flow that fails to
   * resolve a connection should surface *why* (no match / wrong tag /
   * ambiguous) so the agent can fix the ref without trial and error.
   */
  async resolveConnection(
    ref: ConnectionRef,
    cache?: Connection[]
  ): Promise<Connection> {
    const all = cache ?? await this.listConnections();
    const platformLower = ref.platform.toLowerCase();
    const candidates = all.filter(c => c.platform.toLowerCase() === platformLower);

    if (candidates.length === 0) {
      throw new Error(
        `No connection found for platform "${ref.platform}". ` +
        `Run 'one add ${ref.platform}' to connect.`
      );
    }

    let matches = candidates;
    if (ref.tag) {
      matches = candidates.filter(c => c.tags?.includes(ref.tag!));
      if (matches.length === 0) {
        const availableTags = candidates.flatMap(c => c.tags ?? []);
        throw new Error(
          `No "${ref.platform}" connection has tag "${ref.tag}". ` +
          `Available tags: ${availableTags.length > 0 ? availableTags.join(', ') : '(none)'}.`
        );
      }
    }

    if (matches.length > 1) {
      const tagList = matches
        .map(c => (c.tags?.length ? c.tags.join(',') : '(no tag)'))
        .join('; ');
      throw new Error(
        `Multiple "${ref.platform}" connections found (tags: ${tagList}). ` +
        `Add a "tag" field to the connection ref to disambiguate.`
      );
    }

    return matches[0];
  }

  async listPlatforms(): Promise<Platform[]> {
    const allPlatforms: Platform[] = [];
    let page = 1;
    let totalPages = 1;

    do {
      const response = await this.request<PlatformsResponse>(`/available-connectors?page=${page}&limit=100`);
      allPlatforms.push(...(response.rows || []));
      totalPages = response.pages || 1;
      page++;
    } while (page <= totalPages);

    return allPlatforms;
  }

  async listAvailableActions(platform: string, limit = 500): Promise<AvailableAction[]> {
    const response = await this.request<{ rows: AvailableAction[] }>(`/available-actions/${platform}?limit=${limit}`);
    return response.rows || [];
  }

  async searchActions(
    platform: string,
    query: string,
    agentType?: 'execute' | 'knowledge'
  ): Promise<AvailableAction[]> {
    const isKnowledgeAgent = agentType === 'knowledge';
    const queryParams: Record<string, string> = {
      query,
      limit: '5',
    };
    if (isKnowledgeAgent) {
      queryParams.knowledgeAgent = 'true';
    } else {
      queryParams.executeAgent = 'true';
    }

    const response = await this.requestFull<AvailableAction[]>({
      path: `/available-actions/search/${platform}`,
      queryParams,
    });
    return response || [];
  }

  /**
   * The action for each intent, across platforms, in one call: search plus
   * One's decision model, which picks among the candidates. Core caps a call
   * at 10 intents and refuses more with a 400 naming the cap. `aiModel` is the
   * model the agent says it is running as, sent beside the CLI and harness.
   */
  async findActions(
    requests: FindIntent[],
    task: string | undefined,
    knowledgeAgent: boolean,
    aiModel?: string
  ): Promise<FoundActions[]> {
    const response = await this.requestFull<FoundActions[]>({
      path: '/available-actions/find',
      method: 'POST',
      body: { requests, ...(task ? { task } : {}), knowledgeAgent },
      // Who asked, for the record of what agents ask a find.
      headers: callerHeaders(process.env, aiModel),
    });
    return Array.isArray(response) ? response : [];
  }

  async getActionDetails(actionId: string, signal?: AbortSignal): Promise<ActionDetails> {
    const response = await this.requestFull<{ rows: ActionDetails[] }>({
      path: '/knowledge',
      queryParams: { _id: actionId },
      signal,
    });

    const actions = response?.rows || [];
    if (actions.length === 0) {
      throw new ApiError(404, `Action with ID ${actionId} not found`);
    }

    return actions[0];
  }

  private async requestWithMeta<T>(opts: {
    path: string;
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    queryParams?: Record<string, string>;
    ifNoneMatch?: string;
    signal?: AbortSignal;
  }): Promise<ApiResponseWithMeta<T>> {
    let url = `${this.apiBase}${opts.path}`;
    if (opts.queryParams && Object.keys(opts.queryParams).length > 0) {
      const params = new URLSearchParams(opts.queryParams);
      url += `?${params.toString()}`;
    }

    const headers: Record<string, string> = {
      ...this.credentialHeaders(),
      'Content-Type': 'application/json',
      ...opts.headers,
    };

    if (opts.ifNoneMatch) {
      headers['If-None-Match'] = opts.ifNoneMatch;
    }

    const fetchOpts: RequestInit = {
      method: opts.method || 'GET',
      headers,
      signal: opts.signal,
    };

    if (opts.body !== undefined) {
      fetchOpts.body = JSON.stringify(opts.body);
    }

    const response = await fetchApi(url, fetchOpts);

    if (response.status === 304) {
      return { data: null as T, etag: opts.ifNoneMatch ?? null, status: 304 };
    }

    if (!response.ok) {
      const text = await response.text();
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
      throw this.apiError(response.status, text, retryAfter);
    }

    const etag = response.headers.get('etag') ?? null;
    const text = await response.text();
    const data = text ? (JSON.parse(text) as T) : ({} as T);
    return { data, etag, status: response.status };
  }

  /**
   * Full action details (method, path, tags, ioSchema, knowledge) with ETag
   * support. This is what the knowledge cache stores: caching the complete
   * object lets `actions execute` reuse it and skip its preflight round trip.
   */
  async getActionDetailsWithMeta(
    actionId: string,
    ifNoneMatch?: string,
    signal?: AbortSignal,
  ): Promise<ApiResponseWithMeta<ActionDetails>> {
    const result = await this.requestWithMeta<{ rows: ActionDetails[] }>({
      path: '/knowledge',
      queryParams: { _id: actionId },
      ifNoneMatch,
      signal,
    });

    if (result.status === 304) {
      return { data: null as unknown as ActionDetails, etag: result.etag, status: 304 };
    }

    const actions = result.data?.rows || [];
    if (actions.length === 0) {
      throw new ApiError(404, `Action with ID ${actionId} not found`);
    }

    return { data: actions[0], etag: result.etag, status: result.status };
  }

  async executePassthroughRequest(
    args: ExecuteActionArgs,
    preloadedAction?: ActionDetails
  ): Promise<ExecutePassthroughResponse> {
    const action = preloadedAction ?? await this.getActionDetails(args.actionId, args.signal);

    const method = action.method;
    const contentType = args.isFormData
      ? 'multipart/form-data'
      : args.isFormUrlEncoded
        ? 'application/x-www-form-urlencoded'
        : 'application/json';

    // The local access settings, checked here so no path to a connected app
    // can skip them (see access-gate.ts).
    checkPassthroughAccess(this.accessSettings ?? getAccessControlFromAllSources(), {
      actionId: action._id,
      connectionKey: args.connectionKey,
      method,
      headers: args.headers,
    });

    if (this.requireWriteConfirmation && !args.dryRun) {
      const writeMethod = writeMethodOfAction(action, args.headers);
      if (writeMethod) {
        throw new AccessDeniedError(
          `${writeMethod} action "${action.title ?? action._id}" needs --confirm-write in agent mode. ${WRITE_CONFIRMATION_HINT}`
        );
      }
    }

    const requestHeaders: Record<string, string> = {
      'Content-Type': contentType,
      Accept: 'application/json, text/event-stream, */*',
      // Who is calling, for the Logs page. Before the caller's own headers so
      // an explicit --headers value still wins.
      ...callerHeaders(),
      ...args.headers,
    };
    // The identity One executes is always the one the gate approved. The gate
    // already refuses caller copies; this keeps the invariant local.
    for (const name of Object.keys(requestHeaders)) {
      if (IDENTITY_HEADERS.includes(name.toLowerCase())) delete requestHeaders[name];
    }
    Object.assign(requestHeaders, this.credentialHeaders());
    requestHeaders['x-one-connection-key'] = args.connectionKey;
    requestHeaders['x-one-action-id'] = action._id;

    const finalActionPath = args.pathVariables
      ? replacePathVariables(action.path, args.pathVariables)
      : action.path;

    const normalizedPath = finalActionPath.startsWith('/') ? finalActionPath : `/${finalActionPath}`;
    const passthroughBase = `${this.apiBase.replace('/v1', '')}/v1/passthrough`;
    const url = `${passthroughBase}${normalizedPath}`;
    assertUnderPassthrough(passthroughBase, url);

    // Composed actions read the connection key from the body; the input
    // check counts this key (injectsConnectionKey), so it never asks for it.
    let requestData = args.data;
    if (injectsConnectionKey(action)) {
      requestData = {
        ...args.data,
        connectionKey: args.connectionKey,
      };
    }

    let queryString = '';
    if (args.queryParams && Object.keys(args.queryParams).length > 0) {
      const entries: [string, string][] = [];
      for (const [k, v] of Object.entries(args.queryParams)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            entries.push([k, String(item)]);
          }
        } else {
          entries.push([k, String(v)]);
        }
      }
      const params = new URLSearchParams(entries);
      queryString = `?${params.toString()}`;
    }

    const fullUrl = `${url}${queryString}`;

    const fetchOpts: RequestInit = {
      method,
      headers: requestHeaders,
      signal: args.signal,
    };

    if (method?.toLowerCase() !== 'get' && requestData !== undefined) {
      if (args.isFormUrlEncoded) {
        const params = new URLSearchParams();
        if (requestData && typeof requestData === 'object' && !Array.isArray(requestData)) {
          Object.entries(requestData).forEach(([key, value]) => {
            if (typeof value === 'object') {
              params.append(key, JSON.stringify(value));
            } else {
              params.append(key, String(value));
            }
          });
        }
        fetchOpts.body = params.toString();
      } else if (args.isFormData) {
        // For form-data in Node.js with fetch, build manually
        const boundary = `----FormBoundary${Date.now()}`;
        requestHeaders['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
        let body = '';
        if (requestData && typeof requestData === 'object' && !Array.isArray(requestData)) {
          Object.entries(requestData).forEach(([key, value]) => {
            body += `--${boundary}\r\n`;
            body += `Content-Disposition: form-data; name="${key}"\r\n\r\n`;
            body += typeof value === 'object' ? JSON.stringify(value) : String(value);
            body += '\r\n';
          });
        }
        body += `--${boundary}--\r\n`;
        fetchOpts.body = body;
        fetchOpts.headers = requestHeaders;
      } else {
        fetchOpts.body = JSON.stringify(requestData);
      }
    }

    const sanitizedConfig: SanitizedRequestConfig = {
      url: fullUrl,
      method,
      headers: {
        ...requestHeaders,
        'x-one-secret': '***REDACTED***',
      },
      params: args.queryParams ? Object.fromEntries(
        Object.entries(args.queryParams).map(([k, v]) => [k, String(v)])
      ) : undefined,
      data: requestData,
    };

    if (args.dryRun) {
      return {
        requestConfig: sanitizedConfig,
        responseData: null,
      };
    }

    args.signal?.throwIfAborted();
    const response = await fetchApi(fullUrl, fetchOpts);

    if (!response.ok) {
      const text = await response.text();
      throw this.apiError(response.status, text);
    }

    const responseContentType = response.headers.get('content-type') || '';

    // Textual content-type (text/*, application/json|xml|…) or none: read as
    // text, parse JSON when possible, otherwise return the raw text instead of
    // crashing on JSON.parse — e.g. text/plain, text/html, CSV, XML. (#163)
    if (isTextualContentType(responseContentType) || !responseContentType) {
      const responseText = await response.text();
      if (!responseText) return { requestConfig: sanitizedConfig, responseData: {} };
      try {
        return { requestConfig: sanitizedConfig, responseData: JSON.parse(responseText) };
      } catch {
        return {
          requestConfig: sanitizedConfig,
          responseData: { text: responseText, contentType: responseContentType || 'text/plain' },
        };
      }
    }

    // Non-textual content-type (e.g. application/octet-stream — which the proxy
    // also uses for JSON responses AND for mislabeled text endpoints, #163).
    // With --output: stream to disk (memory-safe for large binary files).
    if (args.output) {
      const outputPath = resolve(args.output);
      const body = response.body;
      if (!body) {
        throw new ApiError(0, 'Response body is null — cannot save to file');
      }
      const nodeReadable = Readable.fromWeb(body as any);
      await pipeline(nodeReadable, createWriteStream(outputPath));
      const contentLength = response.headers.get('content-length');
      const size = contentLength ? parseInt(contentLength, 10) : undefined;
      return {
        requestConfig: sanitizedConfig,
        responseData: { saved: true, path: outputPath, size, contentType: responseContentType },
      };
    }

    // Without --output: try JSON parse (the proxy often sends JSON as
    // octet-stream); then sniff — a printable body is a text endpoint the proxy
    // mislabeled, so return it as text (#163); only genuine bytes become the
    // binary stub.
    const responseText = await response.text();
    try {
      const responseData = responseText ? JSON.parse(responseText) : {};
      return { requestConfig: sanitizedConfig, responseData };
    } catch {
      if (looksLikeText(responseText)) {
        return {
          requestConfig: sanitizedConfig,
          responseData: { text: responseText, contentType: responseContentType },
        };
      }
      const contentLength = response.headers.get('content-length');
      const size = contentLength ? parseInt(contentLength, 10) : responseText.length;
      return {
        requestConfig: sanitizedConfig,
        responseData: {
          binary: true,
          size,
          contentType: responseContentType,
          message: 'Binary response received. Use --output <path> to save to a file.',
        },
      };
    }
  }

  /** Every action on a platform, page by page, following the server's `pages`. */
  async listAllAvailableActions(platform: string): Promise<AvailableAction[]> {
    const all: AvailableAction[] = [];
    let page = 1;
    let totalPages = 1;
    do {
      const response = await this.requestFull<{ rows?: AvailableAction[]; pages?: number }>({
        path: `/available-actions/${encodeURIComponent(platform)}`,
        queryParams: { page: String(page), limit: '100' },
      });
      all.push(...(response.rows || []));
      totalPages = response.pages || 1;
      page++;
    } while (page <= totalPages);
    return all;
  }

  // Account skills (`one skills pull|sync|push`). `base` is the space's
  // collection path from account-skills.ts: /ai-skills for a personal key,
  // /ai-skills/organizations/<org> for an org key, and .../projects/<project>
  // for a project key. A key reaches only its own space.

  async listAiSkills(base: string): Promise<AiSkill[]> {
    const all: AiSkill[] = [];
    for (let page = 1; ; page++) {
      const res = await this.requestFull<{ rows: AiSkill[]; pages: number }>({
        path: base,
        queryParams: { page: String(page), limit: '150' },
      });
      all.push(...(res.rows ?? []));
      if (page >= (res.pages ?? 1) || !res.rows?.length) return all;
    }
  }

  /** Published versions of a skill, newest first as One returns them. */
  async listAiSkillVersions(base: string, id: string): Promise<AiSkillVersion[]> {
    const all: AiSkillVersion[] = [];
    for (let page = 1; ; page++) {
      const res = await this.requestFull<{ rows: AiSkillVersion[]; pages: number }>({
        path: `${base}/${encodeURIComponent(id)}/versions`,
        queryParams: { page: String(page), limit: '150' },
      });
      all.push(...(res.rows ?? []));
      if (page >= (res.pages ?? 1) || !res.rows?.length) return all;
    }
  }

  async createAiSkill(base: string, body: Record<string, unknown>): Promise<AiSkill> {
    return this.requestFull<AiSkill>({ path: base, method: 'POST', body });
  }

  async updateAiSkill(base: string, id: string, body: Record<string, unknown>): Promise<AiSkill> {
    return this.requestFull<AiSkill>({ path: `${base}/${encodeURIComponent(id)}`, method: 'PUT', body });
  }

  async publishAiSkill(base: string, id: string): Promise<{ id: string; versionNumber?: number; publishedAt?: string }> {
    return this.requestFull({ path: `${base}/${encodeURIComponent(id)}/publish`, method: 'POST' });
  }

  // Webhook Relay methods

  async createRelayEndpoint(body: {
    connectionKey: string;
    createWebhook?: boolean;
    description?: string;
    eventFilters?: string[];
    tags?: string[];
    metadata?: Record<string, unknown>;
  }): Promise<any> {
    return this.requestFull({ path: '/webhooks/relay', method: 'POST', body });
  }

  async listRelayEndpoints(query?: Record<string, string>): Promise<any> {
    return this.requestFull({ path: '/webhooks/relay', queryParams: query });
  }

  async getRelayEndpoint(id: string): Promise<any> {
    return this.requestFull({ path: `/webhooks/relay/${id}` });
  }

  async updateRelayEndpoint(id: string, body: Record<string, unknown>): Promise<any> {
    return this.requestFull({ path: `/webhooks/relay/${id}`, method: 'PATCH', body });
  }

  async deleteRelayEndpoint(id: string): Promise<any> {
    return this.requestFull({ path: `/webhooks/relay/${id}`, method: 'DELETE' });
  }

  async activateRelayEndpoint(id: string, body: { actions: any[]; webhookSecret?: string }): Promise<any> {
    return this.requestFull({ path: `/webhooks/relay/${id}/activate`, method: 'POST', body });
  }

  async listRelayEvents(query?: Record<string, string>): Promise<any> {
    return this.requestFull({ path: '/webhooks/relay/events', queryParams: query });
  }

  async getRelayEvent(id: string): Promise<any> {
    return this.requestFull({ path: `/webhooks/relay/events/${id}` });
  }

  async listRelayEndpointDeliveries(endpointId: string): Promise<any> {
    return this.requestFull({ path: `/webhooks/relay/${endpointId}/deliveries` });
  }

  async listRelayEventDeliveries(eventId: string): Promise<any> {
    return this.requestFull({ path: `/webhooks/relay/events/${eventId}/deliveries` });
  }

  async listRelayEventTypes(platform: string): Promise<any> {
    return this.requestFull({ path: '/webhooks/relay/event-types', queryParams: { platform } });
  }

  async listRelayPlatforms(): Promise<Array<{ platform: string; eventTypeCount: number }>> {
    return this.requestFull({ path: '/webhooks/relay/platforms' });
  }

  /**
   * The `--metadata` fields One stores for a platform's relay setup, which is
   * the list the dashboard's Configuration step shows. Resolves `null` when
   * One stores none for the platform (or has no such connector), so callers
   * can tell "nothing listed" from a failed request, which throws.
   */
  async getRelayMetadataFields(platform: string): Promise<RelayFormField[] | null> {
    const connectors = await this.requestFull<{ rows?: Array<{ id: string; platform: string }> }>({
      path: '/available-connectors',
      queryParams: { platform, limit: '5' },
    });
    const connector = (connectors.rows || []).find(row => row.platform === platform);
    if (!connector) return null;
    try {
      const config = await this.requestFull<{ formData?: RelayFormField[] }>({
        path: `/webhooks/relay/config/${encodeURIComponent(connector.id)}`,
      });
      return config.formData ?? [];
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }


  async waitForConnection(
    platform: string,
    timeoutMs = 5 * 60 * 1000,
    pollIntervalMs = 5000,
    onPoll?: () => void
  ): Promise<Connection> {
    const startTime = Date.now();
    const existingConnections = await this.listConnections();
    const existingIds = new Set(existingConnections.map(c => c.id));

    while (Date.now() - startTime < timeoutMs) {
      await sleep(pollIntervalMs);
      onPoll?.();

      const currentConnections = await this.listConnections();
      const newConnection = currentConnections.find(
        c => c.platform.toLowerCase() === platform.toLowerCase() && !existingIds.has(c.id)
      );

      if (newConnection) {
        return newConnection;
      }
    }

    throw new TimeoutError(`Timed out waiting for ${platform} connection`);
  }
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}


/**
 * A Connect user as `@withone/connect` stores it: the `cu_…` id, then the
 * space the user granted from when it is not their personal one
 * (`cu_…;org=<id>;project=<id>`).
 */
export function parseConnectUser(value: string): ConnectUser {
  const [id, ...parts] = value.split(';').map(part => part.trim());
  const user: ConnectUser = { id };
  for (const part of parts) {
    if (part.startsWith('org=')) user.organizationId = part.slice('org='.length);
    else if (part.startsWith('project=')) user.projectId = part.slice('project='.length);
  }
  return user;
}

/**
 * A reachable connection as a listed one. One sends a grant no record id, so
 * the key stands in for it: it is as unique, and the routes that take an id
 * (delete, tag) refuse a grant anyway.
 */
export function asConnection(reachable: ReachableConnection): Connection {
  return {
    id: reachable.key,
    platform: reachable.platform,
    key: reachable.key,
    state: 'unknown',
    ...(reachable.name && { name: reachable.name }),
  };
}

/**
 * A path variable fills one segment. `.` and `..` would make fetch drop
 * segments and leave `/v1/passthrough` for another One route, so they are
 * refused rather than encoded.
 */
function encodePathValue(name: string, value: string | number | boolean): string {
  const text = value.toString();
  if (text === '.' || text === '..') {
    throw new Error(`Path variable "${name}" cannot be "${text}".`);
  }
  return encodeURIComponent(text).replace(/%3A/gi, ':');
}

/**
 * Every action call must stay on the passthrough route, whatever the action
 * template or its variables resolve to, so the access settings describe what
 * is actually called.
 */
export function assertUnderPassthrough(passthroughBase: string, url: string): void {
  const prefix = new URL(passthroughBase).pathname.replace(/\/+$/, '');
  const resolved = new URL(url).pathname;
  if (resolved !== prefix && !resolved.startsWith(`${prefix}/`)) {
    throw new Error(`Action path resolves outside ${prefix} (${resolved}).`);
  }
}

export function replacePathVariables(
  path: string,
  variables: Record<string, string | number | boolean>
): string {
  if (!path) return path;

  let result = path;

  // First, replace double bracket variables {{variableName}}
  result = result.replace(/\{\{([^}]+)\}\}/g, (_match, variable) => {
    const trimmedVariable = variable.trim();
    const value = variables[trimmedVariable];
    if (value === undefined || value === null || value === '') {
      throw new Error(`Missing value for path variable: ${trimmedVariable}`);
    }
    return encodePathValue(trimmedVariable, value);
  });

  // Then, replace single bracket variables {variableName}
  result = result.replace(/\{([^}]+)\}/g, (_match, variable) => {
    const trimmedVariable = variable.trim();
    const value = variables[trimmedVariable];
    if (value === undefined || value === null || value === '') {
      throw new Error(`Missing value for path variable: ${trimmedVariable}`);
    }
    return encodePathValue(trimmedVariable, value);
  });

  return result;
}

export { PERMISSION_METHODS, isMethodAllowed, isActionAllowed } from './access-gate.js';
