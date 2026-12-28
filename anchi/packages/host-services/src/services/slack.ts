import { z } from 'zod';
import { ControlError } from '../control/protocol.ts';

/**
 * The Slack operations an agent may ask for, with a bot token: the same as services/slack.py on a
 * remote server. Nothing of Slack's answer passes unshaped, and its errors become fixed codes.
 */
export const SLACK_HOST = 'slack.com';

/** One request to Slack's Web API with the token added; the parsed answer. */
export type SlackCall = (
  method: 'GET' | 'POST',
  path: string,
  body: object | null,
) => Promise<Record<string, unknown>>;

const channel = z.string().regex(/^[A-Z0-9]{1,32}$/);
const ts = z.string().regex(/^[0-9]{1,16}\.[0-9]{1,8}$/);
const cursor = z
  .string()
  .regex(/^[A-Za-z0-9_=:-]{1,512}$/)
  .optional();
const page = {
  limit: z.number().int().min(1).max(50),
  oldest: z.number().int().min(0).optional(),
  cursor,
};
const PARAMS = {
  channels: z.strictObject({ limit: z.number().int().min(1).max(200), cursor }),
  history: z.strictObject({ channel, ...page }),
  replies: z.strictObject({ channel, thread_ts: ts, ...page }),
  post: z.strictObject({
    channel,
    text: z.string().min(1).max(4000),
    thread_ts: ts.optional(),
  }),
};
export type SlackRequest = {
  [K in keyof typeof PARAMS]: { op: K; params: z.infer<(typeof PARAMS)[K]> };
}[keyof typeof PARAMS];

/** Checks an operation and its parameters; anything unknown is refused. */
export function slackRequest(op: unknown, params: unknown): SlackRequest {
  if (typeof op !== 'string' || !Object.hasOwn(PARAMS, op))
    throw new ControlError('OPERATION_DENIED');
  const parsed = PARAMS[op as keyof typeof PARAMS].safeParse(params);
  if (!parsed.success)
    throw new ControlError(
      `BAD_${String(parsed.error.issues[0]?.path[0] ?? 'REQUEST').toUpperCase()}`,
    );
  return { op, params: parsed.data } as SlackRequest;
}

const ERRORS: Record<string, string> = {
  not_in_channel: 'NOT_IN_CHANNEL',
  channel_not_found: 'NOT_IN_CHANNEL',
  thread_not_found: 'THREAD_NOT_FOUND',
  invalid_auth: 'REAUTH_REQUIRED',
  token_revoked: 'REAUTH_REQUIRED',
  account_inactive: 'REAUTH_REQUIRED',
  missing_scope: 'MISSING_SCOPE',
  ratelimited: 'PROVIDER_RATE_LIMITED',
};

/** `ok: false` is how Slack fails; its own words are not passed on. */
export function slackResult(answer: Record<string, unknown>): Record<string, unknown> {
  if (answer.ok === true) return answer;
  const error = String(answer.error);
  throw new ControlError(Object.hasOwn(ERRORS, error) ? ERRORS[error]! : 'PROVIDER_REJECTED');
}

const TEXT_MAX = 4000;
/** One answer is one line the agent's tool reads. */
const MESSAGES_MAX_BYTES = 46_000;
const list = (v: unknown) =>
  (Array.isArray(v) ? v : []).filter(
    (x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object',
  );

/** Where the next page starts; Slack sends an empty string on the last one. */
function nextCursor(answer: Record<string, unknown>): string | null {
  const next = (answer.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
  return typeof next === 'string' && next ? next : null;
}

function messages(answer: Record<string, unknown>, limit: number) {
  const out: Record<string, unknown>[] = [];
  let bytes = 0;
  let clipped = false;
  for (const m of list(answer.messages).slice(0, limit)) {
    const text = String(m.text ?? '');
    const item = {
      ts: String(m.ts ?? ''),
      user: String(m.user ?? ''),
      text: text.slice(0, TEXT_MAX),
      ...(m.thread_ts ? { thread_ts: String(m.thread_ts) } : {}),
    };
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > MESSAGES_MAX_BYTES) {
      clipped = true;
      break;
    }
    clipped ||= text.length > TEXT_MAX;
    out.push(item);
  }
  return {
    messages: out,
    untrusted_content: true,
    truncated: clipped || answer.has_more === true,
    next_cursor: clipped ? null : nextCursor(answer),
  };
}

export async function runSlack(request: SlackRequest, call: SlackCall): Promise<object> {
  const get = (method: string, params: object) =>
    call(
      'GET',
      `/api/${method}?${new URLSearchParams(
        Object.entries(params).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])),
      )}`,
      null,
    ).then(slackResult);
  switch (request.op) {
    case 'channels': {
      // The bot's own conversations; conversations.list pages through the whole workspace's.
      const answer = await get('users.conversations', {
        types: 'public_channel,private_channel',
        exclude_archived: true,
        ...request.params,
      });
      return {
        channels: list(answer.channels)
          .slice(0, request.params.limit)
          .map((c) => ({ id: String(c.id), name: String(c.name ?? '').slice(0, 200) })),
        untrusted_content: true,
        next_cursor: nextCursor(answer),
      };
    }
    case 'history':
      return messages(await get('conversations.history', request.params), request.params.limit);
    case 'replies': {
      const { thread_ts, ...rest } = request.params;
      return messages(
        await get('conversations.replies', { ...rest, ts: thread_ts }),
        // The thread's first message comes on top of the limit.
        request.params.limit + 1,
      );
    }
    case 'post': {
      const answer = slackResult(await call('POST', '/api/chat.postMessage', request.params));
      return { ts: String(answer.ts ?? ''), channel: String(answer.channel ?? '') };
    }
  }
}
