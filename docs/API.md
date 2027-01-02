# HotFire ingest API

HotFire only displays data. Anything can feed it: a DAQ gateway, a replay tool, a test bench script, or the Game Master simulator that ships with this repo. This page describes everything a data source needs. The protocol types are in [`src/shared/ingest-protocol.ts`](../src/shared/ingest-protocol.ts).

- [Channels](#channels)
- [Ways in](#ways-in): WebSocket, `postMessage`, `BroadcastChannel`, `window.HotFire`, file or URL
- [The protocol](#the-protocol): `stream`, `samples`, `status`, `state`, `end`
- [Formats](#formats): CSV / TSV, JSON, NDJSON, binary arrays, WAV
- [Rules](#rules): missing values, sample rate, several sources, limits
- [Examples](#examples)

## Channels

Which channels HotFire reads is set by the **engine spec** it runs (see the [README](../README.md#engine-specs)): each sensor has a unique ID, a unit, a range and calibration, redlines and an expected reading. A source may send any subset, under a sensor's ID, its tag, its name or one of its other column names. Names are matched case-insensitively, ignoring spaces, `_`, `-`, `.`, and a trailing unit in brackets, so `PC`, `pc`, `PC [psia]` and `Chamber pressure` are the same channel. `window.HotFire.channels` lists the running spec's sensors (`index`, `id`, `tag`, `name`, `unit`).

The built-in example, the 100 lbf biprop thruster the Game Master simulates, has 16 measured channels:

| # | ID | Also accepted | Unit (when `units: "eu"`) | ADC calibration (when `units: "counts"`) |
|---|---|---|---|---|
| 0 | `PC` | `Chamber pressure` | psia | 0–300 psia over 0–65535 |
| 1 | `PINJ_OX` | `PINJ-OX`, `Ox injector pressure` | psia | 0–500 |
| 2 | `PINJ_FU` | `PINJ-FU`, `Fuel injector pressure` | psia | 0–500 |
| 3 | `PT_OX` | `PT-OX`, `PTANK_OX`, `Ox run-tank pressure` | psia | 0–500 |
| 4 | `PT_FU` | `PT-FU`, `PTANK_FU`, `Fuel run-tank pressure` | psia | 0–500 |
| 5 | `FM_OX` | `FM-OX`, `MDOT_OX`, `Ox mass flow (MON-3)` | g/s | −10–200 |
| 6 | `FM_FU` | `FM-FU`, `MDOT_FU`, `Fuel mass flow (MMH)` | g/s | −10–200 |
| 7 | `LC_F` | `LC-F`, `THRUST`, `Thrust (load cell)` | N | −200–1000 |
| 8 | `TC_WALL` | `TC-WALL`, `T_WALL`, `Chamber wall temperature` | °C | −50–1400, quadratic |
| 9 | `TC_THR` | `TC-THR`, `T_THROAT`, `Throat temperature` | °C | −50–1400, quadratic |
| 10 | `TC_OXF` | `TC-OXF`, `T_OX_FEED`, `Ox feed temperature` | °C | −50–100 |
| 11 | `TC_FUF` | `TC-FUF`, `T_FU_FEED`, `Fuel feed temperature` | °C | −50–100 |
| 12 | `ACC_X` | `ACC-X`, `Injector vibration, X` | g | −100–100 |
| 13 | `ACC_Y` | `ACC-Y`, `Injector vibration, Y` | g | −100–100 |
| 14 | `P_CELL` | `P-CELL`, `Vacuum cell pressure` | torr | 0–50 |
| 15 | `FV_CMD` | `FV-CMD`, `VALVE`, `Main valve command` | 0 / 1 | 0–1 |

The exact numbers are in its spec, [`examples/biprop-100lbf/`](https://github.com/Chriskm235/HotFire-Examples/tree/main/biprop-100lbf). `O/F`, `ISP` and `C*` are **computed on the GPU** from the spec's formulas (PC, flows and thrust), so values sent for them are ignored. The [solid motor example](../src/shared/spec/examples/solid-motor.hotfire.json) reads `PC`, `LC_F`, `TC_FWD`, `TC_AFT`, `TC_NOZ`, `ACC_AX`, `ACC_RAD`, `P_AMB` and `IGN_CMD` instead. A column named `t`, `time`, `timestamp` or `seconds` is the sample time in seconds; HotFire uses it only to work out the sample rate. Any other name is ignored and listed in the viewer's **Data source** panel.

## Ways in

| Transport | Use it from | Accepts |
|---|---|---|
| **WebSocket** (HotFire is the client) | A DAQ gateway on your network, or [HotFire's relay server](SERVER.md) at `ws://host:8090/v1/live` | Text frames: protocol messages as JSON, CSV / TSV, NDJSON. Binary frames: samples for the current stream. |
| **`window.postMessage`** | A page that opened HotFire (`window.open`) or embeds it in an `<iframe>`, from any origin | Protocol messages, JSON documents, CSV / NDJSON text, typed arrays |
| **`BroadcastChannel('hotfire-ingest-v1')`** | Another page or worker of the same origin (this is how the Game Master works) | Protocol messages |
| **`window.HotFire`** | A script in HotFire's own page: the console, an extension, a test harness | Everything above, via `openStream()`, `send()`, `ingestText()`, `load()`, `connect()` |
| **File or URL** | The **Data source** panel, drag and drop, or `?replay=<url>` | CSV, TSV, JSON, NDJSON, WAV, raw binary; replayed in real time |

HotFire is a static site, so it cannot listen on a port. For a live feed, run a WebSocket server next to your DAQ and open:

```
https://chriskm235.github.io/HotFire/?source=ws://192.168.1.20:8080
```

A page served over `https` can only open `wss://` sockets, except to `localhost`. HotFire reconnects automatically, backing off to one try every 10 s.

To reach HotFire on other machines without writing a server, publish to the [relay server](SERVER.md) instead: it takes the same protocol at `/v1/publish` and passes it to every viewer at `/v1/live`.

### URL options

| Option | Meaning |
|---|---|
| `?source=ws://host:port` | Connect to a WebSocket source |
| `?replay=<url>` | Fetch a recording and replay it (the server must allow CORS) |
| `?rate=20000` | Sample rate for data that does not state one |
| `?units=counts` | Values are ADC counts (default `eu`, engineering units) |
| `?dtype=int16&layout=planar` | How to read binary data that does not describe itself |
| `?channels=PC,PINJ-OX,LC-F` | Column order for binary data or CSV without a header |

### Heartbeat

Once ready, every viewer sends this every 500 ms on the `BroadcastChannel`, to `window.opener`, to `window.parent`, and up any WebSocket it has open, as a text frame:

```json
{ "hotfire": 1, "type": "viewer", "viewerId": "k3j2…", "showing": "gm-…", "paused": false }
```

Wait for it before sending through `postMessage`. A source that sees `showing` is not its stream id can send its `stream` message again. The Game Master does exactly this, so a viewer opened later picks it up. A WebSocket source that does not want the heartbeat can ignore the text frames it receives; the relay server passes them on to every source.

### The same stream by two routes

A stream belongs to the transport it was announced on. If the same stream id also arrives by another route (the Game Master on its `BroadcastChannel` and through a relay, say), HotFire ignores the copy and counts it under **Copies ignored** in the Data source panel. If the owning route sends nothing for 2 s, the other route takes the stream over, in the same stream, and an `end` from the old route no longer ends it.

## The protocol

Every message is a plain object with `hotfire: 1` and a `type`.

### `stream`: describe the data (send first)

```json
{
  "hotfire": 1, "type": "stream",
  "id": "stand3-2026-12-28T09:14",
  "source": "Stand 3 DAQ",
  "sampleRate": 20000,
  "units": "eu",
  "channels": ["PC", "PINJ-OX", "PINJ-FU", "FM-OX", "FM-FU", "LC-F"],
  "dtype": "float32",
  "layout": "interleaved",
  "pacing": "live"
}
```

| Field | Required | Default | Meaning |
|---|---|---|---|
| `id` | yes | | Unique per stream. Sending the same `stream` again is harmless. |
| `source` | yes | | Name shown in the viewer |
| `sampleRate` | yes | | Samples per second per channel, 1 Hz – 1 MHz |
| `units` | | `"eu"` | `"eu"`: engineering units, used as sent. `"counts"`: 16-bit ADC counts, calibrated on the GPU |
| `channels` | | every sensor of the running spec, in its order | Name of each column of `rows` and binary data |
| `dtype` | | `"float32"` | Binary element type: `float32` `float64` `int16` `uint16` `int32` `uint32`, little-endian |
| `layout` | | `"interleaved"` | Binary order: `interleaved` (c0 c1 c2 c0 c1 c2 …) or `planar` (all of c0, then all of c1, …) |
| `pacing` | | `"live"` | `"live"`: show data as it arrives. `"replay"`: play it at `sampleRate`, so a file sent all at once takes its real length |
| `spec` | | | `{ "id", "name", "hash" }`: the engine spec the data is for. The [recorder](SERVER.md#recorder) keeps it with the run, and HotFire's Past runs opens a run on its engine. |
| `firing` | | | The channel that is above 0.5 while the engine is commanded to fire. The recorder finds the run's firings from it. |
| `relay` | | | Added by the [relay](SERVER.md#relay) when a viewer joins mid-run: `{ "samplesBefore": n }`, the samples per channel the stream had sent before. |

A new `stream` takes over the display: the viewer clears its buffer and starts again at the new rate.

### `samples`: the data

```json
{ "hotfire": 1, "type": "samples", "stream": "stand3-…", "columns": { "PC": [125.1, 125.0], "LC-F": [444.2, 444.9] } }
```

Use whichever payload is natural (exactly one per message):

| Payload | Shape | Good for |
|---|---|---|
| `data` | `ArrayBuffer` or typed array, read with the stream's `dtype`, `layout` and `channels` | High rates; binary WebSocket frames carry this without the wrapper |
| `columns` | `{ "PC": [..], "PT-OX": [..] }` | Batches from numeric code |
| `rows` | `[[125.1, 163.0, …], …]` in the stream's `channels` order | Compact JSON |
| `records` | `[{ "PC": 125.1, "PT-OX": 250 }, …]` | Database rows, log lines |

Send blocks of 10–50 ms. One message per sample works, but costs more.

### `status`: a line of text for the operator (optional)

```json
{ "hotfire": 1, "type": "status", "stream": "stand3-…", "text": "MAIN STAGE", "detail": "T+3.21 s" }
```

Shown in the viewer's status pill, e.g. **Stand 3 DAQ · MAIN STAGE** `T+3.21 s`.

### `state`: the stand's discretes (optional)

```json
{ "hotfire": 1, "type": "state", "stream": "stand3-…", "stand": "armed", "valves": { "HV-101": true, "PV-201": true, "VV-202": false } }
```

The firing-control state and the valve and pump commands, as a stand's DAQ records them beside its analog channels. HotFire keeps them for the whole run, sample by sample. HotFire shows them: a state badge in the top bar, on every tab, and on the **Schematic** tab each valve drawn filled when open. When you scrub the timeline back, it shows them as they were at the playhead. A spec's schematic formulas can use them too: `PG_401` is 1 while PG-401 is open, so the biprop's purge line moves only then.

- **`stand`**: one of `safe`, `armed`, `countdown`, `firing`, `postfire` (post-fire purge), `abort`, or `auto` (an automatic sequence is running the stand, with no operator arm state). `null` means the source has no firing-control state.
- **`valves`**: `true` for open (pumps: on), `false` for closed, by tag. Unknown tags are ignored.

| Tag | Item |
|---|---|
| `HV-101` | Helium isolation |
| `PV-201` / `PV-301` | Ox / fuel tank pressurisation |
| `VV-202` / `VV-302` | Ox / fuel tank vent |
| `PG-401` | GN₂ injector purge |
| `VP-501` | Cell vacuum pumps |

The main propellant valve is not here: its command is the analog channel `FV-CMD`, recorded at the full sample rate.

**Timing.** A `state` message applies from the **next sample** the source sends. To place a change exactly, send it between the `samples` message that ends before the change and the one that starts at it. HotFire keeps that position, however it batches the samples afterwards.

**Partial updates.** Each field sent replaces what the viewer knew; a field left out keeps its last value. `valves` may name only the valves that changed.

**Optional.** A source that never sends `state` sees no state badge, and the schematic without the stand valves. A viewer that starts showing a stream mid-run uses the state the stream last reported, from its first sample shown, so re-send the full state when you re-announce a stream.

### `end`: the stream is finished (optional)

```json
{ "hotfire": 1, "type": "end", "stream": "stand3-…", "reason": "test complete" }
```

Without it, a live stream that goes quiet for 2 s is shown as *no data for N s*. The last data stays on screen either way.

## Formats

The same numbers in every format. Each file below is one test stand reading at 1 kHz. The Game Master's **Download a recording** panel writes real examples of each format.

### CSV / TSV

```csv
# source = Stand 3 DAQ
# sample_rate = 1000
# units = eu
t,PC,PINJ-OX,FM-OX,FM-FU,LC-F
0.000,125.1,163.0,94.0,57.0,444.2
0.001,125.0,163.1,94.1,56.9,444.9
```

- The delimiter is found from the first line: tab, then `;`, then `,`. Fields may be double-quoted.
- The first line is a header if any field in it is not a number. Without one, columns follow `?channels=` or the running spec's sensor order.
- `# key = value` comment lines may set `sample_rate` (or `rate`, `fs`), `units` and `source`.
- With no stated rate, HotFire uses the `t` column: (rows − 1) / (t_last − t_first).
- Over a WebSocket, send the header once, then rows in any pieces; a row may even span two frames.

### JSON

One document: the `stream` fields and one payload together. `hotfire`, `type` and `id` are optional here.

```json
{ "source": "Stand 3 DAQ", "sampleRate": 1000, "units": "eu",
  "columns": { "PC": [125.1, 125.0], "FM-OX": [94.0, 94.1], "FM-FU": [57.0, 56.9] } }
```

`"records": [{…}, …]` or `"channels": [...], "rows": [[…], …]` work in place of `columns`. A bare array of records or rows also works if the rate is known (from `?rate=` or a `t` key).

### NDJSON (JSON Lines)

One JSON value per line. A line may be a protocol message or one sample as a record:

```
{"hotfire":1,"type":"stream","id":"bench","source":"Bench","sampleRate":1000,"units":"eu"}
{"t":0.000,"PC":125.1,"FM-OX":94.0}
{"t":0.001,"PC":125.0,"FM-OX":94.1}
```

Consecutive records are batched, so a large file loads quickly.

### Binary arrays

Raw little-endian numbers, described by the `stream` message: `dtype`, `layout` and `channels`. A payload must hold a whole number of samples across all channels, or it is refused. To replay a binary file, give it an extension (`.bin`, `.raw`, `.dat`, `.f32`, `.f64`, `.i16`, `.u16`, `.i32`, `.u32`) and describe it in the URL, e.g. `?rate=20000&dtype=uint16&layout=planar&units=counts`.

While its engine is on (it starts off, until **Start**), the Game Master streams this way: the spec's sample rate (20 kHz for the biprop), `float32`, `planar`, `eu`, one channel per sensor id, one message every 20 ms.

### WAV

Multichannel RIFF/WAVE with PCM (16-, 24- or 32-bit integer) or IEEE float (32- or 64-bit) samples. The sample rate and channel count come from the file. Channels follow the running spec's sensor order unless `?channels=` says otherwise. Values are used exactly as stored, so write engineering units as float WAV.

## Rules

- **Missing channels.** A channel a source never sends is shown as *no data*. It has no readouts and raises no redline alarms. A derived channel (O/F, Isp and c* for the biprop) is *no data* when a sensor its formula reads is missing.
- **Missing values.** An empty cell, `null`, `NaN` or a non-number holds that channel's previous value, and the **Data source** panel counts how many were filled. A NaN never reaches the GPU, because one would turn every statistic on its channel into NaN.
- **One stream at a time.** The most recently announced stream is shown. Samples for other streams are counted and dropped.
- **Falling behind.** A live stream may have up to 2¹⁹ samples per channel waiting (26 s at 20 kHz). After that the oldest are dropped and counted. This happens if the viewer's tab is hidden for a long time. Replays are never dropped.
- **Errors** never stop the viewer. They are shown in the **Data source** panel and returned by `HotFire.status().lastError`.
- **Security.** HotFire accepts data from any page that opens or embeds it, and shows where data comes from. It only displays data, never stores or sends it anywhere.

## Examples

### From the browser console or an extension

```js
const s = HotFire.openStream({ source: 'Console', sampleRate: 1000, units: 'eu' });
let k = 0;
setInterval(() => {
  const PC = Array.from({ length: 50 }, () => 125 + 5 * Math.sin(k++ / 100));
  s.push({ columns: { PC, 'FM-OX': PC.map(() => 94), 'FM-FU': PC.map(() => 57) } });
}, 50);
s.state({ stand: 'safe', valves: { 'HV-101': true } }); // from the next sample pushed
// later: s.end()
HotFire.status(); // { source, sampleRate, health, received, dropped, missing, lastError }
```

### From another page, with `postMessage`

[`examples/postmessage.html`](../examples/postmessage.html) ([live](https://chriskm235.github.io/HotFire/examples/postmessage.html)) opens HotFire, waits for its heartbeat, then sends records every 50 ms.

### From a DAQ gateway, over a WebSocket

[`examples/websocket-source.mjs`](../examples/websocket-source.mjs) is a WebSocket server written with no dependencies:

```bash
node examples/websocket-source.mjs           # binary float32 frames on ws://localhost:8080
node examples/websocket-source.mjs --csv     # CSV text frames
```

Then open HotFire with `?source=ws://localhost:8080`. The same pattern works from Python, C# or LabVIEW: send one JSON `stream` text frame, then binary frames of interleaved float32.

```python
# pip install websockets
import asyncio, json, struct, websockets
async def feed(ws):
    await ws.send(json.dumps({"hotfire": 1, "type": "stream", "id": "py", "source": "Python rig",
                              "sampleRate": 1000, "units": "eu", "channels": ["PC", "LC-F"]}))
    while True:
        await ws.send(struct.pack("<100f", *([125.0, 444.8] * 50)))   # 50 samples × 2 channels
        await asyncio.sleep(0.05)
async def main():
    async with websockets.serve(feed, "localhost", 8080):
        await asyncio.Future()
asyncio.run(main())
```

### From a recorded file

Drop a CSV, JSON, NDJSON or WAV file on the viewer, or link to one:

```
https://chriskm235.github.io/HotFire/?replay=https://example.com/runs/stand3-0412.csv
```
