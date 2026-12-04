import { run } from './cli.ts';

// Set the exit code and let the process end by itself. Calling process.exit() while
// a WebSocket is still closing makes Node on Windows abort with a libuv assertion,
// which would report a successful command as a failure.
process.exitCode = await run(process.argv.slice(2), process.env, {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
});
