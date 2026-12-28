import { describe, it, expect } from 'vitest';
import { oneDriveRunning, notifyMac } from '../../src/pipeline/onedrive.ts';

const fail = (code: unknown) => async () => { throw Object.assign(new Error('x'), { code }); };
describe('OneDrive check', () => {
  it('is running when pgrep succeeds', async () => { expect(await oneDriveRunning(async () => ({}))).toBe(true); });
  it('is not running when pgrep exits 1', async () => { expect(await oneDriveRunning(fail(1))).toBe(false); });
  it('raises no false alarm when the check itself fails', async () => { expect(await oneDriveRunning(fail('ENOENT'))).toBe(true); });
  it('a failed notification is ignored', async () => { await expect(notifyMac('m', fail(1))).resolves.toBeUndefined(); });
});
