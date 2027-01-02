import { suite, test } from '../harness';
import { BIPROP, CH, NUM_RAW } from '../../shared/channels';
import { standValves, type StandSnapshot } from '../../shared/stand';
import { SampleQueue } from '../../hotfire/ingest/sample-queue';
import { SourceHub } from '../../hotfire/ingest/hub';
import { StandLog } from '../../hotfire/stand-log';
import { schematicSvg } from '../../hotfire/schematic/draw';
import { DEFAULT_SEQUENCE, consoleFor } from '../../gamemaster/sim/console';
import { blockMessages } from '../../gamemaster/stream-chunks';
import { bipropSim } from '../biprop-sim';

/**
 * A source may report the stand's discretes: its firing-control state (SAFE, ARMED,
 * FIRING, ABORT…) and which valves are open. HotFire keeps them for the whole run,
 * indexed by sample, so the schematic can show them at the timeline playhead. These
 * tests check that a change lands on the exact sample it applies from, however the
 * samples are batched, and that the drawing and the Game Master agree on the valves.
 */
const FS = 20_000;
const snap = (stand: StandSnapshot['stand'], valves: Record<string, boolean> = {}): StandSnapshot => ({ stand, valves });

/** Drain a queue in chunks of `chunk`, recording marks into a log at their absolute sample. Returns the FV-CMD channel. */
function drain(q: SampleQueue, log: StandLog, chunk: number, startAt = 0): { valve: number[]; taken: number } {
  const out = new Float32Array(NUM_RAW * chunk);
  const valve: number[] = [];
  let taken = startAt;
  for (;;) {
    const got = q.take(chunk, out);
    if (got.count === 0) break;
    for (const m of got.marks) log.record(taken + m.offset, m.state);
    for (let i = 0; i < got.count; i++) valve.push(out[CH.VALVE * got.count + i]);
    taken += got.count;
  }
  return { valve, taken };
}

const block = (n: number) => ({ data: new Float32Array(NUM_RAW * n), count: n, units: 'eu' as const });

export const standSuite = suite('13 · Stand discretes: arm state and valves, sample by sample', 'src/hotfire/ingest/sample-queue.ts · hub.ts · stand-log.ts · src/gamemaster/stream-chunks.ts', [
  test(
    'A state change leaves the queue with the sample it applies from, whatever the batch sizes',
    'Sources batch samples however they like and the frame loop takes them in other sizes. Pushing 1,000 samples, ARMED, 500 samples, FIRING, 2,000 samples, then draining in chunks of 300 must put ARMED on sample 1,000 and FIRING on sample 1,500.',
    async (t) => {
      for (const chunk of [300, 1, 7, 4096]) {
        const q = new SampleQueue();
        const log = new StandLog();
        q.mark(snap('safe'));
        q.push(block(1000));
        q.mark(snap('armed'));
        q.push(block(500));
        q.mark(snap('firing'));
        q.push(block(2000));
        drain(q, log, chunk);
        t.equal(`chunks of ${chunk}: state at sample 999`, log.stateAt(999)?.stand ?? null, 'safe');
        t.equal(`chunks of ${chunk}: state at sample 1,000`, log.stateAt(1000)?.stand ?? null, 'armed');
        t.equal(`chunks of ${chunk}: state at sample 1,499`, log.stateAt(1499)?.stand ?? null, 'armed');
        t.equal(`chunks of ${chunk}: state at sample 1,500`, log.stateAt(1500)?.stand ?? null, 'firing');
        t.equal(`chunks of ${chunk}: FIRING began at`, log.standSince(3499), 1500);
      }
      const q = new SampleQueue(1000); // live limit: the oldest samples are dropped
      const log = new StandLog();
      q.push(block(800));
      q.mark(snap('armed'));
      q.push(block(800)); // drops 600 of the first 800, keeping 200 of them and the 800 after the mark
      drain(q, log, 300);
      t.equal('samples dropped by the full queue', q.dropped, 600);
      t.equal('after the drop, ARMED lands on the 200th sample taken (after the 200 kept from before it)', log.standSince(999), 200);
    },
  ),

  test(
    'The hub checks state messages, merges partial valve updates, and applies a stream’s state from its first sample shown',
    'A bad state field is refused with a message naming it. A message naming one valve keeps the others. A stream that reported its state before it was shown starts with that state on sample 0.',
    async (t) => {
      const hub = new SourceHub(() => 0);
      hub.handle({ hotfire: 1, type: 'stream', id: 'a', source: 'test', sampleRate: FS }, 'test');
      hub.handle({ hotfire: 1, type: 'state', stream: 'a', stand: 'launch' as never }, 'test');
      t.isTrue('unknown stand state is refused, naming the field', /state\.stand must be one of/.test(hub.lastError?.message ?? ''), hub.lastError?.message ?? 'no error');
      hub.handle({ hotfire: 1, type: 'state', stream: 'a', valves: { 'HV-101': 'open' as never } }, 'test');
      t.isTrue('non-boolean valve is refused, naming the valve', /state\.valves\["HV-101"\] must be true or false/.test(hub.lastError?.message ?? ''), hub.lastError?.message ?? 'no error');
      hub.handle({ hotfire: 1, type: 'state', stream: 'a', stand: 'safe', valves: { 'HV-101': true, 'VV-202': false, 'XV-999': true } }, 'test');
      hub.handle({ hotfire: 1, type: 'state', stream: 'a', valves: { 'VV-202': true } }, 'test');
      const s = hub.active!.stand!;
      t.equal('stand kept from the first message', s.stand, 'safe');
      t.equal('HV-101 kept from the first message', String(s.valves['HV-101']), 'true');
      t.equal('VV-202 updated by the second', String(s.valves['VV-202']), 'true');
      t.equal('unknown tag XV-999 ignored', String('XV-999' in s.valves), 'false');

      // a second stream reports its state, then the first stream comes back into view
      hub.handle({ hotfire: 1, type: 'stream', id: 'b', source: 'test', sampleRate: FS }, 'test');
      hub.activate(hub.streams.get('a')!);
      hub.handle({ hotfire: 1, type: 'samples', stream: 'a', columns: { PC: [1, 2, 3] } }, 'test');
      const log = new StandLog();
      drain(hub.queue, log, 2);
      t.equal('re-shown stream: state on sample 0', log.stateAt(0)?.stand ?? null, 'safe');
      t.equal('re-shown stream: VV-202 on sample 0', String(log.stateAt(0)?.valves['VV-202']), 'true');
      const none = new SourceHub(() => 0);
      none.handle({ hotfire: 1, type: 'stream', id: 'c', source: 'test', sampleRate: FS }, 'test');
      t.equal('a source that never sends state: nothing reported', String(none.active!.stand), 'null');
    },
  ),

  test(
    'The state log answers "what was the state at this sample" for the timeline',
    'Changes are kept in sample order; a query before the first one is unknown; several changes before the same sample keep the last; a full log forgets its oldest changes and says so.',
    async (t) => {
      const log = new StandLog(3);
      t.equal('nothing reported yet', String(log.reported), 'false');
      log.record(0, snap('safe'));
      log.record(100, snap('armed'));
      log.record(100, snap('countdown')); // two changes before the same sample
      log.record(200, snap('countdown', { 'PG-401': true })); // a valve change, same stand state
      t.equal('state at sample 100 (the later of two changes there)', log.stateAt(100)?.stand ?? null, 'countdown');
      t.equal('COUNTDOWN began at (valve changes do not restart it)', log.standSince(250), 100);
      t.equal('PG-401 at sample 199', String(log.stateAt(199)?.valves['PG-401']), 'undefined');
      t.equal('PG-401 at sample 200', String(log.stateAt(200)?.valves['PG-401']), 'true');
      log.record(300, snap('firing'));
      t.equal('a full log (3 changes) forgets the oldest', log.forgotten, 1);
      t.equal('state before the first kept change is unknown', String(log.stateAt(50)), 'null');
      t.equal('still marked as reported', String(log.reported), 'true');
    },
  ),

  test(
    'Game Master → hub: ARMED lands on the command’s sample, FIRING on the first open sample, ABORT on the first shut one',
    'The biprop’s simulation runs a console firing with a hard start, its worker’s splitting turns every 20 ms block into messages, and they go through HotFire’s hub and queue into the state log. The state must change on exactly the samples where FV-CMD changes.',
    async (t) => {
      const sim = await bipropSim(51);
      const stand = consoleFor(BIPROP.spec)!;
      sim.setDriver(stand);
      const hub = new SourceHub(() => 0);
      const log = new StandLog();
      hub.handle({ hotfire: 1, type: 'stream', id: 'gm', source: 'Game Master', sampleRate: FS, units: 'eu', dtype: 'float32', layout: 'planar' }, 'test');
      const st = stand.discretes();
      hub.handle({ hotfire: 1, type: 'state', stream: 'gm', stand: st.stand, valves: st.valves }, 'test');
      const valve: number[] = [];
      let taken = 0;
      const run = (seconds: number) => {
        for (let k = 0; k < seconds * 50; k++) {
          const t0 = sim.t;
          const values = sim.generate(FS / 50);
          for (const m of blockMessages('gm', values, NUM_RAW, FS / 50, t0, FS, stand.takeChanges())) hub.handle(m, 'test');
          const d = drain(hub.queue, log, 777, taken);
          valve.push(...d.valve);
          taken = d.taken;
        }
      };
      run(1);
      t.equal('automatic sequence before the console takes control', log.stateAt(taken - 1)?.stand ?? null, 'auto');
      stand.takeControl(sim.t);
      sim.setMode('console');
      stand.command({ cmd: 'key', on: true }, sim.t);
      stand.command({ cmd: 'area-clear', on: true }, sim.t);
      stand.command({ cmd: 'sequence', seq: { ...DEFAULT_SEQUENCE, burnS: 2, countdownS: 3 } }, sim.t);
      run(0.5); // a 1 s auto run fires; let the cell pump down
      run(8);
      const armAt = taken;
      stand.command({ cmd: 'arm' }, sim.t);
      sim.addFault('hard-start', {}, { start: 'next-ignition', delayS: 0, rampS: 0, durationS: 0, endAtShutdown: true });
      stand.command({ cmd: 'fire' }, sim.t);
      run(4);
      t.equal('state is ABORT after the hard start', stand.state, 'abort');
      t.equal('ARMED applies from the first sample after the command', log.standSince(armAt), armAt);
      t.equal('… and sample armAt−1 is still SAFE', log.stateAt(armAt - 1)?.stand ?? null, 'safe');
      const open = valve.indexOf(1, armAt);
      const shut = valve.indexOf(0, open);
      t.equal('FIRING begins on the first open FV-CMD sample', log.standSince(open), open);
      t.equal('state on that sample', log.stateAt(open)?.stand ?? null, 'firing');
      t.equal('state on the last open sample', log.stateAt(shut - 1)?.stand ?? null, 'firing');
      t.equal('ABORT begins on the first shut FV-CMD sample', log.standSince(shut), shut);
      t.equal('PG-401 (purge) open from the abort', String(log.stateAt(shut)?.valves['PG-401']), 'true');
      t.equal('PG-401 closed on the sample before', String(log.stateAt(shut - 1)?.valves['PG-401']), 'false');
      t.equal('countdown length, FIRE to the first open sample (3 s)', open - log.standSince(open - 1)!, 3 * FS);
    },
  ),

  test(
    'The drawing, the Game Master and the protocol use the same valve tags',
    'The Game Master’s console, HotFire’s schematic and the spec’s stand valves must agree, or a reported valve would never be drawn. Every stand valve is drawn exactly once and listed by a part’s inspector.',
    async (t) => {
      const shared = Object.keys(standValves(BIPROP.spec)).sort();
      t.equal('Game Master console valves = the spec’s stand valves', consoleFor(BIPROP.spec)!.valveList.map((v) => v.tag).sort().join(', '), shared.join(', '));
      const def = BIPROP.spec.schematic!;
      const svg = schematicSvg(def, (id) => id);
      for (const tag of shared) {
        const n = svg.split(`data-valve="${tag}"`).length - 1;
        t.equal(`${tag} drawn once`, n, 1);
      }
      t.equal('parts drawn as an unknown stand valve', def.parts.filter((p) => p.standValve && !shared.includes(p.standValve)).map((p) => p.standValve).join(', ') || 'none', 'none');
      const listed = new Set(def.parts.flatMap((p) => p.standValves ?? []));
      t.equal('shared valves no part lists', shared.filter((tag) => !listed.has(tag)).join(', ') || 'none', 'none');
      t.equal('parts listing a valve that does not exist', [...listed].filter((tag) => !shared.includes(tag)).join(', ') || 'none', 'none');
      t.isTrue('the DAQ and sequencer part shows the firing-control state', def.parts.find((p) => p.id === 'daq')!.standState === true, 'daq');
      t.isTrue('new stand drawing is hidden for sources without discretes (class stand-only)', /<g class="comp stand-only svalve" data-comp="[^"]+" data-part="pg-401" data-valve="PG-401"/.test(svg), 'PG-401 markup');
    },
  ),
]);
