/** The API's OpenAPI 3.1 description, served at /v1/openapi.json. A test checks it names every route the API serves. */

const runId = { name: 'id', in: 'path', required: true, description: 'The run (a UUID)', schema: { type: 'string', format: 'uuid' } };
const error = { description: 'A problem with the request, named', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const json = (ref: string, description: string) => ({ description, content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } } });

export const OPENAPI = {
  openapi: '3.1.0',
  info: {
    title: 'HotFire telemetry backend',
    version: '1.0.0',
    description:
      'Runs recorded from the HotFire relay: every stream a source published, with its samples, stand changes, status lines, firings and gaps. ' +
      'Times are seconds from the stream’s first sample. Every stored block is checked against its SHA-256 before it is served.',
  },
  paths: {
    '/v1/runs': {
      get: {
        summary: 'Recorded runs, newest first',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
          { name: 'before', in: 'query', description: 'The `next` cursor of the previous page', schema: { type: 'string' } },
          { name: 'source', in: 'query', description: 'Only runs whose source contains this (case ignored)', schema: { type: 'string' } },
          { name: 'spec', in: 'query', description: 'Only runs from this engine spec id', schema: { type: 'string' } },
        ],
        responses: { 200: json('RunPage', 'A page of runs'), 400: error },
      },
    },
    '/v1/runs/{id}': {
      get: { summary: 'One run, with its firings and gaps', parameters: [runId], responses: { 200: json('RunDetail', 'The run'), 400: error, 404: error } },
    },
    '/v1/runs/{id}/events': {
      get: {
        summary: 'The run’s stand changes and status lines, in order',
        parameters: [runId, { name: 'kind', in: 'query', schema: { type: 'string', enum: ['state', 'status'] } }],
        responses: { 200: json('Events', 'Events'), 400: error, 404: error },
      },
    },
    '/v1/runs/{id}/samples': {
      get: {
        summary: 'Samples of some channels over a time range',
        description:
          'Up to `points` samples come back as they are (`mode: raw`). A longer range is reduced to `points` min/max pairs (`mode: minmax`): every sample is in exactly one bucket, so a one-sample spike always shows. Samples the recorder missed are null.',
        parameters: [
          runId,
          { name: 'channels', in: 'query', required: true, description: 'Comma-separated channel ids', schema: { type: 'string' } },
          { name: 'from', in: 'query', description: 'Seconds (default: the first recorded sample)', schema: { type: 'number' } },
          { name: 'to', in: 'query', description: 'Seconds (default: the end)', schema: { type: 'number' } },
          { name: 'points', in: 'query', schema: { type: 'integer', minimum: 2, maximum: 10000, default: 1000 } },
        ],
        responses: { 200: json('Samples', 'The samples'), 400: error, 404: error, 500: error },
      },
    },
    '/v1/runs/{id}/replay': {
      get: {
        summary: 'WebSocket: the run again, as HotFire’s ingest protocol',
        description:
          'Upgrade to a WebSocket. It sends a `stream` message (pacing `replay`), the stand state and status at the start, then the samples as binary frames with every stand change on its sample, and `end`. It sends at most a few seconds ahead of real time. HotFire plays it with `?source=ws://…/v1/runs/{id}/replay`.',
        parameters: [runId, { name: 'from', in: 'query', description: 'Start here, in seconds', schema: { type: 'number' } }],
        responses: { 101: { description: 'Switching to the WebSocket' }, 404: error },
      },
    },
    '/v1/info': { get: { summary: 'Where the live feed is, and what the storage is', responses: { 200: { description: 'Info' } } } },
    '/v1/openapi.json': { get: { summary: 'This document', responses: { 200: { description: 'OpenAPI 3.1' } } } },
    '/healthz': { get: { summary: 'Health, and the database is reachable', responses: { 200: { description: 'OK' } } } },
    '/metrics': { get: { summary: 'Prometheus metrics', responses: { 200: { description: 'Text exposition format' } } } },
  },
  components: {
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] },
      Run: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          stream: { type: 'string', description: 'The stream id the source used' },
          source: { type: 'string' },
          spec: { type: ['object', 'null'], properties: { id: { type: 'string' }, name: { type: ['string', 'null'] }, hash: { type: ['string', 'null'] } } },
          sampleRate: { type: 'number' },
          channels: { type: 'array', items: { type: 'string' } },
          dtype: { type: 'string', enum: ['float32', 'float64', 'int16', 'uint16', 'int32', 'uint32'] },
          units: { type: 'string', enum: ['eu', 'counts'] },
          firingChannel: { type: ['string', 'null'] },
          startedAt: { type: 'string', format: 'date-time' },
          endedAt: { type: ['string', 'null'], format: 'date-time' },
          state: { type: 'string', enum: ['recording', 'interrupted', 'ended'] },
          endReason: { type: ['string', 'null'] },
          firstSample: { type: 'integer' },
          endSample: { type: 'integer' },
          durationS: { type: 'number' },
          recorded: { type: 'integer', description: 'Samples per channel stored' },
          gaps: { type: 'integer' },
          firings: { type: 'integer' },
          complete: { type: 'boolean', description: 'Ended, with no gaps' },
        },
      },
      RunPage: {
        type: 'object',
        properties: { runs: { type: 'array', items: { $ref: '#/components/schemas/Run' } }, next: { type: ['string', 'null'], description: 'Pass as `before` for the next page' } },
      },
      Span: { type: 'object', properties: { fromSample: { type: 'integer' }, toSample: { type: 'integer' }, fromS: { type: 'number' }, toS: { type: 'number' } } },
      RunDetail: {
        allOf: [
          { $ref: '#/components/schemas/Run' },
          {
            type: 'object',
            properties: {
              gaps: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/Span' }, { type: 'object', properties: { reason: { type: 'string' } } }] } },
              firings: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/Span' }, { type: 'object', properties: { how: { type: 'string', enum: ['command', 'state'] } } }] } },
              events: { type: 'integer' },
              blocks: { type: 'integer' },
              bytes: { type: 'number' },
            },
          },
        ],
      },
      Events: {
        type: 'object',
        properties: {
          events: {
            type: 'array',
            items: { type: 'object', properties: { sample: { type: 'integer' }, t: { type: 'number' }, kind: { type: 'string', enum: ['state', 'status'] } }, additionalProperties: true },
          },
        },
      },
      Samples: {
        type: 'object',
        properties: {
          run: { type: 'string' },
          mode: { type: 'string', enum: ['raw', 'minmax'] },
          from: { type: 'number' },
          to: { type: 'number' },
          fromSample: { type: 'integer' },
          toSample: { type: 'integer' },
          step: { type: 'number', description: 'Seconds per value (raw) or per bucket (minmax)' },
          buckets: { type: 'integer' },
          channels: { type: 'object', additionalProperties: { type: 'object', description: '{ values } (raw) or { min, max } (minmax); null where not recorded' } },
        },
      },
    },
  },
} as const;
