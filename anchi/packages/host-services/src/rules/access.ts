import type { Decision, Headers } from './decide.ts';
import { graphqlMutation, isWrite } from './writes.ts';

/**
 * What a sandbox may do with a connector, below everything: `read` refuses every write, and
 * `comment` (GitHub) also lets it comment on one pull request. Unlike `ask`, nothing waits for
 * the user, and what cannot be read for certain counts as a write.
 */
export type AccessLevel = 'read' | 'comment';

export interface Access {
  levels: Readonly<Record<string, AccessLevel>>;
  /** The pull request `comment` is for, as `owner/repo#number`. */
  commentOn: string | null;
}

export interface AccessRequest {
  method: string;
  path: string;
  headers: Headers;
  body: Buffer;
  /** The body was not read: too large, or a push decided on its headers. */
  unread: boolean;
}

export const PULL_REQUEST = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#([1-9]\d{0,9})$/;

/** Why the request is refused at the connector's level, or null. */
export function accessRefusal(access: Access, d: Decision, r: AccessRequest): string | null {
  const grant = d.rule?.grant;
  if (!grant || !Object.hasOwn(access.levels, grant)) return null;
  const level = access.levels[grant];
  if (!r.unread && reads(d, r)) return null;
  if (level === 'comment' && grant === 'github' && !r.unread && comments(access.commentOn, d, r))
    return null;
  return level === 'comment'
    ? `this task may only read ${grant} and comment on ${access.commentOn ?? 'no pull request'}, through the REST API (gh api repos/…/pulls/…/reviews with event COMMENT, or …/issues/…/comments)`
    : `this task may only read ${grant}`;
}

function reads(d: Decision, r: AccessRequest): boolean {
  const { method, path, body } = r;
  const get = method === 'GET' || method === 'HEAD';
  switch (d.rule!.name) {
    case 'github-git':
      return get || path.endsWith('/git-upload-pack');
    case 'github-api':
      return get || (method === 'POST' && path === '/graphql' && graphqlReads(body));
    case 'linear':
      return method === 'POST' && path === '/graphql' && graphqlReads(body);
    case 'aws':
      return awsReads(d, r);
    default:
      return !isWrite(d, method, path, body);
  }
}

const graphqlReads = (body: Buffer) => jsonObject(body) !== null && !graphqlMutation(body);

/**
 * Comments on `pull` and reviews of it that neither approve nor request changes. Only over
 * REST: a GraphQL mutation names the pull request by an id that says nothing.
 */
function comments(pull: string | null, d: Decision, r: AccessRequest): boolean {
  const target = PULL_REQUEST.exec(pull ?? '');
  if (!target || d.rule!.name !== 'github-api' || r.method !== 'POST') return false;
  if (Object.keys(r.headers).some((h) => h.includes('method-override'))) return false;
  const path =
    /^\/repos\/([^/?#%]+\/[^/?#%]+)\/(issues|pulls)\/(\d+)\/(comments|comments\/\d+\/replies|reviews|reviews\/\d+\/events)$/.exec(
      r.path,
    );
  if (!path || path[1]!.toLowerCase() !== target[1]!.toLowerCase() || path[3] !== target[2])
    return false;
  const body = jsonObject(r.body);
  if (!body) return false;
  if (path[2] === 'issues') return path[4] === 'comments';
  return path[4]!.startsWith('comments') || body.event === 'COMMENT';
}

/**
 * The JSON object in `body`, or null. One with a key twice is refused: which of the two counts
 * is up to the reader, and upstream may not read it as this proxy does.
 */
export function jsonObject(body: Buffer): Record<string, unknown> | null {
  const text = body.toString('utf8');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // Valid JSON from here on, so strings and brackets are all there is to follow.
  let depth = 0;
  let keys = 0;
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/g)) {
    if ('{['.includes(m[0])) depth++;
    else if ('}]'.includes(m[0])) depth--;
    else if (m[1] && depth === 1) keys++;
  }
  return keys === Object.keys(value).length ? (value as Record<string, unknown>) : null;
}

const AWS_READS =
  /^(Get|List|Describe|Filter|Search|Lookup|Head|Query$|Scan$|BatchGet|Select|Check|Validate|Estimate|Preview|Simulate|View|StartQuery$|StopQuery$)/;
/** Reads that hand out a secret or a credential: with one, a task is no longer limited to reads. */
const AWS_SECRETS =
  /^(secretsmanager:.*GetSecretValue|ssm:GetParameter|sts:Get(SessionToken|FederationToken)|.*:(Batch)?Get\w*(AuthorizationToken|Credentials|PasswordData|LoginPassword))/i;

/**
 * One operation, named in the one place its protocol names it. A service ignores the places it
 * does not use, so a request that names two could be read here as one and there as the other.
 */
function awsReads(d: Decision, r: AccessRequest): boolean {
  const service = (d.op ?? '').split(':', 1)[0]!;
  const get = r.method === 'GET' || r.method === 'HEAD';
  const [path = '', query] = r.path.split(/\?(.*)/s);
  const target = r.headers['x-amz-target'];
  const inQuery = new URLSearchParams(query ?? '').getAll('Action');
  const read = (op: string) => AWS_READS.test(op) && !AWS_SECRETS.test(`${service}:${op}`);
  if (service === 's3') return get && !target && !inQuery.length;
  if (get) {
    if (target || inQuery.length > 1) return false;
    if (inQuery.length) return read(inQuery[0]!);
    return !/\/(secrets?|parameters?|credentials?|authorization-token)(\/|$)/i.test(path);
  }
  if (r.method !== 'POST' || query !== undefined) return false;
  const rpc = /^\/service\/[A-Za-z0-9_.]+\/operation\/([A-Za-z0-9]+)$/.exec(path);
  if (rpc) return !target && read(rpc[1]!);
  if (path !== '/') return false;
  if (target)
    return (
      /^[\w.-]+$/.test(target) && jsonObject(r.body) !== null && read(target.split('.').at(-1)!)
    );
  const inBody = new URLSearchParams(r.body.toString('utf8')).getAll('Action');
  return inBody.length === 1 && read(inBody[0]!);
}
