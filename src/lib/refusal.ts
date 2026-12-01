/**
 * What a refusal from One means, in words a person or an agent can act on.
 *
 * One answers its own errors with a JSON body (`{type, status, key, message,
 * correlationId}`). Printed raw, that body reads like a crash, so the CLI
 * shows its `message` and a short reference instead. A body in any other
 * shape (a connected app's own error, relayed by passthrough) is left as it
 * came: it is the app's answer, not One's.
 *
 * A Connect key acting for a user (`ONE_CONNECT_USER_ID`) gets four answers
 * that all mean "refused", and each needs a different fix, so each gets its
 * own sentence. One tells them apart only by status and message:
 *
 * | Case          | Status | Body                                             |
 * |---------------|--------|--------------------------------------------------|
 * | revoked       | 403    | JSON "No live grant connects this application…"  |
 * | paused        | 403    | JSON "This application has been deactivated."    |
 * | bad key       | 401    | JSON "Authentication required" (or bare 401)     |
 * | outside grant | 403    | bare "403 Forbidden"                             |
 */

/** One's own error body. */
export interface OneErrorBody {
  type: string;
  key: string;
  message: string;
  correlationId?: string;
}

/** The body as One's own error, or `null` when it is anything else. */
export function parseOneError(text: string): OneErrorBody | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  if (typeof body.message !== 'string' || typeof body.key !== 'string' || typeof body.type !== 'string') return null;
  return {
    type: body.type,
    key: body.key,
    message: body.message,
    correlationId: typeof body.correlationId === 'string' && body.correlationId ? body.correlationId : undefined,
  };
}

export type ConnectRefusal = 'revoked' | 'paused' | 'bad-key' | 'outside-grant';

/** Which of the four Connect refusals this is, or `null` for any other answer. */
export function connectRefusalOf(status: number, text: string): ConnectRefusal | null {
  const bare = text.trim();
  if (status === 403 && bare === '403 Forbidden') return 'outside-grant';
  if (status === 401 && bare === '401 Unauthorized') return 'bad-key';
  const body = parseOneError(text);
  if (!body) return null;
  if (status === 403 && body.message.startsWith('No live grant connects')) return 'revoked';
  if (status === 403 && body.message.startsWith('This application has been deactivated')) return 'paused';
  if (status === 401 && body.message === 'Authentication required') return 'bad-key';
  return null;
}

/** The first eight characters of One's correlation id, for a support question. */
function reference(body: OneErrorBody | null): string {
  return body?.correlationId ? ` (ref ${body.correlationId.slice(0, 8)})` : '';
}

/** The sentence for each Connect refusal; `user` is the `cu_…` id. */
export function connectRefusalMessage(kind: ConnectRefusal, user: string): string {
  switch (kind) {
    case 'revoked':
      return (
        `One refused this: no live grant connects the app to ${user}. ` +
        'They never connected in this environment, or they revoked the app. Ask them to connect again.'
      );
    case 'paused':
      return (
        "One refused this: the app is paused, so it can't act for any user. " +
        'Resume it in One (Developers > Connect) and every grant works again.'
      );
    case 'bad-key':
      return (
        "One did not accept the Connect key. Check that ONE_SECRET is the app's Connect key for this environment. " +
        'A key that was revoked, or whose app was deleted, stops working: make a new one on the app in One.'
      );
    case 'outside-grant':
      return (
        `One refused this for ${user}: it is outside the grant they gave the app. ` +
        '`one list` shows what the grant reaches.'
      );
  }
}

/**
 * The message for a refused call: one sentence per Connect refusal when the
 * key acts for a user, else One's own message with its reference, else the
 * body as it came (or `HTTP <status>` when there was none).
 */
export function describeRefusal(status: number, text: string, connectUser: string | null): string {
  const body = parseOneError(text);
  if (connectUser) {
    const kind = connectRefusalOf(status, text);
    if (kind) return connectRefusalMessage(kind, connectUser) + reference(body);
  }
  if (body) return body.message + reference(body);
  return text || `HTTP ${status}`;
}
