// A copy into the OneDrive folder only reaches the cloud while the OneDrive app is running. This checks for the process;
// it cannot tell whether OneDrive is signed in or has finished uploading.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

export const ONEDRIVE_WARNING = 'OneDrive is not running on this Mac, so the daily workbook is not uploading. Open the OneDrive app to resume syncing.';

type Run = (cmd: string, args: string[]) => Promise<unknown>;
/** false only when we are sure it is not running (pgrep exit 1); if the check itself fails, no false alarm. */
export async function oneDriveRunning(run: Run = exec): Promise<boolean> {
  try { await run('/usr/bin/pgrep', ['-x', 'OneDrive']); return true; } catch (e) { return (e as { code?: unknown }).code !== 1; }
}

/** Desktop notification on this Mac; best effort. */
export async function notifyMac(message: string, run: Run = exec): Promise<void> {
  try { await run('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(message)} with title "Federal Intelligence Hub"`]); } catch { /* no GUI session */ }
}
