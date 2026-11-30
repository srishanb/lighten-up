/**
 * Starts the relay: reads its limits from the environment, listens on `PORT` (Cloud Run sets it; 8080 otherwise),
 * and on SIGTERM (Cloud Run stopping the instance, with 10 seconds' notice) or Ctrl+C closes every room politely so
 * the games reconnect, then exits.
 */
import { readConfig } from './config.ts';
import { consoleLog, startRelay } from './relay.ts';

const port = Number(process.env.PORT) || 8080;
const relay = await startRelay(readConfig(process.env), port);

let stopping = false;
const stop = (): void => {
  if (stopping) return;
  stopping = true;
  void relay.close().then(() => { consoleLog('relay stopped'); process.exit(0); });
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
