/**
 * Starts the backend from environment variables, in one of four roles, and logs one JSON object per line
 * (for docker logs, or any log collector). Stops cleanly on SIGTERM / SIGINT: every peer gets a 1001 close, and
 * the recorder writes what it holds before it lets go.
 *
 *   HOTFIRE_ROLE                 relay | recorder | api | all, or the first argument (default relay; `npm run server` runs all)
 *   HOTFIRE_RELAY_PORT           the relay's port (default 8090)
 *   HOTFIRE_API_PORT             the API's port (default 8091)
 *   HOTFIRE_RECORDER_PORT        the recorder's /healthz and /metrics (default 8092; role recorder only, as the API serves them in all)
 *   HOTFIRE_RELAY_HOST           address to bind (default 0.0.0.0)
 *   HOTFIRE_RELAY_URL            where the recorder finds the relay (default ws://127.0.0.1:<relay port>)
 *   HOTFIRE_PUBLISH_TOKEN        sources must present it; unset lets anyone who can reach the relay publish
 *   HOTFIRE_MAX_VIEWER_BUFFER_MB a viewer this far behind is disconnected (default 16)
 *   HOTFIRE_DATABASE_URL         postgres://…; unset, PGlite in HOTFIRE_DATA_DIR/db (one process only: role all)
 *   HOTFIRE_S3_BUCKET            S3 bucket for sample blocks (with HOTFIRE_S3_ENDPOINT for an S3-compatible store, HOTFIRE_S3_REGION,
 *                                HOTFIRE_S3_ACCESS_KEY_ID, HOTFIRE_S3_SECRET_ACCESS_KEY); unset, HOTFIRE_DATA_DIR/blocks
 *   HOTFIRE_DATA_DIR             folder for PGlite and blocks when there is no database server or bucket (default .hotfire-data)
 */
import { join } from 'node:path';
import { createServer } from 'node:http';
import { RELAY_PORT } from '../../src/shared/ingest-protocol.ts';
import { startRelay, type Relay } from './relay.ts';
import { startRecorder, type Recorder } from './recorder.ts';
import { startApi, type Api } from './api.ts';
import { openDb, type Db } from './store/db.ts';
import { folderStore, s3Store, type BlobStore } from './store/blobs.ts';

const env = process.env;
const log = (level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));

const role = (process.argv[2] ?? env.HOTFIRE_ROLE ?? 'relay').trim();
if (!['relay', 'recorder', 'api', 'all'].includes(role)) {
  log('error', `HOTFIRE_ROLE must be relay, recorder, api or all; got "${role}"`);
  process.exit(2);
}
const has = (r: string) => role === r || role === 'all';
const host = env.HOTFIRE_RELAY_HOST ?? '0.0.0.0';
const relayPort = Number(env.HOTFIRE_RELAY_PORT ?? RELAY_PORT);
const apiPort = Number(env.HOTFIRE_API_PORT ?? RELAY_PORT + 1);
const relayUrl = (env.HOTFIRE_RELAY_URL ?? `ws://127.0.0.1:${relayPort}`).replace(/\/+$/, '');
const dataDir = env.HOTFIRE_DATA_DIR ?? '.hotfire-data';

const stops: Array<() => Promise<void>> = [];
let relay: Relay | null = null;
let recorder: Recorder | null = null;
let api: Api | null = null;
let db: Db | null = null;

try {
  if (has('relay')) {
    const token = env.HOTFIRE_PUBLISH_TOKEN?.trim() || null;
    if (!token) log('warn', 'HOTFIRE_PUBLISH_TOKEN is not set: anyone who can reach this port can publish');
    relay = await startRelay({ port: relayPort, host, publishToken: token, maxViewerBuffer: Number(env.HOTFIRE_MAX_VIEWER_BUFFER_MB ?? 16) * (1 << 20), log });
    stops.push(() => relay!.close());
  }
  if (has('recorder') || has('api')) {
    const url = env.HOTFIRE_DATABASE_URL?.trim() || null;
    if (!url && role !== 'all') throw new Error('without HOTFIRE_DATABASE_URL the database is PGlite, which serves one process: run HOTFIRE_ROLE=all, or give a PostgreSQL URL');
    db = await openDb({ url, dir: url ? null : join(dataDir, 'db') });
    const bucket = env.HOTFIRE_S3_BUCKET?.trim();
    const blobs: BlobStore = bucket
      ? await s3Store({
          bucket,
          endpoint: env.HOTFIRE_S3_ENDPOINT || undefined,
          region: env.HOTFIRE_S3_REGION || undefined,
          accessKeyId: env.HOTFIRE_S3_ACCESS_KEY_ID || undefined,
          secretAccessKey: env.HOTFIRE_S3_SECRET_ACCESS_KEY || undefined,
        })
      : folderStore(join(dataDir, 'blocks'));
    log('info', 'storage', { db: db.kind, blocks: blobs.kind, where: url ? 'database server' : dataDir, bucket: bucket ?? null });
    if (has('api')) {
      // /v1/info tells viewers where the live feed is: a URL they can reach, not the one inside a container network
      api = await startApi({ port: apiPort, host, db, blobs, relayUrl: env.HOTFIRE_PUBLIC_RELAY_URL?.trim() || relayUrl.replace('127.0.0.1', 'localhost'), log });
      stops.unshift(() => api!.close());
    }
    if (has('recorder')) {
      recorder = await startRecorder({ relayUrl, db, blobs, log });
      // the recorder writes what it holds before the relay goes
      stops.unshift(() => recorder!.close());
      if (role === 'recorder') {
        // health (503 while it has no relay) and metrics, for compose and Kubernetes probes and Prometheus
        const rec = recorder;
        const port = Number(env.HOTFIRE_RECORDER_PORT ?? RELAY_PORT + 2);
        const server = createServer((req, res) => {
          const path = new URL(req.url ?? '/', 'http://recorder').pathname;
          if (path === '/metrics') {
            res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
            return res.end(rec.metrics.render());
          }
          if (path === '/healthz') {
            res.writeHead(rec.connected ? 200 : 503, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ status: rec.connected ? 'ok' : 'no relay', relay: relayUrl }));
          }
          res.writeHead(404).end();
        });
        await new Promise<void>((resolve) => server.listen(port, host, () => resolve()));
        stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      }
    }
  }
} catch (e) {
  log('error', 'could not start', { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
}

let stopping = false;
const stop = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log('info', 'stopping', { signal, role, ...(relay?.counts() ?? {}) });
  for (const s of stops) await s().catch((e) => log('error', 'stop failed', { error: String(e) }));
  await db?.close();
  process.exit(0);
};
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
