import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeMethodOfAction, AccessDeniedError } from './access-gate.js';
import { flowWritesOf } from './flow-runner.js';
import { OneApi } from './api.js';
import type { ActionDetails } from './types.js';
import type { Flow } from './flow-types.js';

// One reports what an action does to the data (`access`) beside the verb it
// travels on. Gmail's "List and View Emails" is a read sent as POST, so
// asking for --confirm-write there told agents a read "changes data".

describe('writeMethodOfAction', () => {
  it('lets a read sent as POST through, and stops a write sent as GET', () => {
    assert.equal(writeMethodOfAction({ method: 'POST', access: 'read' }), null);
    assert.equal(writeMethodOfAction({ method: 'GET', access: 'read' }), null);
    assert.equal(writeMethodOfAction({ method: 'POST', access: 'write' }), 'POST');
    assert.equal(writeMethodOfAction({ method: 'GET', access: 'write' }), 'GET');
    assert.equal(writeMethodOfAction({ method: 'DELETE', access: 'delete' }), 'DELETE');
  });

  it('still counts a read on a verb One raises to a write, or one overridden to write', () => {
    assert.equal(writeMethodOfAction({ method: 'PUT', access: 'read' }), 'PUT');
    assert.equal(writeMethodOfAction({ method: 'DELETE', access: 'read' }), 'DELETE');
    assert.equal(writeMethodOfAction({ method: 'POST', access: 'read' }, { 'X-HTTP-Method-Override': 'DELETE' }), 'DELETE');
    assert.equal(writeMethodOfAction({ method: 'GET', access: 'read' }, { 'x-http-method-override': 'PATCH' }), 'PATCH');
    assert.equal(writeMethodOfAction({ method: 'POST', access: 'read' }, { 'X-HTTP-Method-Override': 'GET' }), null);
  });

  it('falls back to the verb when the details carry no level', () => {
    assert.equal(writeMethodOfAction({ method: 'POST' }), 'POST');
    assert.equal(writeMethodOfAction({ method: 'GET' }), null);
    assert.equal(writeMethodOfAction({ method: 'post', access: 'unknown' }), 'POST');
  });
});

describe('flowWritesOf with action levels', () => {
  const flow = {
    key: 'inbox',
    name: 'inbox',
    inputs: {},
    steps: [
      { id: 'list', name: 'list', type: 'action', action: { platform: 'gmail', actionId: 'conn_mod_def::list', connectionKey: 'k' } },
      { id: 'send', name: 'send', type: 'action', action: { platform: 'gmail', actionId: 'conn_mod_def::send', connectionKey: 'k' } },
    ],
  } as unknown as Flow;

  it('plans only the real writes when it gets the details', async () => {
    const details: Record<string, { method: string; access: string }> = {
      'conn_mod_def::list': { method: 'POST', access: 'read' },
      'conn_mod_def::send': { method: 'POST', access: 'write' },
    };
    const writes = await flowWritesOf(flow, async (id) => details[id]);
    assert.deepEqual(writes.map((w) => w.where), ['send']);
  });
});

describe('requireWriteConfirmation', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const action = (access: ActionDetails['access']): ActionDetails => ({
    _id: 'conn_mod_def::gmail-list',
    title: 'List and View Emails',
    path: '/gmail/list',
    method: 'POST',
    access,
  });

  it('sends a read sent as POST without --confirm-write', async () => {
    let sent = 0;
    globalThis.fetch = (async () => {
      sent++;
      return new Response('{"messages":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const api = new OneApi('sk_test_k', 'https://api.test/v1', {}, null);
    api.requireWriteConfirmation = true;
    await api.executePassthroughRequest({ platform: 'gmail', actionId: 'conn_mod_def::gmail-list', connectionKey: 'k' }, action('read'));
    assert.equal(sent, 1);
  });

  it('still refuses a write without it', async () => {
    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    const api = new OneApi('sk_test_k', 'https://api.test/v1', {}, null);
    api.requireWriteConfirmation = true;
    await assert.rejects(
      api.executePassthroughRequest({ platform: 'gmail', actionId: 'conn_mod_def::gmail-list', connectionKey: 'k' }, action('write')),
      (error: Error) => error instanceof AccessDeniedError && /needs --confirm-write/.test(error.message),
    );
  });
});
