# HotFire telemetry backend

HotFire is a static site and cannot listen on a port, and the Game Master reaches only the HotFire tabs in its own browser. The backend ([`server/`](../server)) takes the data off the test stand once and serves it to the control room: live, and afterwards.

```
 Game Master ──┐                                       ┌──▶ HotFire viewers (live, any machine)
 DAQ bridge  ──┼── ws://host:8090/v1/publish ─▶ relay ──┤
 replay tool ──┘   (HotFire ingest protocol)            └──▶ recorder ──▶ PostgreSQL  (runs, events, gaps, firings)
                                                                    └──▶ blocks     (folder or S3: 1 s of samples each)
                                                                              ▲
 HotFire "Past runs" ◀── ws://host:8091/v1/runs/{id}/replay ── API ──────────┘
 scripts, notebooks  ◀── http://host:8091/v1/runs… (REST, OpenAPI 3.1)
```

Three roles in one Node program and one container image:

- **relay** (port 8090) passes every source's messages to every viewer, unchanged ([below](#relay)).
- **recorder** is one more viewer of the relay. It writes every stream as a run: the samples in 1 s blocks, each with its SHA-256, and the stand changes, phases, firings and gaps as rows ([below](#recorder)).
- **api** (port 8091) lists runs, reads their samples back at any resolution, and replays a run over the same protocol, so HotFire replays it with its live client, through the GPU pipeline and the detector ([below](#api)).

All three speak [HotFire's ingest protocol](API.md) and import nothing of HotFire's or the Game Master's but the protocol's types ([`src/shared/ingest-protocol.ts`](../src/shared/ingest-protocol.ts)); a test fails if they do.

## Run it

```bash
npm install
npm run server                    # all three roles in one process: relay :8090, API :8091,
                                  # PGlite and blocks in .hotfire-data/ (no database server needed)
npm run relay                     # the relay alone, nothing recorded
HOTFIRE_PUBLISH_TOKEN=s3cret npm run server
docker compose up                 # relay, recorder and API as three containers, with PostgreSQL and SeaweedFS (S3-compatible)
```

Then:

- **Game Master:** in **Relay server**, enter `ws://localhost:8090/v1/publish` (with `?token=s3cret` if you set one) and press **Publish**. Or open `gamemaster.html?publish=ws://localhost:8090/v1/publish`.
- **HotFire, live:** open `?source=ws://localhost:8090/v1/live`, or enter that URL under **Data source → Live WebSocket**.
- **HotFire, afterwards:** **Data source → Past runs → List** (`http://localhost:8091`), then **Replay**. `?server=http://localhost:8091` lists them as the page opens. A run recorded from another example engine reopens HotFire on that engine first.

![HotFire's Data source panel: Past runs lists a 19.5 s run of the 25 kN LOX/LH2 expander-cycle engine, with one firing, and a Replay button](past-runs.png)

A HotFire tab in the Game Master's own browser hears the stream twice, directly and through the relay. It takes it once: a stream belongs to the route it was announced on, and the Data source panel counts the copies it ignored. If that route goes quiet for 2 s (the relay stops, say), the other route takes the stream over and the run goes on.

## Relay

### Endpoints

| Path | What |
|---|---|
| `/v1/publish` (WebSocket) | For sources. JSON text frames are protocol messages; binary frames are samples for the connection's current stream, as [docs/API.md](API.md) describes. Needs the publish token if the server has one. |
| `/v1/live` (WebSocket) | For viewers. Receives every source's messages. What a viewer sends is ignored, except its heartbeat, which goes to every source. |
| `/healthz` | `{"status":"ok","publishers":1,"viewers":2,"streams":1}` |
| `/metrics` | Prometheus text format (below) |
| `/v1/streams` | The live streams: id, source, sample rate, channels, dtype, start time, samples so far |

The HTTP endpoints answer `GET` only and allow any origin, so a page can read them.

### What the relay guarantees

- **Nothing is changed on the way through.** Binary frames go to every viewer byte for byte. A test sends two seconds of the cryogenic engine from the Game Master's simulator through the relay into HotFire's own hub, and every value of all 26 channels comes out bit for bit, with each stand change on its sample.
- **Several sources share a viewer's socket correctly.** A binary frame belongs to the stream announced last on its socket, so before a frame of a different stream the relay repeats that stream's `stream` message. HotFire treats a repeat as a no-op that only switches the socket's current stream.
- **A viewer can join mid-run.** It first gets every live stream's `stream` message (with `relay.samplesBefore`, the samples it missed), the stand state so far (merged the way HotFire merges it) and the latest `status`, so it picks the run up at the next sample.
- **A slow viewer is cut off, never sent a stream with a hole in it.** A viewer with more than 16 MiB waiting (about 15 s of the cryogenic engine) is closed with code 1013. HotFire reconnects on its own and picks the run up again. Sources are never slowed down by a viewer.
- **One source cannot take over another's stream.** A `stream`, `samples`, `state`, `status` or `end` for a stream id another connection owns is refused.
- **When a source disconnects, its viewers are told:** each of its streams ends with the reason `source disconnected`.
- **Dead connections are dropped.** Every peer is pinged every 15 s, and one that did not answer the last ping is closed.

### What it refuses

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

## Recorder

The recorder connects to the relay's `/v1/live` like any viewer and records every stream it carries as a **run**.

- **Samples** are kept in the stream's own dtype, channel by channel, one block per second of data (less at a gap or the end). A block is written to the block store under `runs/<run id>/<first sample>.bin` with its SHA-256, and indexed in the database. What HotFire receives from a replay is what the source sent, bit for bit.
- **Events**: every stand change (valves and stand state, merged the way HotFire merges them) and every change of the phase shown in `status`, each on the sample it came with.
- **Firings**, found two ways: while the stream's firing channel (`firing` in its `stream` message, which the Game Master sends from the spec's firing command) is above 0.5, and while the stand state is `firing`.
- **Gaps**, with their exact sample range and why:
  - *before the recorder joined*: the stream was already running (the relay's `samplesBefore` says how long);
  - *the recorder was disconnected*: it lost the relay and reconnected, or it restarted. A run is picked up again, as the same run, if the stream id, channels, dtype and rate match. The gap ends at `samplesBefore`, so no sample is placed at the wrong time.
- **The end**: the source's `end` (with its reason), or *ended while the recorder was away* when the recorder comes back and the relay no longer has the stream. A run the recorder let go of without an end is `interrupted` until then.

Writes for one run happen in order, and a block that cannot be written is counted (`hotfire_recorder_write_errors_total`) and logged, not retried forever. In role `recorder` it serves `/healthz` (503 while it has no relay) and `/metrics` on port 8092.

## API

HTTP, JSON, `GET` only, any origin allowed. The OpenAPI 3.1 document is at [`/v1/openapi.json`](../server/src/openapi.ts); a test checks that it lists every route the API serves.

| Path | What |
|---|---|
| `/v1/runs` | Runs, newest first. `limit` (1–200, default 50), `before` (the `next` cursor of the previous page), `source` (part of the source's name), `spec` (an engine spec id). |
| `/v1/runs/{id}` | One run: source, engine spec, rate, channels, dtype, start and end, samples recorded, `complete` (ended with no gaps), and its gaps and firings with their sample ranges and times. |
| `/v1/runs/{id}/events` | Stand changes and phases, each with its sample and time. `kind=state` or `status`. |
| `/v1/runs/{id}/samples` | `channels=PC,N_TP`, `from` and `to` in seconds, `points` (2–10000, default 1000). A range of at most `points` samples comes back raw, one value per sample; a longer one as `points` min/max buckets, so a one-sample spike always shows. Samples in a gap are `null`. |
| `/v1/runs/{id}/replay` (WebSocket) | The run, as a stream of the ingest protocol: the `stream` message, the stand state and phase at the start, then the samples with every event on its sample, paced at the run's rate (at most 5 s ahead). `from` starts part way. A gap is announced with a `NOT RECORDED` status. |
| `/v1/info` | Where the live feed is, and the storage in use |
| `/healthz`, `/metrics` | Health (checks the database) and Prometheus metrics |

A bad request gets a 400 that says what is wrong, for example `no channel "NOPE" in this run; it has PC, N_TP` or `limit must be a whole number from 1 to 200, got "0"`.

```bash
curl -s localhost:8091/v1/runs?limit=1
curl -s "localhost:8091/v1/runs/$RUN/samples?channels=PC,N_TP&from=4&to=6&points=500"
```

**Every block is checked before it is served.** A block whose SHA-256 does not match what the recorder wrote is never sent: `/samples` answers 500 with `the stored block at sample N failed its SHA-256 check; it is not served`, and a replay stops there with `REPLAY FAILED` and the reason. `hotfire_api_checksum_failures_total` counts them.

## Storage

| | Without a server | With one |
|---|---|---|
| Runs, events, gaps, firings, block index | [PGlite](https://pglite.dev) (PostgreSQL compiled to WebAssembly) in `HOTFIRE_DATA_DIR/db` | PostgreSQL: `HOTFIRE_DATABASE_URL` |
| Sample blocks | A folder, `HOTFIRE_DATA_DIR/blocks` (written to a temporary file, then renamed) | S3 or any S3-compatible store (SeaweedFS in compose; MinIO works the same): `HOTFIRE_S3_BUCKET` |

The schema ([`server/src/store/db.ts`](../server/src/store/db.ts)) is the same SQL on both, created at startup. PGlite serves one process, so it needs role `all`; separate recorder and API processes need PostgreSQL. Sample counts are 64-bit in the database.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `HOTFIRE_ROLE` | relay | `relay`, `recorder`, `api` or `all` (also the first argument: `node server/src/main.ts all`) |
| `HOTFIRE_RELAY_PORT` | 8090 | The relay's port, for WebSockets and HTTP |
| `HOTFIRE_API_PORT` | 8091 | The API's port |
| `HOTFIRE_RECORDER_PORT` | 8092 | The recorder's `/healthz` and `/metrics` (role `recorder`) |
| `HOTFIRE_RELAY_HOST` | 0.0.0.0 | Address to bind |
| `HOTFIRE_RELAY_URL` | ws://127.0.0.1:8090 | Where the recorder finds the relay |
| `HOTFIRE_PUBLIC_RELAY_URL` | the above | The relay as a browser reaches it, for `/v1/info` |
| `HOTFIRE_PUBLISH_TOKEN` | none | Sources must send it as `?token=…` or `Authorization: Bearer …`. Unset, anyone who can reach the port can publish, and the relay logs a warning. |
| `HOTFIRE_MAX_VIEWER_BUFFER_MB` | 16 | A viewer this far behind is disconnected |
| `HOTFIRE_DATABASE_URL` | none | `postgres://…`. Unset, PGlite in `HOTFIRE_DATA_DIR/db`. A server still starting is retried for 30 s. |
| `HOTFIRE_S3_BUCKET` | none | Blocks in this bucket (created if missing). With `HOTFIRE_S3_ENDPOINT` (an S3-compatible store), `HOTFIRE_S3_REGION`, `HOTFIRE_S3_ACCESS_KEY_ID`, `HOTFIRE_S3_SECRET_ACCESS_KEY`. Unset, a folder. |
| `HOTFIRE_DATA_DIR` | .hotfire-data | PGlite's and the blocks' folder when there is no database server or bucket |

Logs are one JSON object per line on stdout: connections, streams and runs started and ended (with their sample counts), gaps, refusals and slow viewers. On SIGTERM or SIGINT every connection is closed with code 1001, so viewers show the stream ended at once; the recorder writes what it holds before the relay goes.

**Security.** The token keeps strangers from publishing. Viewers need none: anyone who can reach the port can watch. For use beyond your own network, put the relay behind a TLS proxy (a page served over `https`, such as the live site, can only open `wss://` sockets, except to `localhost`) and restrict who can reach `/v1/live`. Sign-in and roles come later. The API has no sign-in yet either: anyone who can reach port 8091 can read every run.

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
| `hotfire_recorder_samples_total` | counter | Samples per channel recorded |
| `hotfire_recorder_blocks_written_total` | counter | Blocks written to the block store |
| `hotfire_recorder_bytes_written_total` | counter | Bytes of samples written |
| `hotfire_recorder_gap_samples_total{reason}` | counter | Samples per channel the recorder missed |
| `hotfire_recorder_write_errors_total` | counter | Block or database writes that failed |
| `hotfire_recorder_runs_total{how}` | counter | Runs started (`new`) or picked up again (`resumed`) |
| `hotfire_recorder_live_runs` | gauge | Runs being recorded now |
| `hotfire_recorder_connected` | gauge | 1 while connected to the relay |
| `hotfire_api_requests_total{route,status}` | counter | HTTP requests |
| `hotfire_api_blocks_read_total` | counter | Blocks read from the block store (verified blocks are cached) |
| `hotfire_api_checksum_failures_total` | counter | Stored blocks that failed their SHA-256 check |
| `hotfire_api_replays` | gauge | Replays being sent now |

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

[`test/runs.test.ts`](../test/runs.test.ts) runs with `npm test` too, on PGlite in memory and a temporary folder:

- **the round trip**: the Game Master's simulator → relay → recorder → API → HotFire's own WebSocket client and hub. Two seconds of the cryogenic engine replay bit for bit on all 26 channels, with each of three stand changes on its sample and the firing found from the stand state; a replay from 1.5 s starts with the stand state at that moment;
- **samples**: raw values are the float32 values sent; 97 min/max buckets over 3000 samples match a float64 reference exactly, a one-sample spike included;
- **a tampered block** (one bit flipped): `/samples` answers 500 naming the block, the blocks before it are still served, and a replay stops there with the reason;
- **gaps**: a late join and a dropped connection give exactly `[0, 300)` and `[1000, 1500)`, `null` in `/samples`, and `NOT RECORDED` in the replay;
- **restarts**: a recorder that restarts picks the same run up with the gap it missed; a stream that ends while no recorder is running is closed as *ended while the recorder was away*;
- paging, filters and every 400 and 404, a replay of a run that is not there, and the OpenAPI document against the routes the API serves.

CI runs the backend's tests again on **PostgreSQL and SeaweedFS** (S3-compatible) (`HOTFIRE_TEST_DATABASE_URL`, `HOTFIRE_TEST_S3_ENDPOINT`), builds the container image and checks the relay's token handling, then starts the whole backend with `docker compose up --wait` and checks that the API is on PostgreSQL and S3 and the recorder is connected ([`test.yml`](../.github/workflows/test.yml)).

## Design choices

- **The relay passes the protocol through; it does not translate it.** HotFire, the Game Master and any third-party source already agree on one protocol. A relay that spoke another would need a second client in HotFire and a second code path to test.
- **Cut off slow viewers rather than drop their frames.** Dropped frames would shift every later sample in time without anyone seeing it, and HotFire's detector would judge wrong data. A closed socket is visible, and HotFire recovers from it by itself.
- **No compression.** Sensor noise makes float32 samples almost incompressible, and per-message deflate would cost CPU for every viewer. It is off.
- **TypeScript run directly by Node.** Node runs the `.ts` files as they are (type stripping), so there is no build step, the image holds no compiler, and the relay imports the protocol types from the same `src/shared/ingest-protocol.ts` as HotFire and the Game Master. A test fails if the relay imports anything of HotFire's or the Game Master's.
- **Few dependencies.** [`ws`](https://github.com/websockets/ws) for WebSockets, [`pg`](https://node-postgres.com) and [PGlite](https://pglite.dev) for the database, and the AWS SDK's S3 client for the block store. The Prometheus metrics are written by hand.
- **The recorder is a viewer of the relay, not part of it.** The relay stays small and never waits on a disk or a database; a recorder that is slow or down costs the live viewers nothing. What it missed is recorded as a gap with its exact range, because the relay tells every late joiner how many samples came before.
- **Samples in blocks, everything else in SQL.** A second of samples is one object, in the stream's own binary format, so nothing is converted and storage is as cheap as object storage gets; the database holds what is queried: runs, events, firings, gaps and the block index with each block's checksum.
- **A replay is a stream of the same protocol.** HotFire needs no second client, and a replay goes through the same decoding, GPU pipeline and detector as the live run did.
- **PGlite and a folder for development, PostgreSQL and S3 in production, the same code.** Nothing to install to run the whole backend or its tests, and CI runs the same tests on the real servers.
