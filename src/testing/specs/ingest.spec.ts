import { suite, test, type TestTools } from '../harness';
import { CH, CHANNELS, NUM_RAW, evalCal } from '../../shared/channels';
import { INGEST_CHANNEL, type StreamMessage } from '../../shared/ingest-protocol';
import { SourceHub } from '../../hotfire/ingest/hub';
import { Adapter } from '../../hotfire/ingest/adapter';
import { resolveColumn } from '../../hotfire/ingest/channel-map';
import { binaryTable, parseWav } from '../../hotfire/ingest/decoders';
import { loadRecording } from '../../hotfire/ingest/transports';
import { TelemetryEngine } from '../../hotfire/gpu/engine';
import { writeRecording, RECORDING_FORMATS } from '../../gamemaster/recording';
import { euToCounts, sensorCal } from '../../shared/spec/channel-set';
import { BIPROP } from '../../shared/channels';
import { BIPROP_RATE, bipropSim } from '../biprop-sim';

/** A hub on a clock the test controls. */
function rig() {
  const clock = { t: 0 };
  const hub = new SourceHub(() => clock.t);
  const errors: string[] = [];
  hub.on((e) => {
    if (e.type === 'error') errors.push(e.message);
  });
  return { hub, clock, errors };
}

/** Take everything queued; return the values of each stand channel. */
function drain(hub: SourceHub) {
  const out = new Float32Array(NUM_RAW * Math.max(1, hub.queue.queued));
  const { count, units } = hub.queue.take(hub.queue.queued, out);
  return { count, units, ch: (c: number) => Array.from(out.subarray(c * count, (c + 1) * count)) };
}

const show = (a: ArrayLike<number>) => `[${Array.from(a).join(', ')}]`;
const errorsOf = (errors: string[]) => (errors.length ? errors.join(' | ') : 'none');

function feedText(text: string, defaults = {}) {
  const r = rig();
  const a = new Adapter(r.hub, 'test', defaults, 'test');
  a.receive(text);
  a.finish();
  return r;
}

/** A WAV file built by hand, byte by byte, so the WAV test does not depend on any writer it is testing. */
function wav(format: 1 | 3, bits: 16 | 32, channels: number, rate: number, values: number[]): ArrayBuffer {
  const bytes = values.length * (bits / 8);
  const buf = new ArrayBuffer(44 + bytes);
  const dv = new DataView(buf);
  [...'RIFF'].forEach((c, i) => dv.setUint8(i, c.charCodeAt(0)));
  dv.setUint32(4, 36 + bytes, true);
  [...'WAVEfmt '].forEach((c, i) => dv.setUint8(8 + i, c.charCodeAt(0)));
  dv.setUint32(16, 16, true);
  dv.setUint16(20, format, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * channels * (bits / 8), true);
  dv.setUint16(32, channels * (bits / 8), true);
  dv.setUint16(34, bits, true);
  [...'data'].forEach((c, i) => dv.setUint8(36 + i, c.charCodeAt(0)));
  dv.setUint32(40, bytes, true);
  values.forEach((v, i) => (bits === 16 ? dv.setInt16(44 + i * 2, v, true) : dv.setFloat32(44 + i * 4, v, true)));
  return buf;
}

async function gpuMeans(t: TestTools, hub: SourceHub, rate: number) {
  const engine = new TelemetryEngine(t.gpu.ctx, { sampleRate: rate, capacity: 1 << 14, maxChunk: 4096, fftSize: 4096 });
  const staging = new Float32Array(NUM_RAW * 4096);
  const enc = t.gpu.device.createCommandEncoder();
  const got = hub.queue.take(4096, staging);
  engine.ingest(enc, staging.subarray(0, NUM_RAW * got.count), got.count, got.units);
  engine.analyze(enc, got.count, got.count, 64);
  t.gpu.ctx.submit(enc);
  await engine.afterSubmit();
  return { n: got.count, window: engine.latest!.window };
}

export const ingestSuite = suite('10 · Data ingest API: formats, streams and the HotFire / Game Master boundary', 'src/hotfire/ingest/*.ts', [
  test(
    'CSV with a header and a time column: each column lands on its channel, and the sample rate comes from the time column',
    'CSV is the format most test software can export. HotFire must place every value on the right channel and work out the rate (3 rows 50 µs apart = 20 kHz) without being told.',
    async (t) => {
      const { hub, errors } = feedText('t,PC,PINJ-OX,FM-FU\n0,125.0,163.0,57.0\n0.00005,125.5,163.5,57.5\n0.0001,126,164,58\n');
      const s = hub.active!;
      t.equal('errors', errorsOf(errors), 'none');
      t.equal('sample rate (Hz)', s.meta.sampleRate, 20_000);
      t.equal('channels matched', s.plan.matched.join(', '), 'PC, PINJ-OX, FM-FU');
      t.equal('channels the file does not have', s.plan.missing.length, 13);
      const d = drain(hub);
      t.equal('samples per channel', d.count, 3);
      t.equal('PC (psia)', show(d.ch(CH.PC)), '[125, 125.5, 126]');
      t.equal('PINJ-OX (psia)', show(d.ch(CH.PINJ_OX)), '[163, 163.5, 164]');
      t.equal('FM-FU (g/s) on channel 6, not column 3', show(d.ch(CH.MDOT_FU)), '[57, 57.5, 58]');
      t.equal('an absent channel (PT-OX) reads 0, and HotFire shows it as "no data"', show(d.ch(CH.PTANK_OX)), '[0, 0, 0]');
      t.equal('units (CSV default)', d.units, 'eu');
    },
  ),
  test(
    'Channel names are matched however they are written, and O/F, Isp, c* and unknown names are ignored',
    'Sources name columns in their own style. A near-miss must still land on the right channel, and a value for a quantity the GPU derives must not be mistaken for a measurement.',
    async (t) => {
      const role = (n: string) => {
        const r = resolveColumn(n);
        return r.kind === 'raw' ? CHANNELS[r.ch].tag : r.kind;
      };
      for (const n of ['PC', 'pc', 'Chamber pressure', 'PC [psia]', 'PC (psia)']) t.equal(`"${n}"`, role(n), 'PC');
      for (const n of ['PINJ-OX', 'PINJ_OX', 'pinj ox', 'Ox injector pressure']) t.equal(`"${n}"`, role(n), 'PINJ-OX');
      t.equal('"PTANK_OX" (the code name)', role('PTANK_OX'), 'PT-OX');
      t.equal('"MDOT_FU" (the code name)', role('MDOT_FU'), 'FM-FU');
      t.equal('"VALVE" (the code name)', role('VALVE'), 'FV-CMD');
      for (const n of ['t', 'time', 'Time (s)', 'timestamp']) t.equal(`"${n}"`, role(n), 'time');
      for (const n of ['O/F', 'ISP', 'C*']) t.equal(`"${n}"`, role(n), 'derived');
      t.equal('"PC2"', role('PC2'), 'unknown');
    },
  ),
  test(
    'An empty or non-numeric value holds the channel’s previous value: no NaN ever reaches the GPU',
    'One NaN in a window turns every mean, σ and redline check on that channel into NaN. Gaps must be filled, and counted so the operator can see it happened.',
    async (t) => {
      const { hub } = feedText('# sample_rate = 1000\nPC,PT-OX\n125,250\n,251\nn/a,252\n126,\n');
      const s = hub.active!;
      const d = drain(hub);
      t.equal('PC: 125, empty, "n/a", 126', show(d.ch(CH.PC)), '[125, 125, 125, 126]');
      t.equal('PT-OX: 250, 251, 252, empty', show(d.ch(CH.PTANK_OX)), '[250, 251, 252, 252]');
      t.equal('values replaced', s.replaced, 3);
      t.isTrue('every value is finite', [...d.ch(CH.PC), ...d.ch(CH.PTANK_OX)].every(Number.isFinite), 'checked 8 values');
    },
  ),
  test(
    'Tab and semicolon delimiters are found from the header; quoted names keep their commas; comment lines set rate, units and source',
    'Spreadsheets export TSV and, in many locales, semicolon-separated files. Metadata in comments lets a plain text file describe itself.',
    async (t) => {
      const tsv = feedText('# sample_rate = 500\nPC\tPT-FU\n120\t240\n121\t241\n').hub;
      t.equal('TSV: PC', show(drain(tsv).ch(CH.PC)), '[120, 121]');
      const semi = feedText('# rate: 100\n"PC (psia, abs)";"Thrust (load cell)"\n125;444\n').hub;
      const d = drain(semi);
      t.equal('semicolons with quoted names: PC', show(d.ch(CH.PC)), '[125]');
      t.equal('semicolons with quoted names: thrust', show(d.ch(CH.THRUST)), '[444]');
      const meta = feedText('# sample_rate = 1000 Hz\n# units = counts\n# source = Stand 3 DAQ\nPC\n32768\n').hub.active!.meta;
      t.equal('"# sample_rate = 1000 Hz"', meta.sampleRate, 1000);
      t.equal('"# units = counts"', meta.units, 'counts');
      t.equal('"# source = Stand 3 DAQ"', meta.source, 'Stand 3 DAQ');
    },
  ),
  test(
    'JSON columns, JSON records, NDJSON lines and JSON rows carrying the same numbers give the same samples',
    'Each JSON shape suits a different sender (a batch export, a database query, a log line per sample, a compact array). All must mean the same thing.',
    async (t) => {
      const want = '[125, 125.5, 126]';
      const columns = feedText(JSON.stringify({ sampleRate: 1000, columns: { PC: [125, 125.5, 126], 'PT-OX': [250, 250, 250] } })).hub;
      t.equal('document with columns', show(drain(columns).ch(CH.PC)), want);
      const records = feedText(JSON.stringify({ sampleRate: 1000, records: [{ PC: 125 }, { PC: 125.5 }, { PC: 126 }] })).hub;
      t.equal('document with records', show(drain(records).ch(CH.PC)), want);
      const nd = feedText('{"t":0,"PC":125}\n{"t":0.001,"PC":125.5}\n{"t":0.002,"PC":126}\n');
      t.equal('NDJSON records (rate from t)', nd.hub.active!.meta.sampleRate, 1000);
      t.equal('NDJSON records', show(drain(nd.hub).ch(CH.PC)), want);
      const rows = feedText(JSON.stringify({ sampleRate: 1000, channels: ['PT-OX', 'PC'], rows: [[250, 125], [250, 125.5], [250, 126]] })).hub;
      t.equal('document with rows in a declared channel order', show(drain(rows).ch(CH.PC)), want);
    },
  ),
  test(
    'Binary: interleaved float32 and planar uint16 holding the same numbers decode to the same samples; a short payload is refused',
    'Binary frames are how a real DAQ sends 320,000 samples/s without text overhead. Byte order is little-endian on every host, both layouts must agree, and a payload that does not fill whole samples is an error, not garbage.',
    async (t) => {
      // 3 channels × 2 samples: channel c, sample i = 10·c + i
      const inter = binaryTable(new Float32Array([0, 10, 20, 1, 11, 21]), 'float32', 'interleaved', 3);
      const planar = binaryTable(new Uint16Array([0, 1, 10, 11, 20, 21]), 'uint16', 'planar', 3);
      const read = (tb: ReturnType<typeof binaryTable>) => show([0, 1, 2].flatMap((c) => [tb.get(c, 0), tb.get(c, 1)]));
      t.equal('interleaved float32', read(inter), '[0, 1, 10, 11, 20, 21]');
      t.equal('planar uint16', read(planar), '[0, 1, 10, 11, 20, 21]');
      const bytes = new Uint8Array([0xfe, 0xff, 0x00, 0x80]); // little-endian int16: −2, −32768
      const i16 = binaryTable(bytes, 'int16', 'interleaved', 1);
      t.equal('int16 bytes FE FF 00 80', show([i16.get(0, 0), i16.get(0, 1)]), '[-2, -32768]');
      let msg = 'no error';
      try {
        binaryTable(new Float32Array(5), 'float32', 'interleaved', 3);
      } catch (e) {
        msg = (e as Error).message;
      }
      t.equal('5 values for 3 channels', msg, '5 values do not divide into 3 channels');
    },
  ),
  test(
    'WAV: float32 and 16-bit PCM files give their sample rate, channel count and values',
    'WAV is the most widely supported multichannel binary format, and it describes itself. The files here are built byte by byte in the test.',
    async (t) => {
      const f = parseWav(wav(3, 32, 2, 48_000, [125, 250, 125.5, 251]));
      t.equal('float32: sample rate', f.sampleRate, 48_000);
      t.equal('float32: channels', f.channels, 2);
      t.equal('float32: encoding', f.encoding, 'float32');
      t.equal('float32: channel 0', show([f.table.get(0, 0), f.table.get(0, 1)]), '[125, 125.5]');
      t.equal('float32: channel 1', show([f.table.get(1, 0), f.table.get(1, 1)]), '[250, 251]');
      const p = parseWav(wav(1, 16, 1, 8000, [-32768, 0, 32767]));
      t.equal('PCM16: encoding', p.encoding, 'pcm16');
      t.equal('PCM16: values (stored integers)', show([0, 1, 2].map((i) => p.table.get(0, i))), '[-32768, 0, 32767]');
    },
  ),
  test(
    'Every recording format the Game Master writes reads back in HotFire as the same data',
    'The Game Master’s downloads are the worked examples of each format in docs/API.md. Writing with one side and reading with the other checks that the two agree on the format, and not only with themselves.',
    async (t) => {
      const rate = BIPROP_RATE;
      const n = 50;
      const sim = await bipropSim(7);
      sim.setMode('burn');
      sim.generate(rate); // 1 s into the held burn
      const values = sim.generate(n);
      sim.close();
      const sensors = BIPROP.spec.sensors;
      const eu = (ch: number, i: number) => values[ch * n + i];
      for (const f of RECORDING_FORMATS) {
        const { hub, errors } = rig();
        await loadRecording(hub, new File([writeRecording(values, n, rate, f.id, 'eu', sensors)], `run.${f.ext}`));
        const s = hub.active;
        const d = drain(hub);
        let worst = 0;
        for (let ch = 0; ch < NUM_RAW; ch++) {
          const got = d.ch(ch);
          for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(got[i] - eu(ch, i)) / Math.max(1, Math.abs(eu(ch, i))));
        }
        t.equal(`${f.label}: errors`, errorsOf(errors), 'none');
        t.equal(`${f.label}: sample rate`, s?.meta.sampleRate ?? null, rate);
        t.equal(`${f.label}: samples`, d.count, n);
        t.isTrue(`${f.label}: all 16 channels within 1e-5 relative (the text formats keep the sensor's decimals + 3)`, worst < 1e-5, `worst ${worst.toExponential(2)}`);
      }
      const { hub } = rig();
      await loadRecording(hub, new File([writeRecording(values, n, rate, 'csv', 'counts', sensors)], 'run.csv'));
      const d = drain(hub);
      const pcCal = sensorCal(sensors[CH.PC]);
      t.equal('CSV in ADC counts: units', d.units, 'counts');
      t.equal('CSV in ADC counts: PC counts, exactly its calibration inverted', show(d.ch(CH.PC).slice(0, 3)), show([0, 1, 2].map((i) => euToCounts(pcCal, values[CH.PC * n + i]))));
    },
  ),
  test(
    'Stream rules: a repeated announcement changes nothing, a new stream takes over, and bad fields are refused with a message naming them',
    'Several sources may be open at once. The viewer must show exactly one, switch cleanly, and explain anything it refuses.',
    async (t) => {
      const { hub, errors } = rig();
      const a: StreamMessage = { hotfire: 1, type: 'stream', id: 'a', source: 'A', sampleRate: 1000 };
      hub.handle(a, 'test');
      hub.handle({ hotfire: 1, type: 'samples', stream: 'a', columns: { PC: [1, 2, 3] } }, 'test');
      hub.handle(a, 'test');
      t.equal('after re-announcing A: still showing', hub.active!.meta.id, 'a');
      t.equal('after re-announcing A: samples kept', hub.queue.queued, 3);
      hub.handle({ hotfire: 1, type: 'stream', id: 'b', source: 'B', sampleRate: 2000 }, 'test');
      t.equal('after B announces: showing', hub.active!.meta.id, 'b');
      t.equal('after B announces: A’s samples cleared', hub.queue.queued, 0);
      hub.handle({ hotfire: 1, type: 'samples', stream: 'a', columns: { PC: [4] } }, 'test');
      t.equal('samples from A while showing B: queued', hub.queue.queued, 0);
      t.equal('samples from A while showing B: counted as ignored', hub.ignored, 1);
      hub.handle({ hotfire: 1, type: 'samples', stream: 'zz', rows: [[1]] }, 'test');
      hub.handle({ hotfire: 1, type: 'stream', id: 'c', source: 'C', sampleRate: 0 }, 'test');
      hub.handle({ hotfire: 1, type: 'stream', id: 'd', source: 'D', sampleRate: 100, units: 'volts' as never }, 'test');
      hub.handle({ hotfire: 1, type: 'stream', id: 'e', source: 'E', sampleRate: 100, dtype: 'int8' as never }, 'test');
      t.equal('unknown stream', errors[0], 'samples for unknown stream "zz"; send a "stream" message first');
      t.equal('sampleRate 0', errors[1], 'sampleRate must be between 1 and 1,000,000 Hz, got 0');
      t.equal('units "volts"', errors[2], 'units must be "eu" or "counts", got "volts"');
      t.equal('dtype "int8"', errors[3], 'dtype must be one of float32, float64, int16, uint16, int32, uint32, got "int8"');
      t.equal('still showing after the refusals', hub.active!.meta.id, 'b');
    },
  ),
  test(
    'Pacing: a live stream delivers everything that has arrived; a recording plays at its sample rate; over the live limit the oldest samples are dropped and counted',
    'Live data should appear as soon as it arrives, but a 14 s file should take 14 s to play, not one frame. If the viewer falls far behind a live source, it must say how much it dropped.',
    async (t) => {
      const { hub } = rig();
      hub.handle({ hotfire: 1, type: 'stream', id: 'live', source: 'L', sampleRate: 1000 }, 'test');
      hub.handle({ hotfire: 1, type: 'samples', stream: 'live', columns: { PC: new Array(700).fill(1) } }, 'test');
      t.equal('live, 700 waiting, frame of 16 ms: samples to take', hub.budget(0.016, 10_000), 700);
      t.equal('live, 700 waiting, per-frame cap 500', hub.budget(0.016, 500), 500);
      hub.handle({ hotfire: 1, type: 'stream', id: 'rec', source: 'R', sampleRate: 1000, pacing: 'replay' }, 'test');
      hub.handle({ hotfire: 1, type: 'samples', stream: 'rec', columns: { PC: new Array(1000).fill(1) } }, 'test');
      const frames = [0.016, 0.016, 0.0165, 0.017].map((dt) => {
        const k = hub.budget(dt, 10_000);
        hub.queue.take(k, new Float32Array(NUM_RAW * k));
        return k;
      });
      t.equal('replay at 1 kHz, frames of 16, 16, 16.5 and 17 ms: samples per frame', show(frames), '[16, 16, 16, 17]');
      t.equal('replay: 65.5 ms of frames → samples taken (the 0.5 left over is carried to the next frame)', frames.reduce((a, b) => a + b, 0), 65);
      hub.handle({ hotfire: 1, type: 'stream', id: 'flood', source: 'F', sampleRate: 1000 }, 'test');
      hub.queue.limit = 1000;
      hub.handle({ hotfire: 1, type: 'samples', stream: 'flood', columns: { PC: Array.from({ length: 1500 }, (_, i) => i) } }, 'test');
      t.equal('live limit 1,000, 1,500 arrive: waiting', hub.queue.queued, 1000);
      t.equal('live limit 1,000, 1,500 arrive: dropped', hub.queue.dropped, 500);
      t.equal('the oldest were dropped: first value kept', drain(hub).ch(CH.PC)[0], 500);
    },
  ),
  test(
    'On the GPU: engineering units arrive unchanged, and ADC counts are calibrated with the stand’s own polynomials',
    'A third party usually sends engineering units, the Game Master sends counts. The GPU must apply the stand’s calibration to counts only, and derive O/F from either.',
    async (t) => {
      const n = 1000;
      const eu = rig().hub;
      eu.handle({ hotfire: 1, type: 'stream', id: 'eu', source: 'EU', sampleRate: 1000, units: 'eu' }, 'test');
      eu.handle({ hotfire: 1, type: 'samples', stream: 'eu', columns: { PC: new Array(n).fill(125), 'FM-OX': new Array(n).fill(94), 'FM-FU': new Array(n).fill(57) } }, 'test');
      const a = await gpuMeans(t, eu, 1000);
      t.near('EU: mean PC (psia)', a.window[CH.PC].mean, 125, 1e-4);
      t.near('EU: O/F = 94 / 57, derived on the GPU', a.window[CH.OF].mean, 94 / 57, 1e-6);
      const counts = rig().hub;
      counts.handle({ hotfire: 1, type: 'stream', id: 'c', source: 'C', sampleRate: 1000, units: 'counts' }, 'test');
      counts.handle({ hotfire: 1, type: 'samples', stream: 'c', columns: { PC: new Array(n).fill(32768), 'TC-WALL': new Array(n).fill(40000) } }, 'test');
      const b = await gpuMeans(t, counts, 1000);
      t.near('counts: PC at 32,768 counts = 300 · 32768 / 65535 psia', b.window[CH.PC].mean, evalCal(CHANNELS[CH.PC].cal, 32768), 1e-3);
      t.near('counts: TC-WALL at 40,000 counts (quadratic calibration), °C', b.window[CH.T_WALL].mean, evalCal(CHANNELS[CH.T_WALL].cal, 40000), 2e-3);
    },
  ),
  test(
    'The Game Master’s live format (float32 engineering units, planar, columns by sensor id) gives HotFire exactly the samples the simulation made',
    'This is the path the drill uses: the simulation in the Game Master’s worker → BroadcastChannel → HotFire’s hub → GPU. The values are float32 both ends, so nothing may change on the way.',
    async (t) => {
      const { hub, errors } = rig();
      const sim = await bipropSim(3);
      sim.generate(30_000); // into the burn
      const values = sim.generate(1000);
      sim.close();
      // the same stream message the Game Master's worker sends (src/gamemaster/worker.ts)
      hub.handle({ hotfire: 1, type: 'stream', id: 'gm', source: 'Game Master', sampleRate: BIPROP_RATE, units: 'eu', dtype: 'float32', layout: 'planar', channels: BIPROP.spec.sensors.map((c) => c.id) }, INGEST_CHANNEL);
      hub.handle({ hotfire: 1, type: 'samples', stream: 'gm', data: values }, INGEST_CHANNEL);
      const d = drain(hub);
      let diffs = 0;
      for (let ch = 0; ch < NUM_RAW; ch++) d.ch(ch).forEach((v, i) => (diffs += v === values[ch * 1000 + i] ? 0 : 1));
      t.equal('errors', errorsOf(errors), 'none');
      t.equal('units', d.units, 'eu');
      t.equal('samples per channel', d.count, 1000);
      t.equal('values that differ from the simulator’s (of 16,000)', diffs, 0);
    },
  ),
  test(
    'The same stream by two routes is taken once: it belongs to the transport that announced it, until that one goes quiet',
    'With a relay server, a HotFire tab can hear the Game Master twice: directly on the BroadcastChannel and through the relay. Taking both copies would double every sample. If the owning route goes quiet (the relay stops), the other must take over so the run goes on.',
    async (t) => {
      const { hub, clock, errors } = rig();
      const s: StreamMessage = { hotfire: 1, type: 'stream', id: 'gm-twice', source: 'Game Master', sampleRate: 1000, channels: ['PC'], dtype: 'float32', layout: 'planar' };
      const block = (v: number) => ({ hotfire: 1 as const, type: 'samples' as const, stream: 'gm-twice', data: new Float32Array([v, v]) });
      hub.handle(s, 'BroadcastChannel');
      hub.handle(s, 'WebSocket ws://relay/v1/live');
      for (let i = 1; i <= 3; i++) {
        clock.t += 20;
        hub.handle(block(i), 'BroadcastChannel');
        hub.handle(block(i), 'WebSocket ws://relay/v1/live');
      }
      hub.handle({ hotfire: 1, type: 'status', stream: 'gm-twice', text: 'from the relay' }, 'WebSocket ws://relay/v1/live');
      const st = hub.active!;
      t.equal('errors', errorsOf(errors), 'none');
      t.equal('owner', st.transport, 'BroadcastChannel');
      t.equal('samples taken (3 blocks of 2, not 6 blocks)', st.received, 6);
      t.equal('PC', show(drain(hub).ch(CH.PC)), '[1, 1, 2, 2, 3, 3]');
      t.equal('copies ignored (the re-announcement, 3 blocks, the status)', st.duplicates, 5);
      t.equal('status from the other route ignored', st.status?.text ?? 'none', 'none');
      // the owner goes quiet for longer than SOURCE_TIMEOUT_MS: the relay's copy takes over, in the same stream
      clock.t += 2500;
      hub.handle(block(4), 'WebSocket ws://relay/v1/live');
      hub.handle({ hotfire: 1, type: 'end', stream: 'gm-twice', reason: 'closed' }, 'BroadcastChannel');
      t.equal('owner after 2.5 s of quiet', st.transport, 'WebSocket ws://relay/v1/live');
      t.isTrue('same stream, not a new one', hub.active === st, st.meta.id);
      t.equal('samples after the takeover', show(drain(hub).ch(CH.PC)), '[4, 4]');
      t.equal('an end from the old route does not end it', st.ended, null);
    },
  ),
  test(
    'HotFire, the Game Master and the backend server never import each other: they meet only in src/shared/',
    'HotFire must work with any data source, the Game Master must be replaceable by a real DAQ, and the relay must pass on any source. This reads every import line of the three, so the separation cannot erode unnoticed.',
    async (t) => {
      const files = import.meta.glob(['../../hotfire/**/*.ts', '../../gamemaster/**/*.ts', '../../shared/**/*.ts', '../../../server/src/**/*.ts'], {
        query: '?raw',
        import: 'default',
        eager: true,
      }) as Record<string, string>;
      const importsOf = (src: string) => [...src.matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm), ...src.matchAll(/new URL\(['"]([^'"]+)['"]/g)].map((m) => m[1]);
      const resolve = (from: string, spec: string) => {
        const parts = from.split('/').slice(0, -1);
        for (const p of spec.split('/')) p === '..' ? parts.pop() : p !== '.' && parts.push(p);
        return parts.join('/');
      };
      const app = (path: string) =>
        path.includes('/server/')
          ? 'server'
          : path.includes('/hotfire/')
            ? 'hotfire'
            : path.includes('/gamemaster/')
              ? 'gamemaster'
              : path.includes('/shared/')
                ? 'shared'
                : 'other';
      const bad: string[] = [];
      let count = 0;
      for (const [path, src] of Object.entries(files)) {
        for (const spec of importsOf(src)) {
          if (!spec.startsWith('.')) continue;
          count++;
          const from = app(path);
          const to = app(resolve(path, spec));
          const ok = from === to || to === 'shared';
          if (!ok) bad.push(`${path.replace('../../', 'src/')} → ${spec}`);
        }
      }
      const n = (a: string) => Object.keys(files).filter((p) => app(p) === a).length;
      t.note(`Read ${Object.keys(files).length} files (${n('hotfire')} HotFire, ${n('gamemaster')} Game Master, ${n('server')} backend server, ${n('shared')} shared) and ${count} relative imports.`);
      t.isTrue('files found', n('hotfire') > 10 && n('gamemaster') > 3 && n('server') >= 2 && n('shared') >= 3, `${Object.keys(files).length}`);
      t.equal('imports that cross between HotFire, the Game Master and the relay (shared may import only shared)', bad.join('; ') || 'none', 'none');
    },
  ),
]);
