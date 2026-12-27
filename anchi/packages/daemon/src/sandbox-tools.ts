import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GuestError } from './guest.ts';
import { REPO_ROOT } from './host.ts';
import { download, parseEnv } from './host-tools.ts';

/** The Linux builds a task sandbox gets, with the versions and hashes cells use (guest/cell.env). */

export type ToolArch = 'ARM64' | 'X64';
export type SandboxRuntimeId = 'claude-code' | 'codex';

export interface Tool {
  /** Its file name in TOOLS_DIR, which the install script knows it by. */
  name: 'node' | 'claude' | 'codex';
  version: string;
  sha256: string;
  url: string;
}

export const TOOLS_DIR = '/var/tmp/anchi';
const TOOL_MAX = 400 * 1024 * 1024;

export function sandboxTools(runtime: SandboxRuntimeId, arch: ToolArch, root = REPO_ROOT): Tool[] {
  const env = parseEnv(readFileSync(join(root, 'guest/cell.env'), 'utf8'));
  const tool = (name: Tool['name'], prefix: string, url: (version: string) => string): Tool => {
    const version = env[`${prefix}_VERSION`] ?? '';
    const sha256 = env[`${prefix}_SHA256_${arch}`] ?? '';
    if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{64}$/.test(sha256))
      throw new GuestError('SANDBOX_TOOLS_UNPINNED', name);
    return { name, version, sha256, url: url(version) };
  };
  const x64 = arch === 'X64';
  const pkg = `claude-code-linux-${x64 ? 'x64' : 'arm64'}`;
  return [
    tool(
      'node',
      'SECURE_NODE',
      (v) => `https://nodejs.org/dist/v${v}/node-v${v}-linux-${x64 ? 'x64' : 'arm64'}.tar.xz`,
    ),
    runtime === 'claude-code'
      ? tool(
          'claude',
          'ANCHI_CLAUDE',
          (v) => `https://registry.npmjs.org/@anthropic-ai/${pkg}/-/${pkg}-${v}.tgz`,
        )
      : tool(
          'codex',
          'ANCHI_CODEX',
          (v) =>
            `https://github.com/openai/codex/releases/download/rust-v${v}/codex-package-${x64 ? 'x86_64' : 'aarch64'}-unknown-linux-musl.tar.gz`,
        ),
  ];
}

const CONNECTIONS = 16;
const PART = 4 * 1024 * 1024;
/** A connection without data for this long is dropped, and its part goes on over another. */
const STALL_MS = 30_000;
/** Failures in a row without a byte in between. */
const ATTEMPTS = 4;
const DOWNLOAD_MS = 15 * 60_000;

/**
 * The body at `url` in small ranges over several connections: one connection to a download host
 * can stall or crawl (GitHub's gave 0.3 MB/s each where others gave 10). A broken part goes on
 * where it stopped. One plain download where the server has no ranges. The caller checks the
 * hash, so parts of different files cannot pass for one.
 */
export async function downloadParts(url: string, max: number, code: string): Promise<Buffer> {
  const deadline = AbortSignal.timeout(DOWNLOAD_MS);
  /** Reads bytes `from` to `to`; `data` may be called for some of them before it fails. */
  const read = async (from: number, to: number, data: (chunk: Uint8Array) => void) => {
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(new Error('stalled')), STALL_MS);
    try {
      const res = await fetch(url, {
        headers: { range: `bytes=${from}-${to}` },
        signal: AbortSignal.any([stalled.signal, deadline]),
      });
      if (res.status !== 206) {
        await res.body?.cancel();
        return res;
      }
      for await (const chunk of res.body!) {
        timer.refresh();
        data(chunk);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  };
  /** Until `attempt` returns; gives up after failures in a row that brought no data. */
  const retry = async <T>(attempt: () => Promise<T>, progress: () => number): Promise<T> => {
    for (let failures = 0, seen = progress(); ;) {
      try {
        return await attempt();
      } catch (err) {
        failures = progress() > seen ? 1 : failures + 1;
        seen = progress();
        if (failures >= ATTEMPTS || deadline.aborted) throw err;
      }
    }
  };
  const probe = await retry(
    () => read(0, 0, () => {}),
    () => 0,
  );
  const size = Number(/^bytes 0-0\/(\d+)$/.exec(probe.headers.get('content-range') ?? '')?.[1]);
  if (probe.status !== 206 || !(size > PART)) return download(url, max, code);
  if (size > max) throw new Error(`${code}_DOWNLOAD_FAILED: archive too large`);
  const body = Buffer.alloc(size);
  const part = async (start: number) => {
    const end = Math.min(start + PART, size);
    let at = start;
    await retry(
      async () => {
        if (at === end) return;
        const res = await read(at, end - 1, (chunk) => {
          if (at + chunk.length > end) throw new Error(`${code}_DOWNLOAD_FAILED: too much data`);
          body.set(chunk, at);
          at += chunk.length;
        });
        if (res.status !== 206)
          throw new Error(`${code}_DOWNLOAD_FAILED: ${url} answered ${res.status}`);
        if (at !== end) throw new Error(`${code}_DOWNLOAD_FAILED: cut short`);
      },
      () => at,
    );
  };
  let next = 0;
  const worker = async () => {
    while (next < size) {
      const start = next;
      next += PART;
      await part(start);
    }
  };
  await Promise.all(Array.from({ length: CONNECTIONS }, worker));
  return body;
}

/** The archives kept on this computer, for sandboxes that have no network to fetch them. */
export class ToolCache {
  constructor(
    private readonly dir: string,
    private readonly fetch: typeof download = downloadParts,
  ) {}

  path(tool: Tool): string {
    return join(this.dir, `${tool.name}-${tool.version}-${tool.sha256.slice(0, 12)}`);
  }

  has(tools: Tool[]): boolean {
    return tools.every((tool) => existsSync(this.path(tool)));
  }

  /**
   * One download at a time, over all tasks: side by side, a large archive's connections leave
   * the next one's without data until they time out. A task that waited finds the file here.
   */
  ensure(tools: Tool[]): Promise<void> {
    const mine = this.last.then(async () => {
      for (const tool of tools) await this.get(tool);
    });
    this.last = mine.catch(() => {});
    return mine;
  }

  private last: Promise<void> = Promise.resolve();

  private async get(tool: Tool): Promise<void> {
    if (existsSync(this.path(tool))) return;
    const body = await this.fetch(tool.url, TOOL_MAX, 'SANDBOX_TOOL');
    const digest = createHash('sha256').update(body).digest('hex');
    if (digest !== tool.sha256) throw new GuestError('SANDBOX_TOOL_CHECKSUM', tool.name);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temporary = `${this.path(tool)}.${process.pid}`;
    writeFileSync(temporary, body, { mode: 0o600 });
    renameSync(temporary, this.path(tool));
  }
}
