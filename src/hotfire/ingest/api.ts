/**
 * window.HotFire: the in-page JavaScript API.
 *
 * For scripts running in the viewer's own page (a browser extension, a test
 * harness, the developer console, or a page that embeds HotFire same-origin).
 * Everything here goes through the same adapter and hub as the other transports.
 *
 *   const s = HotFire.openStream({ source: 'My rig', sampleRate: 1000 });
 *   s.push({ columns: { PC: [125.1, 125.3], 'PINJ-OX': [163.0, 163.2] } });
 *   s.status('BURN', 'T+1.2 s');
 *   s.state({ stand: 'armed', valves: { 'HV-101': true } });
 *   s.end();
 *
 * See docs/API.md for every format and transport.
 */
import { PROTOCOL_VERSION, type SamplesPayload, type SourceMessage, type StateMessage } from '../../shared/ingest-protocol';
import { Adapter, type StreamDefaults } from './adapter';
import type { SourceHub } from './hub';
import { loadRecording, WebSocketSource, type ViewerInfo } from './transports';

export interface StreamHandle {
  readonly id: string;
  /** A payload object ({ columns } / { rows } / { records } / { data }), a typed array or ArrayBuffer, or CSV / NDJSON text. */
  push(samples: SamplesPayload | ArrayBuffer | ArrayBufferView | string): void;
  status(text: string, detail?: string): void;
  /** The stand's discretes from the next sample pushed: firing-control state and/or valves (see docs/API.md). */
  state(state: Pick<StateMessage, 'stand' | 'valves'>): void;
  end(reason?: string): void;
}

export interface HotFireApi {
  readonly version: number;
  /** The measured channels the viewer accepts (the loaded engine spec's sensors), in standard order. */
  readonly channels: ReadonlyArray<{ index: number; id: string; tag: string; name: string; unit: string }>;
  /** Start a stream; it replaces whatever the viewer is showing. */
  openStream(opts: StreamDefaults & { sampleRate: number }): StreamHandle;
  /** Hand over one protocol message. */
  send(message: SourceMessage): void;
  /** Ingest text in any supported format (CSV, TSV, JSON, NDJSON) as a new live stream. */
  ingestText(text: string, defaults?: StreamDefaults): void;
  /** Replay a recording (File, Blob or URL) at its sample rate. */
  load(recording: Blob | string, defaults?: StreamDefaults): Promise<void>;
  /** Connect to a WebSocket source; returns a function that disconnects. */
  connect(url: string, defaults?: StreamDefaults): () => void;
  /** What the viewer is showing. */
  status(): { source: string | null; stream: string | null; sampleRate: number | null; health: string; received: number; dropped: number; missing: string[]; lastError: string | null };
}

let apiStreams = 0;

export function createApi(hub: SourceHub, hooks: { onConnect?: (ws: WebSocketSource) => void; viewer?: ViewerInfo } = {}): HotFireApi {
  return {
    version: PROTOCOL_VERSION,
    channels: hub.set.sensors.map((c) => ({ index: c.index, id: c.id, tag: c.tag, name: c.name, unit: c.unit })),
    openStream(opts) {
      const id = `api-${++apiStreams}-${Date.now().toString(36)}`;
      const adapter = new Adapter(hub, 'JavaScript API', opts, 'api');
      hub.handle({ hotfire: 1, type: 'stream', ...opts, id, source: opts.source ?? 'JavaScript API' }, 'JavaScript API');
      adapter.stream = id;
      return {
        id,
        push(samples) {
          if (typeof samples === 'string' || samples instanceof ArrayBuffer || ArrayBuffer.isView(samples)) adapter.receive(samples);
          else hub.handle({ hotfire: 1, type: 'samples', stream: id, ...samples } as SourceMessage, 'JavaScript API');
        },
        status(text, detail) {
          hub.handle({ hotfire: 1, type: 'status', stream: id, text, detail }, 'JavaScript API');
        },
        state(st) {
          hub.handle({ hotfire: 1, type: 'state', stream: id, ...st }, 'JavaScript API');
        },
        end(reason) {
          hub.handle({ hotfire: 1, type: 'end', stream: id, reason }, 'JavaScript API');
        },
      };
    },
    send(message) {
      hub.handle(message, 'JavaScript API');
    },
    ingestText(text, defaults = {}) {
      const a = new Adapter(hub, 'JavaScript API', defaults, 'api');
      a.receive(text);
      a.finish('end of text');
    },
    load(recording, defaults) {
      return loadRecording(hub, recording, defaults);
    },
    connect(url, defaults) {
      const ws = new WebSocketSource(hub, url, defaults, hooks.viewer);
      hooks.onConnect?.(ws);
      return () => ws.close();
    },
    status() {
      const s = hub.active;
      return {
        source: s?.meta.source ?? null,
        stream: s?.meta.id ?? null,
        sampleRate: s?.meta.sampleRate ?? null,
        health: hub.health(),
        received: s?.received ?? 0,
        dropped: hub.queue.dropped,
        missing: s?.plan.missing ?? [],
        lastError: hub.lastError?.message ?? null,
      };
    },
  };
}

declare global {
  interface Window {
    HotFire?: HotFireApi;
  }
}
