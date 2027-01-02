/**
 * The recorder's and the API's database: PostgreSQL, or PGlite (the same PostgreSQL, compiled to WebAssembly and
 * run in this process) when no database server is given. PGlite keeps its files in a folder, or in memory.
 * Both speak the same SQL, so the schema and every query below run unchanged on either.
 *
 * PGlite serves one process: the recorder and the API can share it only when they run in the same process
 * (HOTFIRE_ROLE=all). With separate processes, use PostgreSQL.
 */

export interface Db {
  readonly kind: 'postgres' | 'pglite';
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Several statements, no parameters. */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export interface DbOptions {
  /** postgres://… Given, PostgreSQL; otherwise PGlite. */
  url?: string | null;
  /** PGlite's folder. Neither url nor dir: PGlite in memory (tests). */
  dir?: string | null;
}

export async function openDb(opts: DbOptions = {}): Promise<Db> {
  if (!opts.url) {
    const db = await pglite(opts.dir ?? null);
    await db.exec(SCHEMA);
    return db;
  }
  // a database server may still be starting, and the recorder and API may create the schema at the same moment
  // (concurrent CREATE … IF NOT EXISTS can collide in PostgreSQL's catalog): try for half a minute
  for (let attempt = 1; ; attempt++) {
    let db: Db | null = null;
    try {
      db = await postgres(opts.url);
      await db.exec(SCHEMA);
      return db;
    } catch (e) {
      await db?.close().catch(() => {});
      if (attempt >= 30) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function postgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  // int8 (bigint) arrives as a string by default; sample counts fit a double exactly up to 2^53
  pg.types.setTypeParser(20, (v: string) => Number(v));
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  await pool.query('select 1');
  return {
    kind: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
}

async function pglite(dir: string | null): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = dir ? new PGlite(dir) : new PGlite();
  await db.waitReady;
  return {
    kind: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await db.query<T>(sql, params)).rows;
    },
    async exec(sql: string) {
      await db.exec(sql);
    },
    close: () => db.close(),
  };
}

/**
 * One run per stream. Samples live in the block store, one block per second (or less at a gap or the end),
 * indexed here with their checksums; everything else about the run is here.
 * Sample numbers count from the stream's first sample, whether or not the recorder saw it.
 */
export const SCHEMA = `
create table if not exists runs (
  id            uuid primary key,
  stream_id     text not null,
  source        text not null,
  sample_rate   double precision not null,
  channels      jsonb not null,
  dtype         text not null,
  units         text not null,
  spec_id       text,
  spec_name     text,
  spec_hash     text,
  firing_channel text,
  started_at    timestamptz not null,
  ended_at      timestamptz,
  end_reason    text,
  -- 'recording', 'interrupted' (the recorder lost the stream and may pick it up again) or 'ended'
  state         text not null,
  -- the first sample recorded, and one past the last
  first_sample  bigint not null,
  end_sample    bigint not null,
  -- samples per channel actually stored (end_sample - first_sample, less the gaps)
  recorded      bigint not null default 0
);
create index if not exists runs_started on runs (started_at desc, id);
create index if not exists runs_stream on runs (stream_id);

create table if not exists blocks (
  run_id        uuid not null references runs (id) on delete cascade,
  first_sample  bigint not null,
  count         integer not null,
  bytes         integer not null,
  sha256        text not null,
  key           text not null,
  primary key (run_id, first_sample)
);

create table if not exists events (
  run_id        uuid not null references runs (id) on delete cascade,
  seq           integer not null,
  sample        bigint not null,
  -- 'state': the stand's discretes from this sample, merged as HotFire merges them; 'status': a new status line
  kind          text not null,
  data          jsonb not null,
  primary key (run_id, seq)
);

create table if not exists gaps (
  run_id        uuid not null references runs (id) on delete cascade,
  from_sample   bigint not null,
  to_sample     bigint not null,
  reason        text not null,
  primary key (run_id, from_sample)
);

create table if not exists firings (
  run_id        uuid not null references runs (id) on delete cascade,
  from_sample   bigint not null,
  to_sample     bigint not null,
  -- 'command': the stream's firing channel was above 0.5; 'state': the stand reported FIRING
  how           text not null,
  primary key (run_id, how, from_sample)
);
`;
