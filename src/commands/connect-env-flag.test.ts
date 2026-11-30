import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Command } from 'commander';

import { program } from '../cli.js';

// Node 24 reads `--env-file` anywhere on the command line, even after the
// script, and exits 9 ("not found") when the file doesn't exist yet: before
// `one` starts. So `one connect create --env-file apps/gmail/.env`, the
// command our own skill showed, never ran. The flag is now `--env`; the old
// name still works (when the file exists) for scripts that use it.

function sub(parent: Command, name: string): Command {
  const found = parent.commands.find((c) => c.name() === name);
  assert.ok(found, `expected a "${name}" command`);
  return found;
}

const create = sub(sub(program, 'connect'), 'create');

describe('connect create --env', () => {
  it('takes --env and documents it, keeping --env-file out of the help', () => {
    const env = create.options.find((o) => o.long === '--env');
    assert.ok(env, 'connect create must accept --env');
    assert.equal(env.attributeName(), 'env');
    assert.equal(env.hidden, false);

    const legacy = create.options.find((o) => o.long === '--env-file');
    assert.ok(legacy, 'the old name must still parse');
    assert.equal(legacy.hidden, true);
    assert.ok(!create.helpInformation().includes('--env-file'));
  });

  it('reads either name as the env file', () => {
    // parseOptions reads the flags without running the command or its hooks.
    create.parseOptions(['--env', 'apps/gmail/.env', '--no-open']);
    assert.equal(create.opts().env, 'apps/gmail/.env');
    assert.equal(create.opts().open, false);
    create.parseOptions(['--env-file', '.env.local']);
    assert.equal(create.opts().envFile, '.env.local');
  });
});
