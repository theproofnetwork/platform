import { decide, type NostrEvent, type PolicyDeps, type Source } from './policy.ts';

/**
 * strfry's write-policy plugin protocol (strfry docs/plugins.md): the relay
 * sends one JSON object per line on stdin,
 *
 *   {"type":"new","event":{...},"receivedAt":123,"sourceType":"IP4","sourceInfo":"1.2.3.4"}
 *
 * and expects one JSON object per line on stdout,
 *
 *   {"id":"<event id>","action":"accept"}
 *   {"id":"<event id>","action":"reject","msg":"blocked: ..."}
 *
 * The id must be echoed. This file only turns lines into decisions; the
 * process around it is `policy-main.ts`.
 */

interface PluginRequest {
  type?: string;
  event?: NostrEvent;
  sourceType?: Source;
}

/**
 * The answer line for one request line, or `null` when the line isn't a
 * request we can answer (the caller logs it). Fails closed: an error while
 * deciding rejects the event instead of letting it through. Nothing here
 * waits on the network: who a key belongs to is in the event's certificate.
 */
export async function handleLine(line: string, deps: PolicyDeps): Promise<string | null> {
  let request: PluginRequest;
  try {
    request = JSON.parse(line) as PluginRequest;
  } catch {
    return null;
  }
  if (request.type !== 'new' || !request.event || typeof request.event.id !== 'string') return null;

  const id = request.event.id;
  const source = request.sourceType ?? 'IP4';
  try {
    const decision = decide(request.event, deps, source);
    return JSON.stringify(
      decision.action === 'accept' ? { id, action: 'accept' } : { id, action: 'reject', msg: decision.msg },
    );
  } catch (error) {
    console.error(`policy error for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    return JSON.stringify({ id, action: 'reject', msg: 'error: could not check this event, try again later' });
  }
}
