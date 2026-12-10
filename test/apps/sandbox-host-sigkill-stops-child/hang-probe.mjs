process.on('SIGTERM', () => {
  process.stdout.write('step 2: waiting on credentials\n');
  process.stderr.write('step 2 err: credential probe interrupted\n');
  process.exit(0);
});

setInterval(() => {}, 60_000);

process.stdout.write('step 1: probe ready\n');
