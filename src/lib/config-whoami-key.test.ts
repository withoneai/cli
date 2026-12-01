import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureWhoAmI,
  getApiBase,
  getApiKey,
  getProjectConfigPath,
  getWhoAmI,
  updateWhoAmI,
  whoAmIContext,
} from './config.js';
import { OneApi } from './api.js';
import { withTempHome, assertHomeIsSandboxed } from '../test-support/home.js';
import type { WhoAmIResponse } from './types.js';

// The cached account record (`whoami`) lives in the config file beside the
// key it describes, tagged with the API base and Connect user it was fetched
// for. Any other context (an `ONE_SECRET` env or `.onerc` key, a client built
// before the config changed, a base or Connect user that changed while the
// request was out) must neither be served that record nor overwrite it.

const KEY_A = 'sk_test_key_A_1111';
const KEY_B = 'sk_test_key_B_2222';

const WHOAMI_A: WhoAmIResponse = {
  user: { id: 'uA', name: 'Alice', email: 'a@example.com' },
  organization: { id: 'orgA', name: 'Org A' },
  project: { id: 'projA', name: 'Project A' },
};
const WHOAMI_B: WhoAmIResponse = {
  user: { id: 'uB', name: 'Bob', email: 'b@example.com' },
  organization: { id: 'orgB', name: 'Org B' },
  project: { id: 'projB', name: 'Project B' },
};
const RECORDS: Record<string, WhoAmIResponse> = { [KEY_A]: WHOAMI_A, [KEY_B]: WHOAMI_B };

const realFetch = globalThis.fetch;
const ENV_VARS = ['ONE_SECRET', 'ONE_API_BASE', 'ONE_CONNECT_USER_ID'] as const;

describe('whoami cache is bound to the credentials it was fetched with', () => {
  const home = withTempHome();
  const saved: Partial<Record<(typeof ENV_VARS)[number], string | undefined>> = {};
  let cwd: string;
  let configPath: string;
  /** whoami requests the stubbed One answered, by key sent. */
  let calls: string[];

  /**
   * Stub One: `/users/whoami` answers with the record of the key sent, or
   * fails with `fail`. `during` runs while the request is "in flight".
   */
  function stubOne(opts: { fail?: number; during?: () => void } = {}): void {
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const key = (init?.headers as Record<string, string>)['x-one-secret'];
      calls.push(key);
      opts.during?.();
      if (opts.fail) return new Response('{"message":"nope"}', { status: opts.fail });
      return new Response(JSON.stringify(RECORDS[key]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  }

  /** The client a command builds: the key, base and Connect user in force. */
  const commandApi = () => new OneApi(getApiKey()!, getApiBase());

  /** Config for key A with A's record, as `one init` / `one login` leave it. */
  function seedKeyA(extra: Record<string, unknown> = {}): void {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        apiKey: KEY_A,
        installedAgents: [],
        createdAt: 'now',
        whoami: WHOAMI_A,
        whoamiApiBase: getApiBase(),
        ...extra,
      }),
    );
  }
  function writeCfg(obj: Record<string, unknown>): void {
    fs.writeFileSync(configPath, JSON.stringify({ installedAgents: [], createdAt: 'now', ...obj }));
  }
  const readCfg = () => JSON.parse(fs.readFileSync(configPath, 'utf-8'));

  beforeEach(() => {
    home.setup();
    for (const v of ENV_VARS) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
    calls = [];
    cwd = process.cwd();
    // A neutral working directory: no `.onerc`, no project config.
    const work = path.join(home.dir, 'work');
    fs.mkdirSync(work);
    process.chdir(work);
    configPath = path.join(home.oneDir, 'config.json');
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.chdir(cwd);
    for (const v of ENV_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
    home.teardown();
  });

  // ── Bug 1: key B was served key A's org and project ─────────────────

  it('does not serve key A\'s record to an ONE_SECRET env key B', async () => {
    assertHomeIsSandboxed();
    seedKeyA();
    process.env.ONE_SECRET = KEY_B;

    assert.equal(getWhoAmI(), null, 'key B must not see key A\'s org/project');

    stubOne();
    assert.deepEqual(await ensureWhoAmI(commandApi()), WHOAMI_B);
    assert.deepEqual(calls, [KEY_B], 'key B must fetch its own record');
  });

  it('does not serve key A\'s record to a .onerc key B', async () => {
    assertHomeIsSandboxed();
    seedKeyA();
    fs.writeFileSync(path.join(process.cwd(), '.onerc'), `ONE_SECRET=${KEY_B}\n`);

    assert.equal(getWhoAmI(), null);
    stubOne();
    assert.deepEqual(await ensureWhoAmI(commandApi()), WHOAMI_B);
    assert.deepEqual(calls, [KEY_B]);
  });

  // ── Bug 2: `one whoami` with key B overwrote key A's record ─────────

  it('does not let key B overwrite key A\'s cached record', async () => {
    assertHomeIsSandboxed();
    seedKeyA();
    const before = fs.readFileSync(configPath, 'utf-8');
    process.env.ONE_SECRET = KEY_B;

    // What `one whoami` does after a successful fetch with key B.
    updateWhoAmI(WHOAMI_B, whoAmIContext(KEY_B));
    // And what `ensureWhoAmI` does for key B on a cache miss.
    stubOne();
    await ensureWhoAmI(commandApi());

    assert.equal(fs.readFileSync(configPath, 'utf-8'), before, 'key A\'s config must be untouched');

    delete process.env.ONE_SECRET;
    assert.deepEqual(getWhoAmI(), WHOAMI_A, 'key A still reads its own record');
  });

  it('never writes key B into the config file', async () => {
    assertHomeIsSandboxed();
    seedKeyA();
    process.env.ONE_SECRET = KEY_B;
    updateWhoAmI(WHOAMI_B, whoAmIContext(KEY_B));
    stubOne();
    await ensureWhoAmI(commandApi());
    assert.ok(!fs.readFileSync(configPath, 'utf-8').includes(KEY_B));
  });

  // ── Same-key reuse still works ──────────────────────────────────────

  it('serves the cache to the config\'s own key without a fetch', async () => {
    assertHomeIsSandboxed();
    seedKeyA();
    assert.deepEqual(getWhoAmI(), WHOAMI_A);
    stubOne({ fail: 500 });
    assert.deepEqual(await ensureWhoAmI(commandApi()), WHOAMI_A);
    assert.deepEqual(calls, []);
  });

  it('serves the cache when ONE_SECRET carries the same key as the config', async () => {
    assertHomeIsSandboxed();
    seedKeyA();
    process.env.ONE_SECRET = KEY_A;
    stubOne({ fail: 500 });
    assert.deepEqual(await ensureWhoAmI(commandApi()), WHOAMI_A);
    assert.deepEqual(calls, []);
  });

  it('serves a legacy record (no whoamiApiBase, no key marker) to the config key', () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A, whoami: WHOAMI_A });
    assert.deepEqual(getWhoAmI(), WHOAMI_A);
  });

  it('refreshes the config key\'s own record on a miss and reuses it after', async () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A });

    stubOne();
    assert.deepEqual(await ensureWhoAmI(commandApi()), WHOAMI_A);
    assert.deepEqual(calls, [KEY_A]);
    assert.deepEqual(readCfg().whoami, WHOAMI_A);
    assert.equal(readCfg().whoamiApiBase, getApiBase());

    assert.deepEqual(await ensureWhoAmI(commandApi()), WHOAMI_A);
    assert.deepEqual(calls, [KEY_A], 'the second call is served from the cache');
  });

  it('lets `one whoami` with the config key update its own record', () => {
    assertHomeIsSandboxed();
    seedKeyA();
    const renamed: WhoAmIResponse = { ...WHOAMI_A, project: { id: 'projA2', name: 'Renamed' } };
    updateWhoAmI(renamed, whoAmIContext(KEY_A));
    assert.deepEqual(readCfg().whoami, renamed);
    assert.deepEqual(getWhoAmI(), renamed);
  });

  // ── Failures and races cannot corrupt another context's record ─────

  it('leaves key A\'s record untouched when key B\'s whoami request fails', async () => {
    assertHomeIsSandboxed();
    seedKeyA();
    const before = fs.readFileSync(configPath, 'utf-8');
    process.env.ONE_SECRET = KEY_B;

    stubOne({ fail: 401 });
    assert.equal(await ensureWhoAmI(commandApi()), null);
    assert.deepEqual(calls, [KEY_B]);
    assert.equal(fs.readFileSync(configPath, 'utf-8'), before);
  });

  it('leaves the record untouched when the config key\'s own refresh fails', async () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A });
    const before = fs.readFileSync(configPath, 'utf-8');
    stubOne({ fail: 503 });
    assert.equal(await ensureWhoAmI(commandApi()), null);
    assert.equal(fs.readFileSync(configPath, 'utf-8'), before);
  });

  it('drops a record whose key was replaced in config while the request was in flight', async () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A });
    const api = commandApi();

    // A concurrent `one login` swaps in key B (with B's record) while key
    // A's whoami request is still outstanding.
    stubOne({ during: () => writeCfg({ apiKey: KEY_B, whoami: WHOAMI_B, whoamiApiBase: getApiBase() }) });

    assert.deepEqual(await ensureWhoAmI(api), WHOAMI_A, 'the caller still gets its own answer');
    const after = readCfg();
    assert.equal(after.apiKey, KEY_B);
    assert.deepEqual(after.whoami, WHOAMI_B, 'key B\'s record must not be replaced by key A\'s');
  });

  it('does not cache under key B a record fetched by a client built for key A', async () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A });
    const api = commandApi(); // e.g. `connection add`, before its platform prompt
    writeCfg({ apiKey: KEY_B }); // a concurrent `one login` while the prompt is open

    stubOne();
    assert.deepEqual(await ensureWhoAmI(api), WHOAMI_A, 'the client gets its own key\'s record');
    assert.deepEqual(calls, [KEY_A]);
    assert.equal(readCfg().whoami, undefined, 'key A\'s record must not be cached beside key B');
  });

  it('does not hand a client built for key A the record now cached for key B', async () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A });
    const api = commandApi();
    writeCfg({ apiKey: KEY_B, whoami: WHOAMI_B, whoamiApiBase: getApiBase() });

    stubOne();
    assert.deepEqual(await ensureWhoAmI(api), WHOAMI_A);
    assert.deepEqual(readCfg().whoami, WHOAMI_B, 'key B\'s record is left as it was');
  });

  it('does not record a response against an API base that changed while it was in flight', async () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A, apiBase: 'https://x.example' });
    const api = commandApi();
    // `one config` points the same key at another backend mid-request.
    stubOne({ during: () => writeCfg({ apiKey: KEY_A, apiBase: 'https://y.example' }) });

    assert.deepEqual(await ensureWhoAmI(api), WHOAMI_A);
    assert.equal(readCfg().whoami, undefined, 'x.example\'s record must not be tagged as y.example\'s');
    assert.equal(getWhoAmI(), null);
  });

  it('does not record a response against a Connect user that appeared while it was in flight', async () => {
    assertHomeIsSandboxed();
    writeCfg({ apiKey: KEY_A });
    const api = commandApi();
    stubOne({ during: () => fs.writeFileSync('.onerc', 'ONE_CONNECT_USER_ID=cu_123\n') });

    assert.deepEqual(await ensureWhoAmI(api), WHOAMI_A);
    const after = readCfg();
    assert.equal(after.whoami, undefined, 'the key\'s own record must not be stored as cu_123\'s');
    assert.equal(after.whoamiConnectUserId, undefined);
  });

  // ── `one init`: the menu's own key keeps its record ─────────────────

  it('serves the config key\'s record to a caller that names that key, whatever ONE_SECRET holds', () => {
    assertHomeIsSandboxed();
    seedKeyA();
    process.env.ONE_SECRET = KEY_B;

    // `one init` → add connection, managing the config's key A.
    assert.deepEqual(getWhoAmI(whoAmIContext(KEY_A)), WHOAMI_A);
    // Isolation holds in the other direction.
    assert.equal(getWhoAmI(whoAmIContext(KEY_B)), null);
    assert.equal(getWhoAmI(), null);
  });

  // ── Scope precedence is unchanged ───────────────────────────────────

  it('binds a project config\'s record to the project key, not the global one', () => {
    assertHomeIsSandboxed();
    seedKeyA(); // global: key A + record A
    const projectPath = getProjectConfigPath();
    fs.mkdirSync(path.dirname(projectPath), { recursive: true });
    fs.writeFileSync(
      projectPath,
      JSON.stringify({ apiKey: KEY_B, installedAgents: [], createdAt: 'now', whoami: WHOAMI_B, whoamiApiBase: getApiBase() }),
    );

    assert.deepEqual(getWhoAmI(), WHOAMI_B, 'project config wins, with its own record');

    process.env.ONE_SECRET = KEY_A;
    assert.equal(getWhoAmI(), null, 'env key A must not be served the project key\'s record');

    updateWhoAmI(WHOAMI_A, whoAmIContext(KEY_A));
    assert.deepEqual(JSON.parse(fs.readFileSync(projectPath, 'utf-8')).whoami, WHOAMI_B);
    assert.deepEqual(readCfg().whoami, WHOAMI_A, 'the global file is not written through the project scope');
  });

  it('still withholds the record for another Connect user of the same key', () => {
    assertHomeIsSandboxed();
    seedKeyA();
    process.env.ONE_CONNECT_USER_ID = 'cu_someone';
    assert.equal(getWhoAmI(), null);
  });
});
