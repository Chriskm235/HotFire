/**
 * Rewrites the example spec projects (src/shared/spec/examples/<name>/) as the project writer gives them,
 * after a change to the writer or the README it writes: HOTFIRE_WRITE_EXAMPLES=1 npx vitest run test/write-examples.test.ts
 * The folders are the HotFire-Examples repository, a git submodule: commit the change there, then
 * commit the submodule's new commit here. Suite 22 checks that the folders are exactly what the writer gives.
 */
import { test } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BIPROP_JSON, CRYO_JSON, SOLID_JSON } from '../src/shared/spec/examples';
import { specToFiles } from '../src/shared/spec/project';

test.skipIf(!process.env.HOTFIRE_WRITE_EXAMPLES)('write the example projects', () => {
  for (const [name, spec] of [['biprop-100lbf', BIPROP_JSON], ['solid-motor', SOLID_JSON], ['expander-25kn', CRYO_JSON]] as const) {
    const dir = join('src/shared/spec/examples', name);
    const files = specToFiles(spec);
    rmSync(dir, { recursive: true, force: true });
    for (const f of files) {
      const p = join(dir, f.path);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, f.text);
    }
  }
});
