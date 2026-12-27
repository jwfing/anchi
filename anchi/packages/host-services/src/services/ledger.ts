import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ControlError } from '../control/protocol.ts';

const DAY_MS = 86_400_000;

/**
 * The writes agents asked connector services for, one row per request id, on disk so that a
 * restart neither makes an id usable again nor resets the daily limit. Rows are never deleted:
 * the limit bounds how many there can be. No content is kept.
 */
export class WriteLedger {
  private readonly db: DatabaseSync;

  /** In memory without a file (tests). */
  constructor(file: string | undefined) {
    if (file) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file ?? ':memory:');
    if (file) chmodSync(file, 0o600);
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS writes (id TEXT PRIMARY KEY, service TEXT NOT NULL, created INTEGER NOT NULL)',
    );
  }

  /** Takes an id for one write, for good, before anything is asked or sent. */
  reserve(service: string, id: string, dailyLimit: number, now = Date.now()): void {
    if (this.db.prepare('SELECT 1 FROM writes WHERE id = ?').get(id))
      throw new ControlError('REQUEST_ID_CONFLICT');
    const { n } = this.db
      .prepare('SELECT count(*) AS n FROM writes WHERE service = ? AND created > ?')
      .get(service, now - DAY_MS) as { n: number };
    if (n >= dailyLimit) throw new ControlError('DAILY_WRITE_LIMIT');
    this.db.prepare('INSERT INTO writes VALUES (?, ?, ?)').run(id, service, now);
  }

  close(): void {
    this.db.close();
  }
}
