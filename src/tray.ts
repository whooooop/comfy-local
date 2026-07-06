import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { repoRoot } from './paths.js';
import { logger } from './logger.js';

/** On Windows, bring up the system-tray icon (a hidden PowerShell WinForms app)
 *  so a windowless station still has a visible, clickable presence. Detached and
 *  best-effort — the station runs fine without it. Set STATION_NO_TRAY=1 to skip
 *  (headless servers, tests). The VBS launcher runs it with no window at all. */
export function launchTray(): void {
  if (process.platform !== 'win32') return;
  if (process.env.STATION_NO_TRAY === '1') return;

  const vbs = path.join(repoRoot, 'scripts', 'station-tray.vbs');
  if (!fs.existsSync(vbs)) {
    logger.warn({ vbs }, 'tray launcher not found — skipping tray icon');
    return;
  }
  try {
    const child = spawn('wscript.exe', [vbs], {
      cwd: repoRoot,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    logger.info('system-tray icon launched');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'failed to launch tray (non-fatal)');
  }
}
