export interface Agent {
  id: string;
  name: string;
  configPath: string;
  configKey: string;
  detectDir: string;
  projectConfigPath?: string;
  configFormat?: 'json' | 'toml';
}

export interface Connection {
  id: string;
  platform: string;
  key: string;
  state: 'operational' | 'degraded' | 'failed' | 'unknown';
  name?: string;
  tags?: string[];
  createdAt?: string;
}

/**
 * Late-bound connection reference. Resolved at execution time so re-auth
 * (which mints a new connection key) doesn't break stored configs. Used in
 * sync profiles and flow steps as the recommended alternative to literal
 * `connectionKey` strings.
 *
 * `tag` disambiguates when a platform has multiple connections (e.g. two
 * Gmail accounts tagged with their email addresses). Omit `tag` when there's
 * only one connection for the platform — resolution will error if ambiguous.
 */
export interface ConnectionRef {
  platform: string;
  tag?: string;
}

export interface Platform {
  id: number;
  name: string;
  key: string;
  platform: string;
  category: string;
  description?: string;
  status?: string;
  oauth?: boolean;
}

/**
 * One field of a platform's relay setup form, as One stores it
 * (`GET /webhooks/relay/config/{connectorId}`). `name` is the key to pass in
 * `relay create --metadata`. The dashboard builds its Configuration step from
 * the same list.
 */
export interface RelayFormField {
  name: string;
  /** `input`, or `password` for a value that should not be echoed. */
  type: string;
  label: string;
  placeholder: string;
  options?: unknown[] | null;
  /** Only `true` makes a field optional; One stores `null` for required ones. */
  optional?: boolean | null;
}

export interface PlatformsResponse {
  rows: Platform[];
  total: number;
  pages: number;
  page: number;
}

export type PermissionLevel = 'read' | 'write' | 'admin';

export interface AccessControlSettings {
  permissions?: PermissionLevel;
  connectionKeys?: string[];
  actionIds?: string[];
  knowledgeAgent?: boolean;
}

/**
 * A single action the current access config permits on a connection, resolved
 * from an allowlisted action id. Same shape as the MCP server's `GrantedAction`.
 */
export interface GrantedAction {
  actionId: string;
  title: string;
  method: string;
}

/**
 * What the current access config lets you run on one connection, so
 * `one list` answers "what can I do here" without a search. Same shape as the
 * MCP server's `ConnectionAccess` (`policy` discriminant):
 * - `full`: every action on the connection.
 * - `methods`: only actions at the levels the methods stand for, in `access`
 *   (GET is `read`, POST/PUT/PATCH `write`, DELETE `delete`). One judges an
 *   action by its level, not its HTTP method, so a POST search runs under `read`.
 * - `actions`: only these specific actions.
 */
export type ConnectionAccess =
  | { policy: 'full' }
  | { policy: 'methods'; methods: string[]; access: ActionLevel[] }
  | { policy: 'actions'; actions: GrantedAction[] };

/** What an action does, as One classifies it and judges a grant by. */
export type ActionLevel = 'read' | 'write' | 'delete';

/**
 * The most a person may run through a connection, as their share or their
 * organization's App Controls hold them (`viewerAccessLevel` on
 * `GET /v1/connections`). A call is held to both this and the key's access.
 */
export type ViewerAccessLevel = 'none' | 'read' | 'write' | 'read_write' | 'full' | 'custom';

/**
 * One rule of the key's server-side access, as `GET /v1/access/me` answers it.
 * A missing `methods` falls back to the document's top-level `methods`; a
 * missing `actionIds` means every action that the methods allow.
 */
export interface KeyAccessRule {
  type: 'connection';
  connectionKey: string;
  methods?: string[];
  actionIds?: string[];
}

/**
 * The key's access as One enforces it (`GET /v1/access/me`). `null` from the
 * endpoint means the key has no restrictions at all. `rules: null` reaches
 * every connection (bounded by `methods`); `rules: []` reaches none.
 */
export interface KeyAccessDocument {
  methods: string[] | null;
  rules: KeyAccessRule[] | null;
}

/** The access level a person picks on the consent page, for display. */
export type AccessLevel = 'full' | 'read-write' | 'read-only' | 'write-only' | 'custom' | 'none';

/**
 * An allowlisted action id resolved to its metadata, including the platform it
 * belongs to so it can be bucketed onto the matching connection.
 */
export interface ResolvedAllowedAction extends GrantedAction {
  platform: string;
}

export interface WhoAmIUser { id: string; name: string; email: string }
export interface WhoAmIOrg { id: string; name: string }
export interface WhoAmIProject { id: string; name: string }
export interface WhoAmIResponse {
  user: WhoAmIUser;
  organization: WhoAmIOrg | null;
  project: WhoAmIProject | null;
}

export interface Config {
  apiKey: string;
  /**
   * Display name of the key the browser consent page minted, echoed back on
   * the callback. Lets `one whoami` / `one logout` say which key this is.
   */
  apiKeyName?: string;
  /**
   * OpenAI API key. Top-level credential alongside `apiKey` so every
   * subsystem that needs OpenAI (memory embeddings today, more later)
   * reads from one canonical place. Env `OPENAI_API_KEY` overrides.
   */
  openaiApiKey?: string;
  installedAgents: string[];
  createdAt: string;
  accessControl?: AccessControlSettings;
  /**
   * Set when `accessControl.knowledgeAgent` was turned on because the browser
   * consent page granted the key knowledge only, rather than by the user. A
   * later login granting more turns the mode off only when this is set.
   */
  knowledgeAgentFromGrant?: boolean;
  cacheTtl?: number;
  apiBase?: string;
  whoami?: WhoAmIResponse;
  /**
   * API base `whoami` was fetched from. The cache is only served while the
   * active base still matches, so an `ONE_API_BASE` override cannot hand a
   * local backend's org and project ids to the hosted one, or vice versa.
   */
  whoamiApiBase?: string;
  /**
   * Connect user `whoami` was fetched for (`ONE_CONNECT_USER_ID`), absent for
   * the key alone. Matched like `whoamiApiBase`, so a grant's user is never
   * reported as the config key's owner, or one Connect user as another.
   */
  whoamiConnectUserId?: string;
  /**
   * Unified-memory subsystem config. Shape defined in lib/memory/config.ts
   * (kept loose here to avoid import cycles between the core config layer
   * and the memory module).
   */
  memory?: unknown;
  /**
   * Analytics opt-out. When `'off'`, the CLI emits no usage telemetry. The
   * primary opt-out is the `ONE_NO_TELEMETRY` env var / `DO_NOT_TRACK`; this
   * field persists the choice in config. See lib/analytics.ts.
   */
  telemetry?: 'off';
}

export interface ConnectionsResponse {
  rows: Connection[];
  total: number;
  pages: number;
  page: number;
}

/** A Connect user, and the space they granted from when it is not their personal one. */
export interface ConnectUser {
  id: string;
  organizationId?: string;
  projectId?: string;
}

/**
 * One connection a Connect grant reaches (`GET /v1/connections/reachable`),
 * with the access the grant confers on it. One leaves out the record fields
 * (id, state, tags) a grant may not see.
 */
export interface ReachableConnection {
  key: string;
  platform: string;
  name?: string | null;
  access: ConnectionAccess;
  viewerAccessLevel?: ViewerAccessLevel;
}

export interface AvailableAction {
  systemId: string;
  title: string;
  tags?: string[];
  knowledge?: string;
  path: string;
  method: string;
}

export interface IoSchemaGroup {
  required?: string[];
  properties?: Record<string, { description?: string; type?: string }>;
}

export interface IoSchema {
  inputSchema?: {
    required?: string[];
    properties?: Record<string, IoSchemaGroup>;
  };
  ioExample?: {
    input?: Record<string, unknown>;
    output?: Record<string, unknown>;
  };
}

export interface ActionDetails {
  _id: string;
  title: string;
  tags?: string[];
  knowledge?: string;
  path: string;
  method: string;
  /**
   * What running the action does to the data, whatever verb it travels on:
   * a search sent as POST is still `read`. One judges a grant by this level.
   * Absent on details cached before One sent it.
   */
  access?: 'read' | 'write' | 'delete';
  ioSchema?: IoSchema;
  /** Platform the action belongs to — used to bucket allowlisted actions onto connections. */
  connectionPlatform?: string;
}

export interface ExecuteActionArgs {
  platform: string;
  actionId: string;
  connectionKey: string;
  /** Optional cancellation for preflight and the passthrough request. */
  signal?: AbortSignal;
  data?: any;
  pathVariables?: Record<string, string | number | boolean>;
  queryParams?: Record<string, any>;
  headers?: Record<string, string>;
  isFormData?: boolean;
  isFormUrlEncoded?: boolean;
  dryRun?: boolean;
  output?: string;
}

export interface SanitizedRequestConfig {
  url: string;
  method: string;
  headers: Record<string, string>;
  params?: Record<string, string>;
  data?: unknown;
}

export interface ExecutePassthroughResponse {
  requestConfig: SanitizedRequestConfig;
  responseData: unknown;
}

// Webhook Relay types

export type RelayAction =
  | { type: 'url'; url: string; secret?: string; eventFilters?: string[]; hasSecret?: boolean }
  | { type: 'passthrough'; actionId: string; connectionKey: string; body?: unknown; headers?: unknown; query?: unknown; eventFilters?: string[] }
  | { type: 'agent'; agentId: string; eventFilters?: string[] };

export interface RelayEndpoint {
  id: string;
  connectionId: string;
  userId: string;
  url: string;
  active: boolean;
  deleted: boolean;
  description?: string;
  eventFilters?: string[];
  tags?: string[];
  metadata?: Record<string, unknown>;
  actions: RelayAction[];
  webhookPayload?: unknown;
  warning?: string;
  version?: string;
  changeLog?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface RelayEvent {
  id: string;
  connectionId: string;
  userId: string;
  platform: string;
  eventType: string;
  payload: unknown;
  headers?: unknown;
  metadata?: unknown;
  signatureValid?: boolean;
  active: boolean;
  deleted: boolean;
  timestamp: string;
  createdAt: string;
  updatedAt: string;
}

export interface RelayDelivery {
  id: string;
  relayEventId: string;
  endpointId: string;
  actionIndex: number;
  status: string;
  statusCode?: number;
  responseBody?: string;
  error?: string;
  attempt: number;
  deliveredAt?: string;
  createdAt: string;
}

// Cache types

export interface CacheEntry<T = unknown> {
  key: string;
  etag: string | null;
  cachedAt: string;
  ttl: number;
  data: T;
}

export interface CacheMeta {
  hit: boolean;
  age: number;
  fresh: boolean;
}

export interface ApiResponseWithMeta<T> {
  data: T;
  etag: string | null;
  status: number;
}

export interface RelayEndpointsResponse {
  rows: RelayEndpoint[];
  total: number;
  pages: number;
  page: number;
}

export interface RelayEventsResponse {
  rows: RelayEvent[];
  total: number;
  pages: number;
  page: number;
}



/** One operation an agent wants done on one platform. */
export interface FindIntent {
  platform: string;
  intent: string;
}

/** An action in a find answer, as core returns it. */
export interface FoundAction {
  systemId: string;
  title: string;
  key: string;
  method: string;
  path: string;
  tags?: string[];
  knowledge?: string;
}

/** How core reached an intent's answer. */
export type FindSelector = 'model' | 'search_order' | 'none_fit' | 'unknown_platform';

/** Core's answer for one intent of `POST /available-actions/find`. */
export interface FoundActions extends FindIntent {
  /** The actions to use: the pick, and any needed beside it. */
  selected: FoundAction[];
  /** Needed beside the pick, but left undocumented. */
  alsoSelected?: FoundAction[];
  /** A substitute for the pick when the model was unsure: one or the other, never both. */
  runnerUp?: FoundAction;
  /** Other candidates, undocumented. */
  alternatives: FoundAction[];
  selector: FindSelector;
  confidence?: number;
  /** With `unknown_platform`: the platforms the intent may have meant, closest first. */
  suggestions?: string[];
}
