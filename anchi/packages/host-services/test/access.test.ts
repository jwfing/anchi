import { describe, expect, it } from 'vitest';
import { type Access, accessRefusal, jsonObject } from '../src/rules/access.ts';
import { decide } from '../src/rules/decide.ts';

const PLACEHOLDER = { authorization: 'Bearer anchi-placeholder' };
const scope = (service: string) => ({
  authorization: `AWS4-HMAC-SHA256 Credential=AKIAANCHIPLACEHOLDER/20260102/us-east-1/${service}/aws4_request, SignedHeaders=host, Signature=0`,
});

function allowed(
  access: Access,
  method: string,
  url: string,
  body: string | object = '',
  headers: Record<string, string> = PLACEHOLDER,
  unread = false,
): boolean {
  const { host, pathname, search } = new URL(url);
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const path = pathname + search;
  const d = decide(method, host, path, headers, bytes, ['github', 'linear', 'aws', 'posthog']);
  expect(d.action).toBe('inject');
  return accessRefusal(access, d, { method, path, headers, body: bytes, unread }) === null;
}

const READ: Access = {
  levels: { github: 'read', linear: 'read', aws: 'read', posthog: 'read' },
  commentOn: null,
};
const COMMENT: Access = { levels: { github: 'comment' }, commentOn: 'Acme/app#12' };
const API = 'https://api.github.com';
const git = { authorization: `Basic ${Buffer.from('x:anchi-placeholder').toString('base64')}` };

describe('read', () => {
  it('lets a task clone, read and query', () => {
    const ok = (...a: Parameters<typeof allowed> extends [Access, ...infer R] ? R : never) =>
      expect(allowed(READ, ...a), a.join(' ')).toBe(true);
    ok('GET', 'https://github.com/acme/app.git/info/refs?service=git-upload-pack', '', git);
    ok('POST', 'https://github.com/acme/app.git/git-upload-pack', '0000', git);
    ok('GET', `${API}/repos/acme/app/pulls/12`);
    ok('POST', `${API}/graphql`, {
      query: 'query($query: String!) { search(query: $query) { issueCount } }',
      variables: { query: 'mutation' },
    });
    ok('POST', 'https://api.linear.app/graphql', { query: '{ viewer { id } }' });
  });

  it('refuses every GitHub and Linear write, and what cannot be read for certain', () => {
    const no = (...a: Parameters<typeof allowed> extends [Access, ...infer R] ? R : never) =>
      expect(allowed(READ, ...a), a.join(' ')).toBe(false);
    no('POST', 'https://github.com/acme/app.git/git-receive-pack', '0000', git);
    no('POST', 'https://github.com/acme/app.git/git-receive-pack', '', git, true);
    no('POST', `${API}/repos/acme/app/issues/12/comments`, { body: 'x' });
    no('PUT', `${API}/repos/acme/app/pulls/12/merge`);
    no('POST', `${API}/graphql`, { query: 'mutation { addComment(input: {}) { id } }' });
    no('POST', `${API}/graphql`, '{"query":"mutation { a }","query":"{ viewer { login } }"}');
    no('POST', `${API}/graphql?query=mutation`, { query: '{ viewer { login } }' });
    no('POST', `${API}/graphql`, 'not json');
    no('POST', 'https://api.linear.app/graphql', { query: 'mutation { issueDelete(id: "1") }' });
    no('POST', `${API}/graphql`, { query: '{ viewer { login } }' }, PLACEHOLDER, true);
  });

  it('knows an AWS read by the one place its protocol names the operation', () => {
    const aws = (service: string, method: string, path: string, body = '', more = {}) =>
      allowed(READ, method, `https://${service}.us-east-1.amazonaws.com${path}`, body, {
        ...scope(service),
        ...more,
      });
    const target = (t: string) => ({
      'x-amz-target': t,
      'content-type': 'application/x-amz-json-1.1',
    });
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    expect(aws('logs', 'POST', '/', '{}', target('Logs_20140328.DescribeLogGroups'))).toBe(true);
    expect(aws('logs', 'POST', '/', '{}', target('Logs_20140328.StartQuery'))).toBe(true);
    expect(aws('ec2', 'POST', '/', 'Action=DescribeInstances', form)).toBe(true);
    expect(aws('s3', 'GET', '/bucket/key')).toBe(true);
    expect(aws('lambda', 'GET', '/2015-03-31/functions')).toBe(true);
    expect(
      aws('monitoring', 'POST', '/service/GraniteServiceVersion20100801/operation/GetMetricData'),
    ).toBe(true);

    expect(aws('ec2', 'POST', '/', 'Action=TerminateInstances', form)).toBe(false);
    // A header or parameter the service ignores does not make a write look like a read.
    expect(aws('s3', 'PUT', '/bucket/key', 'x', target('S3.GetObject'))).toBe(false);
    expect(aws('s3', 'PUT', '/bucket/key?Action=GetObject', 'x')).toBe(false);
    expect(
      aws('ec2', 'POST', '/', 'Action=TerminateInstances', target('Ec2.DescribeInstances')),
    ).toBe(false);
    expect(
      aws('ec2', 'POST', '/', 'Action=DescribeInstances&Action=TerminateInstances', form),
    ).toBe(false);
    expect(aws('ec2', 'POST', '/?Action=DescribeInstances', 'Action=RunInstances', form)).toBe(
      false,
    );
    expect(aws('lambda', 'POST', '/2015-03-31/functions/f/invocations', '{}')).toBe(false);
    expect(aws('athena', 'POST', '/', '{}', target('AmazonAthena.StartQueryExecution'))).toBe(
      false,
    );
  });

  it('keeps AWS secrets and credentials out of reach of a reader', () => {
    const post = (service: string, op: string) =>
      allowed(READ, 'POST', `https://${service}.us-east-1.amazonaws.com/`, '{}', {
        ...scope(service),
        'x-amz-target': `X.${op}`,
        'content-type': 'application/x-amz-json-1.1',
      });
    expect(post('secretsmanager', 'ListSecrets')).toBe(true);
    for (const [service, op] of [
      ['secretsmanager', 'GetSecretValue'],
      ['secretsmanager', 'BatchGetSecretValue'],
      ['ssm', 'GetParametersByPath'],
      ['ecr', 'GetAuthorizationToken'],
      ['redshift', 'GetClusterCredentialsWithIAM'],
    ] as const)
      expect(post(service, op), op).toBe(false);
  });
});

describe('comment', () => {
  const reviews = `${API}/repos/acme/app/pulls/12/reviews`;

  it('lets a task comment on its pull request', () => {
    expect(allowed(COMMENT, 'GET', `${API}/repos/acme/app/pulls/12`)).toBe(true);
    expect(allowed(COMMENT, 'POST', reviews, { event: 'COMMENT', body: 'APPROVE "event":' })).toBe(
      true,
    );
    expect(
      allowed(COMMENT, 'POST', `${API}/repos/acme/app/issues/12/comments`, { body: 'x' }),
    ).toBe(true);
    expect(
      allowed(COMMENT, 'POST', `${API}/repos/acme/app/pulls/12/comments/5/replies`, { body: 'x' }),
    ).toBe(true);
  });

  it('refuses approving, any other pull request, and everything else', () => {
    const no = (method: string, url: string, body: string | object = '', headers = PLACEHOLDER) =>
      expect(allowed(COMMENT, method, url, body, headers), url).toBe(false);
    no('POST', reviews, { event: 'APPROVE' });
    no('POST', reviews, { event: 'REQUEST_CHANGES', body: 'x' });
    no('POST', reviews, { body: 'pending' });
    no('POST', reviews, '{"event":"APPROVE","\\u0065vent":"COMMENT"}');
    no('POST', `${reviews}?event=APPROVE`, { event: 'COMMENT' });
    no('POST', `${reviews}/7/events`, { event: 'APPROVE' });
    no('POST', `${API}/repos/acme/app/issues/13/comments`, { body: 'x' });
    no('POST', `${API}/repos/acme/other/issues/12/comments`, { body: 'x' });
    no('POST', `${API}/repos/acme/app/issues/12/comments`, { body: 'x' }, {
      ...PLACEHOLDER,
      'x-http-method-override': 'DELETE',
    } as never);
    no('PATCH', `${API}/repos/acme/app/pulls/12`, { state: 'closed' });
    no('POST', `${API}/repos/acme/app/issues/12/labels`, { labels: ['x'] });
    no('PUT', `${API}/repos/acme/app/pulls/12/merge`, {});
    no('POST', `${API}/graphql`, { query: 'mutation { addPullRequestReview(input: {}) { id } }' });
    no('POST', 'https://github.com/acme/app.git/git-receive-pack', '0000', git);
  });
});

it('reads a JSON object only when no key is there twice', () => {
  expect(jsonObject(Buffer.from('{"a":{"a":1,"b":"x\\"a\\":"},"b":[{"a":1}]}'))).not.toBeNull();
  for (const bad of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '[]', '1', '{'])
    expect(jsonObject(Buffer.from(bad)), bad).toBeNull();
});
