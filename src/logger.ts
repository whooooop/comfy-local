import fs from 'node:fs';
import pino, { destination, multistream, type Logger, type StreamEntry } from 'pino';
import pretty from 'pino-pretty';
import { serverLogFile, ensureRuntimeDirs } from './paths.js';

ensureRuntimeDirs();

const fileStream = destination({ dest: serverLogFile, append: true, sync: false });
const prettyStream = pretty({
  colorize: true,
  translateTime: 'HH:MM:ss.l',
  ignore: 'pid,hostname',
});

const streams: StreamEntry[] = [
  { stream: prettyStream },
  { stream: fileStream },
];

export const logger: Logger = pino(
  { level: process.env.LOG_LEVEL ?? 'info' },
  multistream(streams),
);

export type { Logger } from 'pino';

/** Append raw text to a log file (used by ComfyKeeper for stdout/stderr tail). */
export function appendRaw(file: string, chunk: string): void {
  fs.appendFile(file, chunk, () => {});
}
