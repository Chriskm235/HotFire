#!/usr/bin/env node
/**
 * Example third-party data source for HotFire: a WebSocket server with no dependencies.
 *
 * It stands in for a DAQ gateway. Every viewer that connects gets a `stream`
 * message (JSON text) and then 20 ms blocks of samples, as binary float32
 * frames (default) or as CSV text frames (--csv). The data is a made-up
 * 4-channel bench test in engineering units: chamber pressure, both flows and
 * thrust, with a 5 s burn every 10 s. It shares no code with HotFire or the
 * Game Master; it only follows docs/API.md.
 *
 *   node examples/websocket-source.mjs            # ws://localhost:8080, binary frames
 *   node examples/websocket-source.mjs --csv      # CSV text frames
 *   node examples/websocket-source.mjs --port 9000 --rate 5000
 *
 * Then open HotFire with  ?source=ws://localhost:8080  or use Data source → Live WebSocket.
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const PORT = Number(arg('port', 8080));
const RATE = Number(arg('rate', 2000));
const CSV = process.argv.includes('--csv');
const CHANNELS = ['PC', 'FM-OX', 'FM-FU', 'LC-F'];
const BLOCK_MS = 20;

// ── the "rig": a 5 s burn every 10 s, with a little noise ────────────────────
let k = 0;
function sample() {
  const t = k++ / RATE;
  const on = t % 10 < 5 ? 1 : 0;
  const n = () => (Math.random() - 0.5) * 2;
  const pc = on * 125 + n();
  return [pc, on * 94 + n() * 0.5, on * 57 + n() * 0.4, pc * 3.556 + n() * 2];
}

// ── minimal WebSocket server (RFC 6455): handshake, unmasked server frames ───
const clients = new Set();
const server = createServer((_, res) => res.writeHead(426).end('WebSocket only'));
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  clients.add(socket);
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
  socket.on('data', (buf) => {
    if ((buf[0] & 0x0f) === 0x8) socket.end(); // client sent "close"
  });
  // 1. describe the stream
  send(socket, JSON.stringify({
    hotfire: 1, type: 'stream', id: `bench-${Date.now()}`, source: 'Bench rig (WebSocket example)',
    sampleRate: RATE, units: 'eu', channels: CHANNELS, dtype: 'float32', layout: 'interleaved',
  }));
  if (CSV) send(socket, CHANNELS.join(',') + '\n'); // CSV header once, then rows
  console.log(`viewer connected (${clients.size} open)`);
});

function send(socket, data) {
  const payload = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const op = typeof data === 'string' ? 0x1 : 0x2;
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | op, len]) : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127]), bigLen(len)]);
  socket.write(Buffer.concat([head, payload]));
}
const bigLen = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

// 2. stream samples in real time
let last = performance.now();
let carry = 0;
setInterval(() => {
  const now = performance.now();
  carry += ((now - last) / 1000) * RATE;
  last = now;
  const n = Math.floor(carry);
  carry -= n;
  if (n === 0) return;
  const rows = Array.from({ length: n }, sample);
  if (clients.size === 0) return;
  const frame = CSV ? rows.map((r) => r.map((v) => v.toFixed(3)).join(',')).join('\n') + '\n' : Float32Array.from(rows.flat());
  for (const c of clients) send(c, frame);
}, BLOCK_MS);

server.listen(PORT, () => console.log(`HotFire example source on ws://localhost:${PORT} · ${RATE} Hz · ${CSV ? 'CSV text' : 'binary float32'} frames`));
