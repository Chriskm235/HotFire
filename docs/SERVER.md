# HotFire relay server

HotFire is a static site and cannot listen on a port, and the Game Master reaches only the HotFire tabs in its own browser. The relay server ([`server/`](../server)) sits between the two: data sources publish to it over a WebSocket, and it passes everything they send to every HotFire viewer connected to it, on any machine that can reach it.

```
 Game Master ──┐                                     ┌──▶ HotFire (this machine)
 DAQ bridge  ──┼── ws://host:8090/v1/publish ─▶ relay ─┼──▶ HotFire (the control room)
 replay tool ──┘   (HotFire ingest protocol)       │   └──▶ HotFire (a laptop on the stand network)
                                                    └── /healthz  /metrics  /v1/streams
```

It speaks [HotFire's ingest protocol](API.md) on both sides and adds nothing to it, so HotFire reads it with the WebSocket client it already has, and any source that can talk to HotFire directly can talk to the relay.

This is the first part of HotFire's telemetry backend. Recording runs, the REST API for past firings, the message broker and the deployment files come next.

## Run it

```bash
npm install
npm run relay                     # ws://localhost:8090, no token
HOTFIRE_PUBLISH_TOKEN=s3cret npm run relay
docker compose up                 # the same, in a container (server/Dockerfile)
```

Then:

- **Game Master:** in **Relay server**, enter `ws://localhost:8090/v1/publish` (with `?token=s3cret` if you set one) and press **Publish**. Or open `gamemaster.html?publish=ws://localhost:8090/v1/publish`.
- **HotFire:** open `?source=ws://localhost:8090/v1/live`, or enter that URL under **Data source → Live WebSocket**.

A HotFire tab in the Game Master's own browser hears the stream twice, directly and through the relay. It takes it once: a stream belongs to the route it was announced on, and the Data source panel counts the copies it ignored. If that route goes quiet for 2 s (the relay stops, say), the other route takes the stream over and the run goes on.

## Endpoints

| Path | What |
|---|---|
| `/v1/publish` (WebSocket) | For sources. JSON text frames are protocol messages; binary frames are samples for the connection's current stream, as [docs/API.md](API.md) describes. Needs the publish token if the server has one. |
| `/v1/live` (WebSocket) | For viewers. Receives every source's messages. What a viewer sends is ignored, except its heartbeat, which goes to every source. |
| `/healthz` | `{"status":"ok","publishers":1,"viewers":2,"streams":1}` |
| `/metrics` | Prometheus text format (below) |
| `/v1/streams` | The live streams: id, source, sample rate, channels, dtype, start time, samples so far |

The HTTP endpoints answer `GET` only and allow any origin, so a page can read them.

## What the relay guarantees

- **Nothing is changed on the way through.** Binary frames go to every viewer byte for byte. A test sends two seconds of the cryogenic engine from the Game Master's simulator through the relay into HotFire's own hub, and every value of all 26 channels comes out bit for bit, with each stand change on its sample.
- **Several sources share a viewer's socket correctly.** A binary frame belongs to the stream announced last on its socket, so before a frame of a different stream the relay repeats that stream's `stream` message. HotFire treats a repeat as a no-op that only switches the socket's current stream.
- **A viewer can join mid-run.** It first gets every live stream's `stream` message, the stand state so far (merged the way HotFire merges it) and the latest `status`, so it picks the run up at the next sample.
- **A slow viewer is cut off, never sent a stream with a hole in it.** A viewer with more than 16 MiB waiting (about 15 s of the cryogenic engine) is closed with code 1013. HotFire reconnects on its own and picks the run up again. Sources are never slowed down by a viewer.
- **One source cannot take over another's stream.** A `stream`, `samples`, `state`, `status` or `end` for a stream id another connection owns is refused.
- **When a source disconnects, its viewers are told:** each of its streams ends with the reason `source disconnected`.
- **Dead connections are dropped.** Every peer is pinged every 15 s, and one that did not answer the last ping is closed.

## What it refuses

A source's mistakes are answered with a text frame, and the message is not passed on:

```json
{ "hotfire": 1, "type": "relay-error", "message": "a binary frame of 12 bytes is not a whole number of samples (8 bytes each: 2 × float32)", "stream": "rig-1" }
```

| Reason | Example message |
|---|---|
| Not JSON | `text frames must be JSON protocol messages (docs/API.md)` |
| Not the protocol | `not a HotFire protocol message: expected an object with "hotfire": 1 and a "type"` |
| A bad `stream` | `sampleRate must be between 1 and 1,000,000 Hz, got 0` |
| Data before a stream | `a binary frame before any "stream" message` |
| A partial sample | `a binary frame of 12 bytes is not a whole number of samples (8 bytes each: 2 × float32)` |
| Someone else's stream | `stream "rig-1" belongs to another source` |
| Samples in JSON as `data` | `send binary samples as binary frames, not in JSON` |

CSV and NDJSON text frames, which HotFire accepts from a direct WebSocket, are refused here: the relay passes on protocol messages only. A source that sends CSV can keep talking to HotFire directly.

A connection to `/v1/publish` without the right token is refused at the handshake with HTTP 401. Any other path is a 404.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `HOTFIRE_RELAY_PORT` | 8090 | Port for WebSockets and HTTP |
| `HOTFIRE_RELAY_HOST` | 0.0.0.0 | Address to bind |
| `HOTFIRE_PUBLISH_TOKEN` | none | Sources must send it as `?token=…` or `Authorization: Bearer …`. Unset, anyone who can reach the port can publish, and the relay logs a warning. |
| `HOTFIRE_MAX_VIEWER_BUFFER_MB` | 16 | A viewer this far behind is disconnected |

Logs are one JSON object per line on stdout: connections, streams started and ended (with their sample counts), refusals and slow viewers. On SIGTERM or SIGINT the relay closes every connection with code 1001, so viewers show the stream ended at once instead of waiting for it to time out.

**Security.** The token keeps strangers from publishing. Viewers need none: anyone who can reach the port can watch. For use beyond your own network, put the relay behind a TLS proxy (a page served over `https`, such as the live site, can only open `wss://` sockets, except to `localhost`) and restrict who can reach `/v1/live`. Sign-in and roles come later.

## Metrics

| Metric | Type | Meaning |
|---|---|---|
| `hotfire_relay_frames_in_total{kind}` | counter | Frames from sources, `text` or `binary` |
| `hotfire_relay_bytes_in_total` | counter | Bytes from sources |
| `hotfire_relay_samples_in_total` | counter | Samples per channel in binary frames |
| `hotfire_relay_frames_out_total` | counter | Frames sent to viewers |
| `hotfire_relay_bytes_out_total` | counter | Bytes sent to viewers |
| `hotfire_relay_rejected_total{reason}` | counter | Source messages refused |
| `hotfire_relay_refused_connections_total{reason}` | counter | Handshakes refused: `token` or `path` |
| `hotfire_relay_slow_viewer_disconnects_total` | counter | Viewers cut off for falling behind |
| `hotfire_relay_publishers` | gauge | Sources connected |
| `hotfire_relay_viewers` | gauge | Viewers connected |
| `hotfire_relay_live_streams` | gauge | Streams announced and not ended |
| `hotfire_relay_viewer_buffer_max_bytes` | gauge | Most bytes waiting for any one viewer |

## Tests

[`test/relay.test.ts`](../test/relay.test.ts) runs with `npm test`, on real sockets, with the real Game Master link and HotFire client on either side:

- the cryogenic engine from the Game Master's simulator arrives in HotFire's hub bit for bit, each stand change on its sample, and the viewer's heartbeat reaches the Game Master;
- a viewer that joins mid-run gets the stream, the merged stand state and the status, then every sample from its next one;
- two sources on one viewer socket: every binary frame is counted to its own stream;
- every refusal in the table above, a missing and a wrong token, and a viewer trying to publish;
- a source disconnecting ends its streams for the viewers;
- a viewer that stops reading is cut off after 4 MiB while the other one gets all 60 MB;
- throughput: 30 s of the cryogenic engine (26 channels at 10 kHz, 31 MB) to 4 viewers. On a desktop PC this takes about 0.4 s, 80 times faster than real time and about 340 MB/s out, with the relay, the source and all four viewers' hubs in one Node process;
- the HTTP endpoints.

CI also builds the container image and checks that it answers, refuses a source without the token and accepts one with it ([`test.yml`](../.github/workflows/test.yml)).

## Design choices

- **The relay passes the protocol through; it does not translate it.** HotFire, the Game Master and any third-party source already agree on one protocol. A relay that spoke another would need a second client in HotFire and a second code path to test.
- **Cut off slow viewers rather than drop their frames.** Dropped frames would shift every later sample in time without anyone seeing it, and HotFire's detector would judge wrong data. A closed socket is visible, and HotFire recovers from it by itself.
- **No compression.** Sensor noise makes float32 samples almost incompressible, and per-message deflate would cost CPU for every viewer. It is off.
- **TypeScript run directly by Node.** Node runs the `.ts` files as they are (type stripping), so there is no build step, the image holds no compiler, and the relay imports the protocol types from the same `src/shared/ingest-protocol.ts` as HotFire and the Game Master. A test fails if the relay imports anything of HotFire's or the Game Master's.
- **One small dependency.** The relay uses [`ws`](https://github.com/websockets/ws) for WebSockets, and writes its Prometheus metrics itself.
