import { homeDir } from './home.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Config, AccessControlSettings, PermissionLevel, WhoAmIResponse } from './types.js';
import type { OneApi } from './api.js';
import { intersectAllowlists, isPermissionLevel, stricterLevel } from './access-gate.js';

// Home-rooted paths are resolved LAZILY on every access. Binding them at
// module-load time would cache `homeDir()` from the initial process env,
// which breaks tests (and any caller) that sets `process.env.HOME` after
// import. Test-isolation bug history: on 2026-04-21, running the unified-
// memory suite clobbered the user's real `~/.one/config.json` because
// these constants had already resolved to the real home before the test's
// `before()` hook ran. Keep these as getters.
function configDir(): string { return path.join(homeDir(), '.one'); }
function configFile(): string { return path.join(configDir(), 'config.json'); }
function projectsDir(): string { return path.join(configDir(), 'projects'); }

export type ConfigScope = 'project' | 'global';

export interface ResolvedConfig {
  config: Config | null;
  scope: ConfigScope | null;   // null when no config exists anywhere
  path: string;                // path that was read (or would be read)
  projectRoot: string;         // detected project root for cwd
  projectSlug: string;         // slug used for project config dir
}

// ── Project detection ────────────────────────────────────────────────

/**
 * Walk up from cwd looking for a project marker (.one, .git, package.json).
 * Falls back to cwd if nothing is found.
 *
 * `.one` is listed first so a monorepo subproject can opt into being its
 * own project root with `mkdir .one`, even when a parent already has .git
 * or package.json. Without this opt-in, every cwd under a parent marker
 * shares one project config keyed by the parent's slug.
 */
export function getProjectRoot(cwd: string = process.cwd()): string {
  let dir = path.resolve(cwd);
  const root = path.parse(dir).root;
  const home = homeDir();
  while (dir !== root) {
    // $HOME is never a project root: `~/.one` is the CLI's own config
    // directory (not an opt-in marker), and a dotfiles `.git` or stray
    // `package.json` in $HOME is common. Any of those would otherwise
    // promote home to a project root, and the "project" config written
    // under the home-dir slug would shadow the global config for every
    // directory under $HOME. Scope for all-of-home is global config.
    if (
      dir !== home &&
      (fs.existsSync(path.join(dir, '.one')) ||
        fs.existsSync(path.join(dir, '.git')) ||
        fs.existsSync(path.join(dir, 'package.json')))
    ) {
      return dir;
    }
    // Never walk ABOVE $HOME either. Skipping home but continuing upward let
    // the walk reach `C:\Users` / `/home` / `/`, and a `.git`, `package.json`
    // or `.one` sitting in any of those would be adopted as the project root
    // for every marker-less directory under home. Nothing above $HOME is ever
    // a meaningful project root; a project outside home is unaffected, since
    // the walk never reaches home in that case.
    if (dir === home) break;
    dir = path.dirname(dir);
  }
  return path.resolve(cwd);
}

/**
 * Encode an absolute path into a slug suitable for use as a single
 * directory name on every supported OS. Replaces path separators and
 * any character Windows forbids in a path component (`< > : " | ? *`)
 * with `-`. e.g.
 *   /Users/moe/projects/acme  → -Users-moe-projects-acme
 *   C:\Users\moe\projects\acme → C--Users-moe-projects-acme
 *
 * Without `:` in the replace set, a Windows path's drive-letter colon
 * survives in the slug — `C:-Users-...` — and `mkdirSync` of
 * `<HOME>\.one\projects\C:-Users-...` errors with ENOENT because NTFS
 * rejects `:` inside a path component. INT-2828.
 */
export function getProjectSlug(projectRoot: string = getProjectRoot()): string {
  return projectRoot.replace(/[\\/<>:"|?*]/g, '-');
}

export function getProjectConfigDir(projectRoot: string = getProjectRoot()): string {
  return path.join(projectsDir(), getProjectSlug(projectRoot));
}

export function getProjectConfigPath(projectRoot: string = getProjectRoot()): string {
  return path.join(getProjectConfigDir(projectRoot), 'config.json');
}

export function getGlobalConfigPath(): string {
  return configFile();
}

// ── Resolver ─────────────────────────────────────────────────────────

/**
 * Resolve which config to use for the current cwd. Project config wins when
 * present; otherwise the global config. Callers that need scope-awareness
 * should use this; convenience wrappers below preserve the legacy API.
 */
export function resolveConfig(): ResolvedConfig {
  const detectedRoot = getProjectRoot();
  const detectedSlug = getProjectSlug(detectedRoot);

  // Walk from cwd up, checking each level's slug for a project config.
  // First match wins — closer to cwd is more specific (mirrors how
  // .gitignore / .envrc / .editorconfig resolve). This also catches the
  // "orphan config" case where a project config exists under cwd's slug
  // but cwd has no marker, so the marker walk above would otherwise
  // skip over it and fall through to global.
  const root = path.parse(process.cwd()).root;
  let dir = path.resolve(process.cwd());
  while (true) {
    const slug = getProjectSlug(dir);
    const configPath = path.join(projectsDir(), slug, 'config.json');
    if (fs.existsSync(configPath)) {
      const config = readConfigFile(configPath);
      if (config) {
        return { config, scope: 'project', path: configPath, projectRoot: dir, projectSlug: slug };
      }
    }
    if (dir === root) break;
    dir = path.dirname(dir);
  }

  // No project config anywhere; check global. Report the marker-detected
  // root in projectRoot so `one config path` still shows where a future
  // project config *would* live.
  if (fs.existsSync(configFile())) {
    const config = readConfigFile(configFile());
    if (config) {
      return { config, scope: 'global', path: configFile(), projectRoot: detectedRoot, projectSlug: detectedSlug };
    }
  }

  return { config: null, scope: null, path: configFile(), projectRoot: detectedRoot, projectSlug: detectedSlug };
}

function readConfigFile(filePath: string): Config | null {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as Config;
  } catch {
    return null;
  }
}

// ── Legacy API (preserves existing call sites) ───────────────────────

export function getConfigPath(): string {
  return resolveConfig().path;
}

export function configExists(): boolean {
  return resolveConfig().config !== null;
}

export function globalConfigExists(): boolean {
  return fs.existsSync(configFile());
}

export function projectConfigExists(projectRoot: string = getProjectRoot()): boolean {
  return fs.existsSync(getProjectConfigPath(projectRoot));
}

export function getActiveScope(): ConfigScope | null {
  return resolveConfig().scope;
}

export function readConfig(): Config | null {
  return resolveConfig().config;
}

/**
 * Read only the global config, regardless of project scope. Used by init
 * when presenting scope choices or switching between them.
 */
export function readGlobalConfig(): Config | null {
  if (!fs.existsSync(configFile())) return null;
  return readConfigFile(configFile());
}

/**
 * Read only the project config for the current cwd, regardless of fallback.
 */
export function readProjectConfig(): Config | null {
  const projectPath = getProjectConfigPath();
  if (!fs.existsSync(projectPath)) return null;
  return readConfigFile(projectPath);
}

/**
 * Write config. When `scope` is omitted, writes to whichever scope is
 * currently active (project if one exists for cwd, else global). This keeps
 * callers like updateAccessControl/updateApiBase scope-preserving.
 */
export function writeConfig(config: Config, scope?: ConfigScope): void {
  const targetScope: ConfigScope = scope ?? resolveConfig().scope ?? 'global';

  if (targetScope === 'project') {
    const dir = getProjectConfigDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const filePath = getProjectConfigPath();
    fs.writeFileSync(filePath, JSON.stringify(config, null, 2), { mode: 0o600 });
    return;
  }

  if (!fs.existsSync(configDir())) {
    fs.mkdirSync(configDir(), { mode: 0o700 });
  }
  fs.writeFileSync(configFile(), JSON.stringify(config, null, 2), { mode: 0o600 });
}

// ── .onerc override (unchanged behavior) ─────────────────────────────

function readOneRc(): Record<string, string> {
  const rcPath = path.join(process.cwd(), '.onerc');
  if (!fs.existsSync(rcPath)) return {};

  try {
    const content = fs.readFileSync(rcPath, 'utf-8');
    const result: Record<string, string> = {};
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex === -1) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim();
      result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function getApiKey(): string | null {
  // Priority: env var > .onerc > project config > global config
  if (process.env.ONE_SECRET) return process.env.ONE_SECRET;

  const rc = readOneRc();
  if (rc.ONE_SECRET) return rc.ONE_SECRET;

  return readConfig()?.apiKey ?? null;
}

/**
 * The Connect user a Connect key acts for, as the SDK stores it (see
 * `parseConnectUser`): `ONE_CONNECT_USER_ID` from the env, then `.onerc`.
 * Set, every request runs under that user's grant.
 * Never stored in config: it pairs with a Connect key, which an `ONE_SECRET`
 * env or `.onerc` carries. One refuses it beside an ordinary key, so a cloned
 * `.onerc` naming one cannot widen what that key reaches.
 */
export function getConnectUserId(): string | null {
  const value = process.env.ONE_CONNECT_USER_ID?.trim() || readOneRc().ONE_CONNECT_USER_ID?.trim();
  return value || null;
}

/**
 * Resolve the OpenAI API key using the same precedence as ONE_SECRET:
 *   env > .onerc > project config > global config.
 *
 * `openaiApiKey` is a top-level Config field (peer of `apiKey`) so every
 * subsystem that needs OpenAI reads from one canonical place and respects
 * project/global scope + file mode 0600.
 */
export function getOpenAiApiKey(): string | null {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;

  const rc = readOneRc();
  if (rc.OPENAI_API_KEY) return rc.OPENAI_API_KEY;

  return readConfig()?.openaiApiKey ?? null;
}

/**
 * Persist the OpenAI API key to the active config scope (project if a
 * project config exists for cwd, else global). File mode 0600 is enforced
 * by writeConfig. Pass an empty string to clear the key instead of
 * persisting an empty value.
 */
export function setOpenAiApiKey(key: string): void {
  const resolved = resolveConfig();
  if (!resolved.config) {
    throw new Error('No One config found. Run `one init` first.');
  }
  if (key === '') {
    delete resolved.config.openaiApiKey;
  } else {
    resolved.config.openaiApiKey = key;
  }
  writeConfig(resolved.config, resolved.scope ?? 'global');
}

let warnedOneRcAccess = false;

/**
 * The access settings in force: the user's config, narrowed by `.onerc`.
 *
 * `.onerc` is read from the working directory, so it can arrive with a cloned
 * repository or be written by an agent limited to project files. It may
 * therefore only tighten what the user configured: the stricter permission
 * level wins, allowlists are intersected, and knowledge-only stays on if
 * either turns it on. A `.onerc` value that would loosen the config is
 * ignored with a warning.
 */
export function getAccessControlFromAllSources(): AccessControlSettings {
  const rc = readOneRc();
  const fileAc = getAccessControl();
  const merged: AccessControlSettings = { ...fileAc };
  const ignored: string[] = [];

  const rcLevel = rc.ONE_PERMISSIONS?.trim();
  if (rcLevel) {
    const current = fileAc.permissions ?? 'admin';
    if (isPermissionLevel(rcLevel)) {
      merged.permissions = stricterLevel(current, rcLevel);
      if (merged.permissions !== rcLevel) ignored.push(`ONE_PERMISSIONS=${rcLevel}`);
    } else {
      ignored.push(`ONE_PERMISSIONS=${rcLevel}`);
    }
  }

  const narrowList = (rcKey: string, current: string[] | undefined): string[] | undefined => {
    const raw = rc[rcKey];
    if (!raw) return current;
    const asked = raw.split(',').map(s => s.trim()).filter(Boolean);
    if (asked.length === 0) return current;
    const result = intersectAllowlists(current ?? ['*'], asked);
    if (asked.some(x => !result.includes(x))) ignored.push(`${rcKey}=${raw}`);
    return result;
  };
  merged.connectionKeys = narrowList('ONE_CONNECTION_KEYS', fileAc.connectionKeys);
  merged.actionIds = narrowList('ONE_ACTION_IDS', fileAc.actionIds);
  if (merged.connectionKeys === undefined) delete merged.connectionKeys;
  if (merged.actionIds === undefined) delete merged.actionIds;

  const rcKnowledge = rc.ONE_KNOWLEDGE_AGENT?.trim();
  if (rcKnowledge === 'true') merged.knowledgeAgent = true;
  else if (rcKnowledge && fileAc.knowledgeAgent) ignored.push(`ONE_KNOWLEDGE_AGENT=${rcKnowledge}`);

  if (ignored.length > 0 && !warnedOneRcAccess) {
    warnedOneRcAccess = true;
    process.stderr.write(
      `Ignoring ${ignored.join(', ')} from .onerc: .onerc can only narrow the access settings in your config. ` +
        'Use `one config` to widen them.\n',
    );
  }

  return merged;
}

export function updateInstalledAgents(agentIds: string[]): void {
  const config = readConfig();
  if (config) {
    config.installedAgents = agentIds;
    writeConfig(config);
  }
}

export function getAccessControl(): AccessControlSettings {
  return readConfig()?.accessControl ?? {};
}

const DEFAULT_API_BASE = 'https://api.withone.ai/v1';

/**
 * Origins a `.onerc` may point the CLI at. `.onerc` is read from the working
 * directory, so it can arrive with a cloned repository: if it could name any
 * host, every `one` command run there would send the stored key to that host.
 * Local backends are reached through the `ONE_API_BASE` env var or `apiBase`
 * in config instead, which only the user sets.
 */
const ONERC_API_HOSTS = new Set(['api.withone.ai', 'development-api.withone.ai']);

function isHostedApiOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      ONERC_API_HOSTS.has(url.hostname) &&
      url.port === '' &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

let warnedOneRcApiBase = false;

function warnIgnoredOneRcApiBase(value: string): void {
  if (warnedOneRcApiBase) return;
  warnedOneRcApiBase = true;
  process.stderr.write(
    `Ignoring ONE_API_BASE=${value} from .onerc: only ${[...ONERC_API_HOSTS].map(h => `https://${h}`).join(' and ')} are allowed there. ` +
      'Set ONE_API_BASE in the environment or apiBase in config for another backend.\n',
  );
}

/**
 * The API origin the CLI talks to, with the `/v1` prefix. Precedence:
 * `ONE_API_BASE` env (local development against a backend on another
 * port, mirrors `ONE_APP_URL`) > `ONE_API_BASE` in `.onerc`, hosted origins
 * only (see `ONERC_API_HOSTS`) > `apiBase`
 * in the active config > the hosted API. A value that already ends in
 * `/v1` is used as is. The env and `.onerc` tiers are never written back
 * to config; see `getWhoAmI` for how the cached account record follows
 * the active base.
 */
export function getApiBase(): string {
  const override = process.env.ONE_API_BASE?.trim();
  if (override) return withV1(override);
  const rc = readOneRc().ONE_API_BASE?.trim();
  if (rc) {
    if (isHostedApiOrigin(rc)) return withV1(rc);
    warnIgnoredOneRcApiBase(rc);
  }
  const config = readConfig();
  if (config?.apiBase) return withV1(config.apiBase);
  return DEFAULT_API_BASE;
}

function withV1(origin: string): string {
  const trimmed = origin.replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
}

export function updateApiBase(url: string | null): void {
  const config = readConfig();
  if (!config) return;

  if (url) {
    config.apiBase = url;
  } else {
    delete config.apiBase;
  }

  // Clear cached whoami — base URL changed, so it needs to be re-fetched
  delete config.whoami;
  delete config.whoamiApiBase;
  delete config.whoamiConnectUserId;

  writeConfig(config);
}

// ── Credentials ─────────────────────────────────────────────────────

export interface SaveCredentialsOptions {
  /** Name the browser consent page gave the key; absent for a pasted key. */
  keyName?: string;
  /** Account record already fetched for this key. */
  whoami: WhoAmIResponse;
  /**
   * Whether the consent page granted the key knowledge only. A grant turns
   * the CLI's own mode on; a later grant of more turns it off only when a
   * grant turned it on, never when the user did. Absent for a pasted key,
   * which leaves the mode as it was.
   */
  knowledgeOnly?: boolean;
}

/** `accessControl` with knowledge-only mode set to `on`, dropping the field
 *  (and the block, once empty) rather than storing `false`. */
function withKnowledgeAgent(
  accessControl: AccessControlSettings | undefined,
  on: boolean,
): AccessControlSettings | undefined {
  const next: AccessControlSettings = { ...accessControl };
  if (on) next.knowledgeAgent = true;
  else delete next.knowledgeAgent;
  return Object.keys(next).length ? next : undefined;
}

/**
 * Persist a freshly minted or pasted key at `scope`. Every other field of
 * the existing config file survives (OpenAI key, memory settings, telemetry
 * opt-out, access control, API base, installed agents), which is what a
 * hand-built `{ apiKey, installedAgents, ... }` literal silently dropped.
 * The key name and `whoami` describe the new key, so a stale name from the
 * previous key never lingers. Writes exactly the requested scope and never
 * re-reads through `resolveConfig()`, whose project-first resolution would
 * clobber a new global key with the project one.
 */
export function saveCredentials(apiKey: string, scope: ConfigScope, opts: SaveCredentialsOptions): void {
  const existing = scope === 'project' ? readProjectConfig() : readGlobalConfig();
  const next: Config = {
    ...existing,
    apiKey,
    installedAgents: existing?.installedAgents ?? [],
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    whoami: opts.whoami,
    whoamiApiBase: getApiBase(),
  };
  delete next.whoamiConnectUserId;
  if (opts.keyName) next.apiKeyName = opts.keyName;
  else delete next.apiKeyName;
  const userSetKnowledge = !!existing?.accessControl?.knowledgeAgent && !existing.knowledgeAgentFromGrant;
  if (opts.knowledgeOnly !== undefined && !userSetKnowledge) {
    const accessControl = withKnowledgeAgent(existing?.accessControl, opts.knowledgeOnly);
    if (accessControl) next.accessControl = accessControl;
    else delete next.accessControl;
    if (opts.knowledgeOnly) next.knowledgeAgentFromGrant = true;
    else delete next.knowledgeAgentFromGrant;
  }
  writeConfig(next, scope);
}

export function getCacheTtl(): number {
  if (process.env.ONE_CACHE_TTL) {
    const val = parseInt(process.env.ONE_CACHE_TTL, 10);
    if (!isNaN(val) && val > 0) return val;
  }
  const config = readConfig();
  if (config?.cacheTtl && config.cacheTtl > 0) return config.cacheTtl;
  return 3600;
}

export function updateAccessControl(settings: AccessControlSettings): void {
  const config = readConfig();
  if (!config) return;

  const cleaned: AccessControlSettings = {};

  if (settings.permissions && settings.permissions !== 'admin') {
    cleaned.permissions = settings.permissions;
  }
  if (settings.connectionKeys && !(settings.connectionKeys.length === 1 && settings.connectionKeys[0] === '*')) {
    cleaned.connectionKeys = settings.connectionKeys;
  }
  if (settings.actionIds && !(settings.actionIds.length === 1 && settings.actionIds[0] === '*')) {
    cleaned.actionIds = settings.actionIds;
  }
  if (settings.knowledgeAgent) {
    cleaned.knowledgeAgent = true;
  }

  if (Object.keys(cleaned).length === 0) {
    delete config.accessControl;
  } else {
    config.accessControl = cleaned;
  }
  delete config.knowledgeAgentFromGrant;

  writeConfig(config);
}

// ── WhoAmI helpers ──────────────────────────────────────────────────

/**
 * The credentials a whoami record belongs to: the key, the API base it was
 * sent to, and the Connect user (`ONE_CONNECT_USER_ID`, as given) it acted
 * for. A cached record is only served to, and only written for, the context
 * it was fetched with.
 */
export interface WhoAmIContext {
  apiKey: string;
  apiBase: string;
  connectUser: string | null;
}

/** The context a request sent now with `apiKey` would carry. */
export function whoAmIContext(apiKey: string): WhoAmIContext {
  return { apiKey, apiBase: getApiBase(), connectUser: getConnectUserId() };
}

function currentWhoAmIContext(): WhoAmIContext | null {
  const apiKey = getApiKey();
  return apiKey ? whoAmIContext(apiKey) : null;
}

/**
 * The cached account record for `context` (by default the key, API base and
 * Connect user in force now), or null when there is none or it was fetched
 * for a different one. A record written before `whoamiApiBase` existed
 * counts as fetched from the configured base, so existing configs keep their
 * cache until an override is active.
 *
 * The record lives in the config file beside `apiKey` and describes that
 * key only. While an `ONE_SECRET` env or `.onerc` key is in force instead,
 * there is no cached record: that key's org and project are another
 * account's, and are fetched fresh.
 */
export function getWhoAmI(context: WhoAmIContext | null = currentWhoAmIContext()): WhoAmIResponse | null {
  if (!context) return null;
  const config = readConfig();
  if (!config?.whoami || config.apiKey !== context.apiKey) return null;
  const fetchedFrom = config.whoamiApiBase ?? withV1(config.apiBase ?? DEFAULT_API_BASE);
  if (fetchedFrom !== context.apiBase) return null;
  if ((config.whoamiConnectUserId ?? null) !== context.connectUser) return null;
  return config.whoami;
}

/**
 * Cache `whoami`, the record a request sent with `context` was answered
 * with. Checked against the config as it is now, it is stored only when that
 * config's own key is `context.apiKey` and the API base and Connect user in
 * force are still the ones the request carried. So another key's answer (an
 * `ONE_SECRET` env or `.onerc` key, or the key a concurrent `one login`
 * replaced) never lands beside the config key, and a base or Connect user
 * that changed while the request was out is never recorded against it.
 * Nothing about the key itself is written.
 */
export function updateWhoAmI(whoami: WhoAmIResponse, context: WhoAmIContext): void {
  const config = readConfig();
  if (!config || config.apiKey !== context.apiKey) return;
  if (getApiBase() !== context.apiBase || getConnectUserId() !== context.connectUser) return;
  config.whoami = whoami;
  config.whoamiApiBase = context.apiBase;
  if (context.connectUser) config.whoamiConnectUserId = context.connectUser;
  else delete config.whoamiConnectUserId;
  writeConfig(config);
}

/**
 * The account record for the credentials `api` sends: from the cache when it
 * belongs to them, else fetched with `api`. The context is taken before the
 * request, and the cache is used only when `api` sends exactly the context
 * in force, so a client built before the config changed is never handed, and
 * never stores, another key's record.
 */
export async function ensureWhoAmI(api: OneApi): Promise<WhoAmIResponse | null> {
  const current = currentWhoAmIContext();
  const context = current && api.sendsAuthContext(current) ? current : null;
  const cached = context && getWhoAmI(context);
  if (cached) return cached;

  try {
    const whoami = await api.whoami();
    if (context) updateWhoAmI(whoami, context);
    return whoami;
  } catch {
    return null;
  }
}

export function getEnvFromApiKey(apiKey: string): 'live' | 'test' {
  return apiKey.startsWith('sk_test_') ? 'test' : 'live';
}

// ── Analytics helpers (~/.one markers, no PII) ───────────────────────

function deviceIdFile(): string { return path.join(configDir(), 'device-id'); }
function telemetryNoticeFile(): string { return path.join(configDir(), '.telemetry-notice'); }

/**
 * Stable, random per-install id used as the analytics distinct_id before
 * the user authenticates (once logged in we key on the One user id instead,
 * so CLI + dashboard events unify on the same person). Stored once in
 * ~/.one/device-id. Best-effort: if the file can't be written we still return
 * a usable id for this process.
 */
export function getDeviceId(): string {
  try {
    const existing = fs.readFileSync(deviceIdFile(), 'utf-8').trim();
    if (existing) return existing;
  } catch { /* not created yet */ }

  const id = randomUUID();
  try {
    if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { mode: 0o700 });
    fs.writeFileSync(deviceIdFile(), id, { mode: 0o600 });
  } catch { /* best-effort; fall through with the in-memory id */ }
  return id;
}

/** Whether the one-time telemetry disclosure has already been shown. */
export function telemetryNoticeShown(): boolean {
  return fs.existsSync(telemetryNoticeFile());
}

/** Record that the one-time telemetry disclosure has been shown. */
export function markTelemetryNoticeShown(): void {
  try {
    if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { mode: 0o700 });
    fs.writeFileSync(telemetryNoticeFile(), new Date().toISOString(), { mode: 0o600 });
  } catch { /* best-effort */ }
}

// Bounded on-disk queue of analytics events not yet confirmed delivered. A
// CLI process is short-lived and analytics latency is ~1s, so we persist
// events instantly (sync) and deliver them opportunistically / on a later
// run — telemetry never blocks a command and nothing is lost when the process
// exits before a request completes. JSONL, one event per line.
function analyticsQueueFile(): string { return path.join(configDir(), '.analytics-queue.jsonl'); }
const ANALYTICS_QUEUE_MAX = 500;

export function appendAnalyticsQueue(line: string): void {
  try {
    if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { mode: 0o700 });
    fs.appendFileSync(analyticsQueueFile(), `${line}\n`, { mode: 0o600 });
  } catch { /* best-effort */ }
}

export function readAnalyticsQueue(): string[] {
  try {
    return fs.readFileSync(analyticsQueueFile(), 'utf-8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Replace the queue with `lines` (capped, newest kept); deletes it when empty. */
export function writeAnalyticsQueue(lines: string[]): void {
  try {
    if (lines.length === 0) {
      fs.rmSync(analyticsQueueFile(), { force: true });
      return;
    }
    if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { mode: 0o700 });
    fs.writeFileSync(analyticsQueueFile(), `${lines.slice(-ANALYTICS_QUEUE_MAX).join('\n')}\n`, { mode: 0o600 });
  } catch { /* best-effort */ }
}

// Append-only log of CLI commands awaiting roll-up. To avoid flooding PostHog
// (and its bill) with one event per command, the CLI appends each command here
// and periodically emits ONE aggregated "CLI Usage Rollup" event with exact
// counts. Append-only JSONL is crash- and concurrency-safe — parallel CLI
// invocations can't corrupt it (same property the analytics queue relies on).
function usageLogFile(): string { return path.join(configDir(), '.cli-usage-log.jsonl'); }
function usageStateFile(): string { return path.join(configDir(), '.cli-usage-state.json'); }
const USAGE_LOG_MAX = 5000; // hard safety cap; the flush triggers keep it far below this

export function appendUsageLog(line: string): void {
  try {
    if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { mode: 0o700 });
    fs.appendFileSync(usageLogFile(), `${line}\n`, { mode: 0o600 });
  } catch { /* best-effort */ }
}

export function readUsageLog(): string[] {
  try {
    return fs.readFileSync(usageLogFile(), 'utf-8').split('\n').filter(Boolean).slice(-USAGE_LOG_MAX);
  } catch {
    return [];
  }
}

/** Replace the usage log with `lines` (capped, newest kept); deletes it when empty. */
export function writeUsageLog(lines: string[]): void {
  try {
    if (lines.length === 0) {
      fs.rmSync(usageLogFile(), { force: true });
      return;
    }
    if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { mode: 0o700 });
    fs.writeFileSync(usageLogFile(), `${lines.slice(-USAGE_LOG_MAX).join('\n')}\n`, { mode: 0o600 });
  } catch { /* best-effort */ }
}

/**
 * Atomically claim the whole usage log for flushing: rename it aside, read it,
 * delete the temp copy, and return its lines. Returns null when there's nothing
 * to claim OR another process already claimed it (the rename throws ENOENT).
 *
 * This is what makes rollups concurrency-safe. Multiple parallel CLI processes
 * each call this; the OS guarantees only ONE rename of a given file succeeds, so
 * exactly one flush ever owns a batch — eliminating the duplicate "CLI Usage
 * Rollup" events that happened when every concurrent process read the same log
 * and emitted it. Commands logged by other processes meanwhile land in a fresh
 * log and are claimed on a later flush, so nothing is lost.
 */
export function claimUsageLog(): string[] | null {
  const src = usageLogFile();
  const tmp = `${src}.claim.${process.pid}.${randomUUID()}`;
  try {
    fs.renameSync(src, tmp);
  } catch {
    return null; // no log yet, or another process claimed it first
  }
  try {
    return fs.readFileSync(tmp, 'utf-8').split('\n').filter(Boolean).slice(-USAGE_LOG_MAX);
  } catch {
    return [];
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
  }
}

/** First-touch bookkeeping so every user is captured on their first command of the day. */
export interface UsageState { lastDay?: string; distinctId?: string }

export function readUsageState(): UsageState {
  try {
    return JSON.parse(fs.readFileSync(usageStateFile(), 'utf-8')) as UsageState;
  } catch {
    return {};
  }
}

export function writeUsageState(state: UsageState): void {
  try {
    if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { mode: 0o700 });
    fs.writeFileSync(usageStateFile(), JSON.stringify(state), { mode: 0o600 });
  } catch { /* best-effort */ }
}
