import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { OneApi } from './api.js';
import { connectRefusalOf, describeRefusal, parseOneError } from './refusal.js';

const USER = 'cu_0123456789abcdef';

/** The bodies pica-v2 sends today (core/src/domain/credential/error.rs, common/src/error/mod.rs). */
const oneError = (status: number, message: string) =>
  JSON.stringify({
    correlationId: '6b3c2e9a-41d7-4c55-9a0e-2f8e1d7c9b10',
    key: 'secret_middleware_error',
    message,
    type: 'secret_middleware_error',
    status,
  });
const REVOKED = oneError(403, 'No live grant connects this application to that user. Ask the user to connect again.');
const PAUSED = oneError(403, 'This application has been deactivated.');
const BAD_KEY = oneError(401, 'Authentication required');

describe('parseOneError', () => {
  it("reads One's own error body", () => {
    assert.deepEqual(parseOneError(PAUSED), {
      type: 'secret_middleware_error',
      key: 'secret_middleware_error',
      message: 'This application has been deactivated.',
      correlationId: '6b3c2e9a-41d7-4c55-9a0e-2f8e1d7c9b10',
    });
  });

  it("leaves a connected app's own error alone", () => {
    assert.equal(parseOneError('{"error":{"code":400,"message":"Invalid label"}}'), null);
    assert.equal(parseOneError('{"message":"insufficient scope"}'), null);
    assert.equal(parseOneError('403 Forbidden'), null);
    assert.equal(parseOneError('[]'), null);
  });
});

describe('connectRefusalOf', () => {
  it('tells the four Connect refusals apart by status and message', () => {
    assert.equal(connectRefusalOf(403, REVOKED), 'revoked');
    assert.equal(connectRefusalOf(403, PAUSED), 'paused');
    assert.equal(connectRefusalOf(401, BAD_KEY), 'bad-key');
    assert.equal(connectRefusalOf(401, '401 Unauthorized'), 'bad-key');
    assert.equal(connectRefusalOf(403, '403 Forbidden'), 'outside-grant');
    assert.equal(connectRefusalOf(403, ' 403 Forbidden\n'), 'outside-grant');
  });

  it('names nothing for any other answer', () => {
    assert.equal(connectRefusalOf(401, oneError(401, 'The connect user id is not in the expected format.')), null);
    assert.equal(connectRefusalOf(500, oneError(500, 'Connect is currently unavailable. Try again shortly.')), null);
    assert.equal(connectRefusalOf(403, '{"message":"insufficient scope"}'), null);
    assert.equal(connectRefusalOf(404, 'Not Found'), null);
  });
});

describe('describeRefusal', () => {
  it('gives each Connect refusal its own next step, with the reference', () => {
    assert.match(describeRefusal(403, REVOKED, USER), /^One refused this: no live grant connects the app to cu_0123456789abcdef\. .*Ask them to connect again\. \(ref 6b3c2e9a\)$/);
    assert.match(describeRefusal(403, PAUSED, USER), /the app is paused.*Resume it in One/);
    assert.match(describeRefusal(401, BAD_KEY, USER), /^One did not accept the Connect key\./);
    assert.match(describeRefusal(403, '403 Forbidden', USER), /^One refused this for cu_0123456789abcdef: it is outside the grant they gave the app\./);
  });

  it("shows One's message instead of its JSON, for any key", () => {
    assert.equal(describeRefusal(401, BAD_KEY, null), 'Authentication required (ref 6b3c2e9a)');
    const description = describeRefusal(403, REVOKED, null);
    assert.ok(!description.includes('{'), description);
  });

  it('leaves every other body as it came', () => {
    const appError = '{"error":{"code":400,"message":"Invalid label"}}';
    assert.equal(describeRefusal(400, appError, USER), appError);
    assert.equal(describeRefusal(403, '403 Forbidden', null), '403 Forbidden');
    assert.equal(describeRefusal(502, '', null), 'HTTP 502');
  });
});

describe('OneApi refusals', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("throws the plain sentence, never One's JSON", async () => {
    const refuse = (status: number, body: string) => {
      globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch;
    };
    const grant = new OneApi('sk_live_connect', 'https://api.test/v1', {}, USER);
    refuse(403, REVOKED);
    await assert.rejects(grant.whoami(), (error: Error) => /Ask them to connect again/.test(error.message) && !error.message.includes('{'));
    refuse(403, PAUSED);
    await assert.rejects(grant.whoami(), /the app is paused/);
    refuse(401, BAD_KEY);
    await assert.rejects(grant.whoami(), /did not accept the Connect key/);
  });
});
