import { calibrateSuite } from './specs/calibrate.spec';
import { derivedSuite } from './specs/derived.spec';
import { statsSuite } from './specs/stats.spec';
import { decimateSuite } from './specs/decimate.spec';
import { fftSuite } from './specs/fft.spec';
import { finalizeSuite } from './specs/finalize.spec';
import { pipelineSuite } from './specs/pipeline.spec';
import { faultsSuite } from './specs/faults.spec';
import { schematicSuite } from './specs/schematic.spec';
import { ingestSuite } from './specs/ingest.spec';
import { timelineSuite } from './specs/timeline.spec';
import { consoleSuite } from './specs/console.spec';
import { standSuite } from './specs/stand.spec';
import { detectSuite } from './specs/detect.spec';
import { engineSpecSuite } from './specs/engine-spec.spec';
import { schematicSpecSuite } from './specs/schematic-spec.spec';
import { failuresSpecSuite } from './specs/failures-spec.spec';

export const ALL_SUITES = [calibrateSuite, derivedSuite, statsSuite, decimateSuite, fftSuite, finalizeSuite, pipelineSuite, faultsSuite, schematicSuite, ingestSuite, timelineSuite, consoleSuite, standSuite, detectSuite, engineSpecSuite, schematicSpecSuite, failuresSpecSuite];
