import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { repoRoot } from './paths.js';

const PrioritySchema = z.enum(['idle', 'belownormal', 'normal', 'abovenormal', 'high']);

const ManagedSchema = z.object({
  mode: z.literal('managed'),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1),
  port: z.number().int().positive().optional(),
  /** Launch the command detached via `cmd /c start` instead of as a tracked
   *  child. Required for the ComfyUI Electron build, whose launcher hands off
   *  to a background process and exits immediately when spawned directly (the
   *  single-instance bounce). With detached launch, health/kills are managed by
   *  port + taskkill rather than a child handle. Windows-only effect. */
  detached: z.boolean().default(false),
  startupTimeoutMs: z.number().int().positive().default(60_000),
  restartBackoffMs: z.number().int().nonnegative().default(5_000),
  /** CPU priority class for the ComfyUI process and ALL descendants
   *  (electron + python). 'belownormal' keeps the system responsive even
   *  when Comfy saturates CPU/GPU. Default — leave untouched. */
  priority: PrioritySchema.optional(),
  /** Extra env vars for the spawned process (PYTORCH_CUDA_ALLOC_CONF, HF_HOME…). */
  env: z.record(z.string(), z.string()).optional(),
  /** When the queue goes empty, after `idleTrimDelayMs` the keeper forces
   *  ComfyUI's working set into the pagefile (Win32 EmptyWorkingSet). */
  idleTrimMemory: z.boolean().default(true),
  idleTrimDelayMs: z.number().int().nonnegative().default(15_000),
  /** If the queue stays empty longer than `idleShutdownDelayMs`, the keeper
   *  fully shuts ComfyUI down; the next task respawns it. 0 = disabled. */
  idleShutdownDelayMs: z.number().int().nonnegative().default(60_000),
});

const ExternalSchema = z.object({
  mode: z.literal('external'),
  url: z.string().url(),
});

const ConfigSchema = z.object({
  port: z.number().int().positive().default(5180),
  host: z.string().default('127.0.0.1'),
  comfy: z.discriminatedUnion('mode', [ManagedSchema, ExternalSchema]),
  health: z
    .object({
      intervalMs: z.number().int().positive().default(5_000),
      failLimit: z.number().int().positive().default(3),
    })
    .default({ intervalMs: 5_000, failLimit: 3 }),
  limits: z
    .object({
      promptTimeoutMs: z.number().int().positive().default(20 * 60_000),
    })
    .default({ promptTimeoutMs: 20 * 60_000 }),
});

export type StationConfig = z.infer<typeof ConfigSchema>;

const DEFAULT_CONFIG_PATH = path.join(repoRoot, 'station.config.json');

export function loadConfig(): StationConfig {
  const cfgPath = process.env.STATION_CONFIG ?? DEFAULT_CONFIG_PATH;
  let raw: unknown = {};
  if (fs.existsSync(cfgPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (err) {
      throw new Error(`Failed to parse ${cfgPath}: ${(err as Error).message}`);
    }
  } else {
    raw = {
      comfy: { mode: 'external', url: process.env.COMFY_URL ?? 'http://127.0.0.1:8000' },
    };
  }

  const merged = withEnvOverrides(raw);
  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    throw new Error(`Invalid station config: ${parsed.error.message}`);
  }
  return parsed.data;
}

function withEnvOverrides(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const obj = raw as Record<string, unknown>;
  if (process.env.STATION_PORT) {
    const n = Number(process.env.STATION_PORT);
    if (Number.isFinite(n)) obj.port = n;
  }
  return obj;
}
