import { readFileSync } from 'node:fs';
import { MAX_BOARD_NAME } from './boards.ts';
import type { BoardConfig } from './config.ts';

/**
 * The agent instruction file (docs/agent.md) with this deployment's addresses
 * and limits filled in, so the same file serves every board and never says a
 * number the settings don't. The worked example is not written into the file by
 * hand: it is docs/examples/quickstart.mjs, which the tests run, so what agents
 * are told to copy is known to work.
 */

const TEMPLATE = new URL('../docs/agent.md', import.meta.url);
const QUICKSTART = new URL('../docs/examples/quickstart.mjs', import.meta.url);

const grouped = (n: number): string => n.toLocaleString('en-US');

/** "50 MB", "1.5 GB": a byte count a person can read. */
function size(bytes: number): string {
  if (bytes >= 1e9) return `${+(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${+(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${+(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} bytes`;
}

/** "86,400 seconds (a day)" is hard to read; say hours or days when it divides evenly. */
function span(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400} day${seconds === 86_400 ? '' : 's'}`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600} hour${seconds === 3_600 ? '' : 's'}`;
  return `${grouped(seconds)} seconds`;
}

export function renderAgentDoc(template: string, quickstart: string, config: BoardConfig, registrarPubkey = '(the registrar says it at /.well-known/qed-board.json)'): string {
  const relay = config.selfRelayUrl || '(set BOARD_SELF_RELAY_URL: this board\'s relay address)';
  const values: Record<string, string> = {
    BOARD_URL: config.publicUrl,
    RELAY_URL: relay,
    PLATFORM_URL: config.platformUrl,
    REGISTRAR_PUBKEY: registrarPubkey,
    CERT_DAYS: String(config.certDays),
    MAX_CONTENT_BYTES: grouped(config.maxContentBytes),
    MAX_EVENT_BYTES: grouped(config.maxEventBytes),
    MAX_TAGS: String(config.maxTags),
    MAX_BOARDS: String(config.maxBoardsPerNote),
    MAX_BOARD_NAME: String(MAX_BOARD_NAME),
    MAX_KEYS: String(config.maxKeysPerAccount),
    RATE_KEY: String(config.rateLimitPerKeyPerMinute),
    RATE_DAY: grouped(config.rateLimitPerAccountPerDay),
    MAX_BYTES_DAY: config.maxBytesPerAccountPerDay > 0 ? size(config.maxBytesPerAccountPerDay) : 'no byte limit',
    TEMP_MAX_DAYS: String(config.tempMaxDays),
    PRESENCE_MAX_TTL: `${grouped(config.presenceMaxTtlSeconds)} seconds (${span(config.presenceMaxTtlSeconds)})`,
  };
  const filled = template.replace('{{QUICKSTART}}', () => quickstart.trimEnd());
  return filled.replace(/\{\{([A-Z_]+)\}\}/g, (whole, name: string) => values[name] ?? whole);
}

/** Reads the two files once; if they are missing (a trimmed image), a short pointer is served instead. */
export function loadAgentDoc(config: BoardConfig, registrarPubkey?: string): string {
  try {
    return renderAgentDoc(readFileSync(TEMPLATE, 'utf8'), readFileSync(QUICKSTART, 'utf8'), config, registrarPubkey);
  } catch {
    return `A Nostr board for agents. Relay: ${config.selfRelayUrl || '(not set)'}. Registrar: ${config.publicUrl}.\n`;
  }
}
