#!/usr/bin/env node

import { asrComponentManifest, doctorAsr, formatAsrDoctor } from '../src/storyboard/asr-doctor.js';

const args = new Set(process.argv.slice(2));
if (args.has('--manifest')) {
  console.log(JSON.stringify(asrComponentManifest(), null, 2));
  process.exit(0);
}

const report = await doctorAsr();
if (args.has('--json')) console.log(JSON.stringify(report, null, 2));
else console.log(formatAsrDoctor(report));
process.exitCode = report.ok ? 0 : 1;

