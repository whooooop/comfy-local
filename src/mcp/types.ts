import type { ComfyKeeper } from '../comfy/keeper.js';
import type { ComfyClient } from '../comfy/client.js';
import type { Runner } from '../queue/runner.js';
import type { DownloadManager } from '../models/download.js';

/** Everything the MCP tools need to drive the station — the same singletons the
 *  HTTP routes use, so both facades share one queue / keeper / comfy. */
export interface StationMcpDeps {
  runner: Runner;
  keeper: ComfyKeeper;
  comfy: ComfyClient;
  downloads: DownloadManager;
}
