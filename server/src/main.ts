/**
 * Starts the relay from environment variables and logs one JSON object per line (for docker logs, or any
 * log collector). Stops cleanly on SIGTERM / SIGINT: every peer gets a 1001 close, so HotFire viewers show
 * the stream ended instead of waiting for it to time out.
 *
 *   HOTFIRE_RELAY_PORT           port to listen on (default 8090)
 *   HOTFIRE_RELAY_HOST           address to bind (default 0.0.0.0)
 *   HOTFIRE_PUBLISH_TOKEN        sources must present it; unset lets anyone who can reach the port publish
 *   HOTFIRE_MAX_VIEWER_BUFFER_MB a viewer this far behind is disconnected (default 16)
 */
import { RELAY_PORT } from '../../src/shared/ingest-protocol.ts';
import { startRelay } from './relay.ts';

const env = process.env;
const log = (level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));

const token = env.HOTFIRE_PUBLISH_TOKEN?.trim() || null;
if (!token) log('warn', 'HOTFIRE_PUBLISH_TOKEN is not set: anyone who can reach this port can publish');

const relay = await startRelay({
  port: Number(env.HOTFIRE_RELAY_PORT ?? RELAY_PORT),
  host: env.HOTFIRE_RELAY_HOST ?? '0.0.0.0',
  publishToken: token,
  maxViewerBuffer: Number(env.HOTFIRE_MAX_VIEWER_BUFFER_MB ?? 16) * (1 << 20),
  log,
});

let stopping = false;
const stop = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log('info', 'stopping', { signal, ...relay.counts() });
  await relay.close();
  process.exit(0);
};
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
