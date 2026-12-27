import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

/**
 * Looks for real credential values in what a sandbox left behind: its home, as a gzipped tar the
 * daemon stored without unpacking. The archive is the sandbox's own work, so it is only read as
 * bytes, and only up to a limit (a small archive can unpack to any size).
 */

export const SCAN_MAX_BYTES = 4 * 1024 * 1024 * 1024;

export interface HomeScan {
  clean: boolean;
  findings: { credential: string; where: string }[];
  files: number;
  bytes: number;
  partial: boolean;
  stopped_at?: string;
}

const BLOCK = 512;

export async function scanArchive(
  file: string,
  secrets: Record<string, string>,
  maxBytes = SCAN_MAX_BYTES,
): Promise<HomeScan> {
  const needles = Object.entries(secrets).map(([label, value]) => [label, Buffer.from(value)]) as [
    string,
    Buffer,
  ][];
  const overlap = Math.max(BLOCK, ...needles.map(([, value]) => value.length));
  const found = new Set<string>();
  let files = 0;
  let bytes = 0;
  let partial = false;
  await pipeline(createReadStream(file), createGunzip(), async (source) => {
    let tail = Buffer.alloc(0);
    for await (const chunk of source as AsyncIterable<Buffer>) {
      const window = Buffer.concat([tail, chunk]);
      for (const [label, value] of needles) if (window.includes(value)) found.add(label);
      // Tar headers start on a block and carry `ustar` at 257: a count for the transcript only.
      for (let at = Math.ceil(bytes / BLOCK) * BLOCK - (bytes - tail.length); ; at += BLOCK) {
        if (at + 262 > window.length) break;
        if (at + 262 > tail.length && window.toString('latin1', at + 257, at + 262) === 'ustar')
          files++;
      }
      bytes += chunk.length;
      if (bytes > maxBytes) {
        partial = true;
        throw new Error('LIMIT');
      }
      tail = window.subarray(Math.max(0, window.length - overlap));
    }
  }).catch((err: Error) => {
    if (!partial) throw err;
  });
  return {
    clean: found.size === 0,
    findings: [...found].map((credential) => ({ credential, where: 'the saved home' })),
    files,
    bytes,
    partial,
    ...(partial ? { stopped_at: 'bytes' } : {}),
  };
}
