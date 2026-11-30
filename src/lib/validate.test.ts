import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { injectsConnectionKey, validateActionInput } from './validate.js';
import type { ActionDetails } from './types.js';

// Gmail's composed "List and View Email Threads": a POST tagged `custom`
// whose body schema requires the connection key, which the CLI adds itself.
const composed = (method = 'POST'): ActionDetails => ({
  _id: 'conn_mod_def::GGSNlnppgZ0::qk3CudDWTVKPY7hpPVCqLQ',
  title: 'List and View Email Threads',
  path: '/gmail/threads',
  method,
  tags: ['custom', 'human-verified'],
  ioSchema: {
    inputSchema: {
      type: 'object',
      properties: {
        body: {
          type: 'object',
          required: ['connectionKey', 'maxResults'],
          properties: { connectionKey: { type: 'string' }, maxResults: { type: 'number', description: 'How many threads' } },
        },
      },
    },
  } as ActionDetails['ioSchema'],
});

describe('injectsConnectionKey', () => {
  it('is true for a composed action sent with a body, as the request builder adds it', () => {
    assert.equal(injectsConnectionKey(composed()), true);
    assert.equal(injectsConnectionKey(composed('GET')), false);
    assert.equal(injectsConnectionKey({ ...composed(), tags: ['human-verified'] }), false);
    assert.equal(injectsConnectionKey({ ...composed(), tags: undefined }), false);
  });
});

describe('validateActionInput', () => {
  it("doesn't ask for the connection key the CLI adds itself", () => {
    assert.deepEqual(validateActionInput(composed(), { data: { maxResults: 5 } }), { valid: true });
  });

  it('still asks for every other required parameter', () => {
    const result = validateActionInput(composed(), { data: {} });
    assert.equal(result.valid, false);
    assert.deepEqual(result.valid ? [] : result.missing.map((m) => m.param), ['maxResults']);
  });

  it('asks for connectionKey where the CLI does not add it', () => {
    const plain = { ...composed(), tags: [] };
    const result = validateActionInput(plain, { data: { maxResults: 5 } });
    assert.deepEqual(result.valid ? [] : result.missing.map((m) => `${m.flag} ${m.param}`), ['-d connectionKey']);
  });
});
