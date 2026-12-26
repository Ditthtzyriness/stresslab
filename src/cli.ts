#!/usr/bin/env node
import { runCli } from './cli/program.js';

// Exit cleanly when stdout consumer closes early (e.g. `stresslab --help | head`).
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
});

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
