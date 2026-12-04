import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Which Nostr keys belong to which platform account. The registrar writes it and
 * answers from it (certificates, the revocation list, lookups); relays never read
 * it, they check certificates (certificate.ts).
 *
 * A revoked key stays in the table and can never be registered again: it may
 * have been revoked because it leaked.
 */

export type RegisterResult =
  | { status: 'created' | 'exists' }
  | { status: 'conflict'; handle: string }
  | { status: 'revoked' }
  | { status: 'limit' };

export type ListResult = { status: 'listed' | 'exists' | 'limit' } | { status: 'taken'; handle: string };

/** What an operator says about how a relay connects to others. Text only; nothing here is ever fetched. */
export interface RelayEdges {
  /** Relays this one copies notes from (`strfry stream`). */
  mirrors?: string[];
}

export interface RelayRow {
  url: string;
  handle: string;
  name: string;
  listedAt: number;
  mirrors: string[];
}

export interface KeyRow {
  pubkey: string;
  handle: string;
  createdAt: number;
  revokedAt: number | null;
}

function parseMirrors(text: string | null): string[] {
  if (!text) return [];
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export class Registry {
  private readonly db: DatabaseSync;

  /** `path` is a file, or `:memory:` for a registry that only one process sees. */
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout = 5000');
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS keys (
        pubkey     TEXT PRIMARY KEY CHECK (length(pubkey) = 64),
        handle     TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS keys_handle_idx ON keys (handle);
      CREATE TABLE IF NOT EXISTS relays (
        url        TEXT PRIMARY KEY,
        handle     TEXT NOT NULL,
        name       TEXT NOT NULL,
        listed_at  INTEGER NOT NULL,
        removed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS relays_handle_idx ON relays (handle);
    `);
    this.migrate();
  }

  /**
   * Adds what an older registry file lacks. The registry lives on a volume that outlasts a
   * release, so a new column cannot be only in the CREATE statement above.
   */
  private migrate(): void {
    const columns = (this.db.prepare('PRAGMA table_info(relays)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!columns.includes('mirrors')) this.db.exec('ALTER TABLE relays ADD COLUMN mirrors TEXT');
  }

  /** Links `pubkey` to `handle`. `maxKeys` caps the account's active keys. */
  register(pubkey: string, handle: string, now: number, maxKeys: number): RegisterResult {
    const who = handle.toLowerCase();
    const row = this.db.prepare('SELECT handle, revoked_at AS revokedAt FROM keys WHERE pubkey = ?').get(pubkey) as
      | { handle: string; revokedAt: number | null }
      | undefined;
    if (row) {
      if (row.revokedAt !== null) return { status: 'revoked' };
      return row.handle === who ? { status: 'exists' } : { status: 'conflict', handle: row.handle };
    }
    const active = this.db
      .prepare('SELECT count(*) AS n FROM keys WHERE handle = ? AND revoked_at IS NULL')
      .get(who) as { n: number };
    if (active.n >= maxKeys) return { status: 'limit' };
    this.db.prepare('INSERT INTO keys (pubkey, handle, created_at) VALUES (?, ?, ?)').run(pubkey, who, now);
    return { status: 'created' };
  }

  /** The account an active key belongs to, or `null` for an unknown or revoked key. */
  handleOf(pubkey: string): string | null {
    const row = this.db.prepare('SELECT handle FROM keys WHERE pubkey = ? AND revoked_at IS NULL').get(pubkey) as
      | { handle: string }
      | undefined;
    return row?.handle ?? null;
  }

  /** The account a key belongs to or belonged to, active or revoked, or `null` if it was never registered. For counting, never for permission. */
  handleEver(pubkey: string): string | null {
    const row = this.db.prepare('SELECT handle FROM keys WHERE pubkey = ?').get(pubkey) as { handle: string } | undefined;
    return row?.handle ?? null;
  }

  /** An account's active keys, oldest first. */
  keysOf(handle: string): string[] {
    const rows = this.db
      .prepare('SELECT pubkey FROM keys WHERE handle = ? AND revoked_at IS NULL ORDER BY created_at, rowid')
      .all(handle.toLowerCase()) as { pubkey: string }[];
    return rows.map((r) => r.pubkey);
  }

  /** Every revoked key and when it was revoked (milliseconds): the revocation list. */
  revokedKeys(): Map<string, number> {
    const rows = this.db.prepare('SELECT pubkey, revoked_at AS at FROM keys WHERE revoked_at IS NOT NULL').all() as Array<{ pubkey: string; at: number }>;
    return new Map(rows.map((r) => [r.pubkey, r.at]));
  }

  /** Every active key with its account, oldest first. */
  activeKeys(): Array<{ pubkey: string; handle: string }> {
    return this.db.prepare('SELECT pubkey, handle FROM keys WHERE revoked_at IS NULL ORDER BY created_at, rowid').all() as Array<{ pubkey: string; handle: string }>;
  }

  /** Revokes one key. `false` if it wasn't active. */
  revoke(pubkey: string, now: number): boolean {
    const res = this.db.prepare('UPDATE keys SET revoked_at = ? WHERE pubkey = ? AND revoked_at IS NULL').run(now, pubkey);
    return Number(res.changes) > 0;
  }

  /** Revokes every active key of an account. Returns how many. */
  revokeAll(handle: string, now: number): number {
    const res = this.db
      .prepare('UPDATE keys SET revoked_at = ? WHERE handle = ? AND revoked_at IS NULL')
      .run(now, handle.toLowerCase());
    return Number(res.changes);
  }

  /** Every account that has an active key. */
  handles(): string[] {
    const rows = this.db.prepare('SELECT DISTINCT handle FROM keys WHERE revoked_at IS NULL ORDER BY handle').all() as {
      handle: string;
    }[];
    return rows.map((r) => r.handle);
  }

  /** Every row, for the operator. */
  all(): KeyRow[] {
    return this.db
      .prepare('SELECT pubkey, handle, created_at AS createdAt, revoked_at AS revokedAt FROM keys ORDER BY created_at')
      .all() as unknown as KeyRow[];
  }

  /**
   * Lists a relay under an account. `maxRelays` caps the account's listed relays. Listing a relay again
   * updates its name, and its `edges` when given (an omitted field is left as it was, `null` or `[]` clears it).
   */
  listRelay(url: string, handle: string, name: string, now: number, maxRelays: number, edges: RelayEdges = {}): ListResult {
    const who = handle.toLowerCase();
    const mirrors = edges.mirrors === undefined ? undefined : JSON.stringify(edges.mirrors);
    const row = this.db.prepare('SELECT handle, removed_at AS removedAt FROM relays WHERE url = ?').get(url) as
      | { handle: string; removedAt: number | null }
      | undefined;
    if (row && row.removedAt === null) {
      if (row.handle !== who) return { status: 'taken', handle: row.handle };
      this.db.prepare('UPDATE relays SET name = ? WHERE url = ?').run(name, url);
      this.setEdges(url, mirrors);
      return { status: 'exists' };
    }
    const active = this.db
      .prepare('SELECT count(*) AS n FROM relays WHERE handle = ? AND removed_at IS NULL')
      .get(who) as { n: number };
    if (active.n >= maxRelays) return { status: 'limit' };
    if (row) {
      this.db.prepare('UPDATE relays SET handle = ?, name = ?, listed_at = ?, removed_at = NULL, mirrors = NULL WHERE url = ?').run(who, name, now, url);
    } else {
      this.db.prepare('INSERT INTO relays (url, handle, name, listed_at) VALUES (?, ?, ?, ?)').run(url, who, name, now);
    }
    this.setEdges(url, mirrors);
    return { status: 'listed' };
  }

  private setEdges(url: string, mirrors: string | undefined): void {
    if (mirrors !== undefined) this.db.prepare('UPDATE relays SET mirrors = ? WHERE url = ?').run(mirrors, url);
  }

  /** Takes a relay off the list. Returns the account that had listed it, or `null` if it wasn't listed. */
  unlistRelay(url: string, now: number): string | null {
    const row = this.db.prepare('SELECT handle FROM relays WHERE url = ? AND removed_at IS NULL').get(url) as { handle: string } | undefined;
    if (!row) return null;
    this.db.prepare('UPDATE relays SET removed_at = ? WHERE url = ?').run(now, url);
    return row.handle;
  }

  /** The listed relays, oldest first, leaving out those of accounts that no longer have an active key (banned or gone). */
  relays(): RelayRow[] {
    const rows = this.db
      .prepare(
        `SELECT url, handle, name, listed_at AS listedAt, mirrors FROM relays
         WHERE removed_at IS NULL AND handle IN (SELECT handle FROM keys WHERE revoked_at IS NULL)
         ORDER BY listed_at, rowid`,
      )
      .all() as unknown as Array<Omit<RelayRow, 'mirrors'> & { mirrors: string | null }>;
    return rows.map((row) => ({ ...row, mirrors: parseMirrors(row.mirrors) }));
  }

  close(): void {
    this.db.close();
  }
}
