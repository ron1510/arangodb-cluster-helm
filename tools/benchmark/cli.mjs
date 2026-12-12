#!/usr/bin/env node
import { loadConfig, runBenchmark, writeResults } from './lib.mjs';

const usage = 'node tools/benchmark/cli.mjs --config CONFIG.json --scenario source|cluster2|cluster4 --output-dir RESULTS';
try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') { console.log(usage); }
  else {
    const flags = new Map();
    for (let index = 0; index < args.length; index += 2) {
      if (!['--config', '--scenario', '--output-dir'].includes(args[index]) || !args[index + 1] || flags.has(args[index])) throw new Error(usage);
      flags.set(args[index], args[index + 1]);
    }
    if (flags.size !== 3) throw new Error(usage);
    const config = await loadConfig(flags.get('--config'));
    const result = await runBenchmark(config, flags.get('--scenario'), { onProgress: (message) => console.error(message) });
    await writeResults(flags.get('--output-dir'), result);
    for (const sweep of result.sweeps) console.log(`concurrency=${sweep.concurrency} qps=${sweep.qps.toFixed(2)} p50Ms=${sweep.p50Ms} p95Ms=${sweep.p95Ms} failed=${sweep.failed}`);
    if (!result.completed || result.sweeps.some((sweep) => sweep.failed > 0 || sweep.warmup.failed > 0) || Object.values(result.metrics.before ?? {}).some((entry) => entry.error) || Object.values(result.metrics.after ?? {}).some((entry) => entry.error)) {
      console.error(result.error ?? 'Run completed with query or requested metric errors; inspect JSON output');
      process.exitCode = 1;
    }
  }
} catch (error) { console.error(String(error.message ?? error)); process.exitCode = 1; }
