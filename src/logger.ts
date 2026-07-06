import fs from 'node:fs';
import pino, { destination, multistream, type Logger, type StreamEntry } from 'pino';
import pretty from 'pino-pretty';
import { serverLogFile, ensureRuntimeDirs } from './paths.js';

ensureRuntimeDirs();

const fileStream = destination({ dest: serverLogFile, append: true, sync: false });

// Always log to the file. Only add the pretty stdout stream when attached to a
// real terminal (dev / `npm start` in a console). The packaged exe runs as a
// windowless GUI-subsystem app with no console — writing to stdout there is
// pointless and can error, so file-only is the correct default.
const streams: StreamEntry[] = [{ stream: fileStream }];
if (process.stdout && process.stdout.isTTY) {
  streams.unshift({
    stream: pretty({ colorize: true, translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname' }),
  });
}

export const logger: Logger = pino(
  { level: process.env.LOG_LEVEL ?? 'info' },
  multistream(streams),
);

export type { Logger } from 'pino';

/** Append raw text to a log file (used by ComfyKeeper for stdout/stderr tail). */
export function appendRaw(file: string, chunk: string): void {
  fs.appendFile(file, chunk, () => {});
}
