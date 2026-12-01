import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  actionName,
  actionNames,
  buildHandoff,
  encodeHandoff,
  clientFields,
  connectorRule,
  findConfigFile,
  commonJsConfigError,
  isCommonJsSyntaxError,
  loadConfigFile,
  readEnvValue,
  renderTypes,
  resolveActions,
  removeEnvKeys,
  upsertEnv,
  validateConfig,
  writeSetupEnv,
} from './connect-app.js';

describe('actionName', () => {
  it('camel-cases a title', () => {
    assert.equal(actionName('Send Email'), 'sendEmail');
    assert.equal(actionName('List and View Email Threads'), 'listAndViewEmailThreads');
    assert.equal(actionName('GET a contact (v2)'), 'getAContactV2');
  });
});

describe('actionNames', () => {
  it('leaves out a name two actions share, so a name never picks one silently', () => {
    const names = actionNames([
      { systemId: 'conn_mod_def::a', title: 'Send Email' },
      { systemId: 'conn_mod_def::b', title: 'List Labels' },
      { systemId: 'conn_mod_def::c', title: 'list labels' },
    ]);
    assert.deepEqual([...names.entries()], [['sendEmail', 'conn_mod_def::a']]);
  });
});

describe('resolveActions', () => {
  const names = new Map([['sendEmail', 'conn_mod_def::a']]);
  const ids = new Set(['conn_mod_def::a', 'conn_mod_def::b']);

  it('turns names and known ids into ids, once each', () => {
    assert.deepEqual(resolveActions(['sendEmail', 'conn_mod_def::b', 'conn_mod_def::a'], names, ids), {
      ids: ['conn_mod_def::a', 'conn_mod_def::b'],
    });
  });

  it('names everything that did not match', () => {
    assert.deepEqual(resolveActions(['sendEmails', 'conn_mod_def::zzz'], names, ids), {
      unknown: ['sendEmails', 'conn_mod_def::zzz'],
    });
  });
});

describe('connectorRule', () => {
  it('maps each level to the methods the dashboard writes', () => {
    assert.deepEqual(connectorRule(7, { access: 'read-only' }).methods, ['GET']);
    assert.deepEqual(connectorRule(7, { access: 'read-write' }).methods, ['GET', 'POST', 'PUT', 'PATCH']);
    assert.deepEqual(connectorRule(7, { access: 'full-access' }), {
      type: 'connectionDefinition',
      connectionDefinitionId: 7,
      methods: null,
      actionIds: null,
    });
  });

  it('narrows a custom ask to its actions', () => {
    assert.deepEqual(connectorRule(7, { access: 'custom', actions: ['sendEmail'] }, ['conn_mod_def::a']), {
      type: 'connectionDefinition',
      connectionDefinitionId: 7,
      methods: null,
      actionIds: ['conn_mod_def::a'],
    });
  });
});

describe('clientFields', () => {
  it('sends only what the file sets, branding as the frontend spec', () => {
    assert.deepEqual(
      clientFields({
        name: ' Mastra ',
        redirectUris: ['http://localhost:3000/api/one/callback'],
        reason: 'Mastra plans your day',
        branding: { panelColor: '#A02235', buttonColor: '#6A2557' },
        ask: 'everything',
      }),
      {
        name: 'Mastra',
        redirectUris: ['http://localhost:3000/api/one/callback'],
        consentReason: 'Mastra plans your day',
        frontend: { panelColor: '#A02235', buttonColor: '#6A2557', cobrandEmail: false },
      }
    );
  });
});

describe('validateConfig', () => {
  it('accepts a complete config', () => {
    const result = validateConfig({
      name: 'Mastra',
      redirectUris: ['https://app.mastra.ai/api/one/callback'],
      ask: { gmail: { access: 'custom', actions: ['sendEmail'] }, linear: { access: 'read-write' } },
    });
    assert.ok('config' in result);
  });

  it('accepts an app that asks for everything', () => {
    const result = validateConfig({ name: 'Agent', redirectUris: ['http://localhost:3000/cb'], ask: 'everything' });
    assert.ok('config' in result);
  });

  it('needs ask: a map of tools or "everything"', () => {
    const base = { name: 'Agent', redirectUris: ['http://localhost:3000/cb'] };
    for (const ask of [undefined, 'all', {}, []]) {
      const result = validateConfig({ ...base, ask });
      assert.ok('errors' in result, `ask ${JSON.stringify(ask)} should be refused`);
      assert.match(result.errors[0], /ask/);
    }
  });

  it('lists every problem at once', () => {
    const result = validateConfig({
      name: '',
      redirectUris: ['localhost:3000/callback'],
      branding: { panelColor: 'red', buttonColor: '#6A2557' },
      ask: { gmail: { access: 'custom', actions: [] }, linear: { access: 'write' } },
    });
    assert.ok('errors' in result);
    assert.equal(result.errors.length, 5);
  });
});

describe('removeEnvKeys', () => {
  it('drops the key and keeps every other line', () => {
    assert.equal(
      removeEnvKeys('# app\nONE_CLIENT_ID=a\nONE_PERMISSION_SET=ps-1\nDATABASE_URL=x\n', ['ONE_PERMISSION_SET']),
      '# app\nONE_CLIENT_ID=a\nDATABASE_URL=x\n'
    );
    assert.equal(removeEnvKeys('ONE_CLIENT_ID=a\nONE_PERMISSION_SET=ps-1', ['ONE_PERMISSION_SET']), 'ONE_CLIENT_ID=a\n');
    assert.equal(removeEnvKeys('ONE_CLIENT_ID=a\n', ['ONE_PERMISSION_SET']), 'ONE_CLIENT_ID=a\n');
  });
});

describe('upsertEnv', () => {
  it('replaces in place, keeps other lines, and appends what is missing', () => {
    const before = '# app\nDATABASE_URL=postgres://x\nONE_CLIENT_ID=old\n';
    assert.equal(
      upsertEnv(before, { ONE_CLIENT_ID: 'new', ONE_REDIRECT_URI: 'http://localhost:3000/api/one/callback' }),
      '# app\nDATABASE_URL=postgres://x\nONE_CLIENT_ID=new\nONE_REDIRECT_URI=http://localhost:3000/api/one/callback\n'
    );
  });

  it('never clears a secret already pasted in', () => {
    const before = 'ONE_CLIENT_SECRET=one_secret_kept';
    assert.equal(
      upsertEnv(before, { ONE_CLIENT_SECRET: null, ONE_CONNECT_KEY: null }),
      'ONE_CLIENT_SECRET=one_secret_kept\nONE_CONNECT_KEY=\n'
    );
    assert.equal(readEnvValue('ONE_CLIENT_ID="abc"\n', 'ONE_CLIENT_ID'), 'abc');
  });
});

const CONFIG_IMPORTING_SDK =
  'import { defineConnectApp } from "@withone/connect/config";\nexport default defineConnectApp({ name: "Mastra" });\n';

describe('config files', () => {
  it('finds and loads an .mjs config', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-connect-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'one.connect.mjs'),
        'export default { name: "Mastra", redirectUris: ["http://localhost:3000/api/one/callback"] };\n'
      );
      const file = findConfigFile(dir);
      assert.equal(file, path.join(dir, 'one.connect.mjs'));
      assert.deepEqual(await loadConfigFile(file!), {
        name: 'Mastra',
        redirectUris: ['http://localhost:3000/api/one/callback'],
      });
      assert.equal(findConfigFile(dir, 'missing.ts'), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Two projects, not one: Node 22 caches a failed import of the same
  // file, so a second load in one project would replay the first error.
  it('says to install the SDK when the project has none', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-connect-'));
    try {
      const file = path.join(dir, 'one.connect.mjs');
      fs.writeFileSync(file, CONFIG_IMPORTING_SDK);
      await assert.rejects(loadConfigFile(file), /isn't installed in this project\. Run `npm i @withone\/connect` first/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says to upgrade an SDK older than 0.19.0, which has no /config', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-connect-'));
    try {
      const sdk = path.join(dir, 'node_modules', '@withone', 'connect');
      fs.mkdirSync(sdk, { recursive: true });
      fs.writeFileSync(
        path.join(sdk, 'package.json'),
        JSON.stringify({ name: '@withone/connect', version: '0.18.0', exports: { '.': './index.js' } })
      );
      const file = path.join(dir, 'one.connect.mjs');
      fs.writeFileSync(file, CONFIG_IMPORTING_SDK);
      await assert.rejects(loadConfigFile(file), /older than 0\.19\.0.*npm i @withone\/connect@latest/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('renderTypes', () => {
  it('augments the registry with every tool and the asked tools’ action names', () => {
    const text = renderTypes(['linear', 'gmail'], { gmail: ['sendEmail', 'createDraft'] });
    assert.match(text, /declare module "@withone\/connect\/config"/);
    assert.match(text, /tools: "gmail" \| "linear";/);
    assert.match(text, /"gmail": "createDraft" \| "sendEmail";/);
  });
});

describe('handoff', () => {
  const config = {
    name: ' Mastra ',
    redirectUris: ['http://localhost:3000/api/one/callback'],
    reason: 'Plans your day',
  };

  it('carries the app fields and the resolved tools', () => {
    const rule = connectorRule(7, { access: 'read-only' });
    assert.deepEqual(buildHandoff({ ...config, ask: { linear: { access: 'read-only' } } }, [rule]), {
      v: 2,
      app: { name: 'Mastra', redirectUris: config.redirectUris, consentReason: 'Plans your day' },
      ask: { kind: 'tools', rules: [rule] },
    });
  });

  it('says so when the app asks for everything', () => {
    assert.deepEqual(buildHandoff({ ...config, ask: 'everything' }, []).ask, { kind: 'everything' });
  });

  it('encodes as deflated base64url JSON that inflates back', () => {
    const handoff = buildHandoff({ ...config, ask: 'everything' }, []);
    const encoded = encodeHandoff(handoff);
    assert.match(encoded, /^[A-Za-z0-9_-]+$/);
    const json = zlib.inflateRawSync(Buffer.from(encoded, 'base64url')).toString('utf8');
    assert.deepEqual(JSON.parse(json), handoff);
  });

  it('roughly halves a long list of action ids', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `conn_mod_def::GJ7Km${i}Q::C4xVtTCm${i}TjeKrcf-4UV9Iw`);
    const handoff = buildHandoff({ ...config, ask: { linear: { access: 'custom', actions: ids } } }, [
      connectorRule(7, { access: 'custom', actions: ids }, ids),
    ]);
    const plain = Buffer.from(JSON.stringify(handoff)).toString('base64url').length;
    assert.ok(encodeHandoff(handoff).length < plain / 2);
  });
});

describe('writeSetupEnv', () => {
  // The setup page shows a new app's two secrets once and tells the person to
  // paste them into the env file while the command waits. Writing from the
  // text read when the command started put the file back and lost them.
  it('keeps secrets pasted into the file while the command waited', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-connect-'));
    const envFile = path.join(dir, '.env');
    try {
      fs.writeFileSync(envFile, 'DATABASE_URL=postgres://x\n');
      // ...the person approves, then pastes from the page before the CLI writes:
      fs.appendFileSync(envFile, 'ONE_CLIENT_SECRET=one_secret_pasted\nONE_CONNECT_KEY=sk_live_pasted\n');
      writeSetupEnv(envFile, {
        clientId: 'f305b9fc',
        redirectUri: 'http://localhost:3000/api/one/callback',
        permissionSetId: null,
        created: true,
        asksForEverything: true,
      });
      assert.equal(
        fs.readFileSync(envFile, 'utf8'),
        'DATABASE_URL=postgres://x\nONE_CLIENT_SECRET=one_secret_pasted\nONE_CONNECT_KEY=sk_live_pasted\n' +
          'ONE_CLIENT_ID=f305b9fc\nONE_REDIRECT_URI=http://localhost:3000/api/one/callback\n'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds empty secret lines for a new app when nothing was pasted, and drops a stale set for "everything"', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-connect-'));
    const envFile = path.join(dir, 'apps', 'gmail', '.env');
    try {
      writeSetupEnv(envFile, { clientId: 'c1', redirectUri: 'http://x/cb', permissionSetId: 'ps1', created: true, asksForEverything: false });
      assert.equal(
        fs.readFileSync(envFile, 'utf8'),
        'ONE_CLIENT_ID=c1\nONE_REDIRECT_URI=http://x/cb\nONE_PERMISSION_SET=ps1\nONE_CLIENT_SECRET=\nONE_CONNECT_KEY=\n'
      );
      writeSetupEnv(envFile, { clientId: 'c1', redirectUri: 'http://x/cb', permissionSetId: null, created: false, asksForEverything: true });
      assert.equal(fs.readFileSync(envFile, 'utf8'), 'ONE_CLIENT_ID=c1\nONE_REDIRECT_URI=http://x/cb\nONE_CLIENT_SECRET=\nONE_CONNECT_KEY=\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a config in a CommonJS project', () => {
  // npm 11 writes "type": "commonjs" into a new package.json, where Node
  // loads a .ts or .js file that uses `import` as CommonJS and fails with
  // "Cannot use import statement outside a module". The skill's own example
  // config failed that way in a fresh project.
  const CONFIG = 'import path from "node:path";\nexport default { name: path.basename("/x/Acme"), redirectUris: ["http://localhost:3000/cb"], ask: "everything" };\n';

  // The tests run under tsx, which loads any file as a module, so plain Node
  // is asked directly: this is what the built CLI meets in such a project.
  for (const name of ['one.connect.ts', 'one.connect.js']) {
    it(`plain Node fails to load ${name} there with the error the CLI explains`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-connect-'));
      try {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', type: 'commonjs' }));
        fs.writeFileSync(path.join(dir, name), CONFIG);
        const script = `import(${JSON.stringify(pathToFileURL(path.join(dir, name)).href)}).then(() => console.log("loaded"), (e) => console.log(e.name + ": " + e.message.split("\\n")[0]))`;
        const out = execFileSync(process.execPath, ['--no-warnings', '-e', script], {
          env: { ...process.env, NODE_OPTIONS: '' },
          encoding: 'utf8',
        }).trim();
        assert.equal(out, 'SyntaxError: Cannot use import statement outside a module');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('says to rename a .ts config to .mts and a .js one to .mjs', () => {
    const error = new SyntaxError('Cannot use import statement outside a module');
    assert.match(commonJsConfigError('/app/one.connect.ts', error)?.message ?? '', /as CommonJS.*Rename it to one\.connect\.mts/);
    assert.match(commonJsConfigError('/app/one.connect.js', error)?.message ?? '', /Rename it to one\.connect\.mjs/);
    assert.equal(commonJsConfigError('/app/one.connect.mts', error), null);
    assert.equal(commonJsConfigError('/app/one.connect.ts', new SyntaxError('Unexpected end of input')), null);
  });

  it(`loads the renamed ${'one.connect.mts'} in the same project`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-connect-'));
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', type: 'commonjs' }));
      fs.writeFileSync(path.join(dir, 'one.connect.mts'), CONFIG);
      assert.deepEqual(await loadConfigFile(path.join(dir, 'one.connect.mts')), {
        name: 'Acme',
        redirectUris: ['http://localhost:3000/cb'],
        ask: 'everything',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("knows Node's CommonJS errors from every other failure", () => {
    assert.equal(isCommonJsSyntaxError(new SyntaxError('Cannot use import statement outside a module')), true);
    assert.equal(isCommonJsSyntaxError(new SyntaxError("Unexpected token 'export'")), true);
    assert.equal(isCommonJsSyntaxError(new SyntaxError('Unexpected end of input')), false);
    assert.equal(isCommonJsSyntaxError(new Error('Cannot use import statement outside a module')), false);
  });
});

