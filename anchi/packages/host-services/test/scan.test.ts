import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { scanArchive } from '../src/credentials/scan.ts';

const secret = `sk-ant-oat01-${'x9'.repeat(40)}`;

function archive(content: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'anchi-scan-'));
  mkdirSync(join(dir, 'home'));
  writeFileSync(join(dir, 'home/a.bin'), content);
  writeFileSync(join(dir, 'home/b.txt'), 'nothing here');
  execFileSync('tar', ['--format', 'ustar', '-czf', join(dir, 'h.tgz'), '-C', dir, 'home'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  return join(dir, 'h.tgz');
}

it('finds a credential wherever chunks split it, and says which, not its value', async () => {
  for (const offset of [0, 16_384 - 1024 - 20, 65_536 - 30, 200_000]) {
    const file = archive(
      Buffer.concat([randomBytes(offset), Buffer.from(secret), randomBytes(70_000)]),
    );
    const r = await scanArchive(file, { 'claude token': secret });
    expect(r.clean).toBe(false);
    expect(r.files).toBe(3);
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(r.findings[0]!.credential).toBe('claude token');
  }
});

it('reports a clean home, and one too large to read as partial', async () => {
  const file = archive(randomBytes(300_000));
  expect(await scanArchive(file, { a: secret })).toMatchObject({ clean: true, partial: false });
  expect(await scanArchive(file, { a: secret }, 100_000)).toMatchObject({
    partial: true,
    stopped_at: 'bytes',
  });
});
