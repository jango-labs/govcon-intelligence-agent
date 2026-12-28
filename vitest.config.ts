import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], testTimeout: 30000, hookTimeout: 60000, fileParallelism: false, env: { FIH_PG_DATABASE: 'fih_test', FIH_STATE_DIR: join(tmpdir(), 'fih-test-state'), FIH_GOVCON_BIN: fileURLToPath(new URL('./tests/fixtures/fake-govcon.mjs', import.meta.url)), FAKE_G2X: 'unauth', FIH_LLM_PLANNER: 'off', FIH_APFS_URL: 'http://127.0.0.1:9', FIH_APFS_RETRY_MS: '1', FIH_GSA_URL: 'http://127.0.0.1:9', FIH_GSA_RETRY_MS: '1', FIH_GSA_PAUSE_MS: '0' } },
});
