import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
// macOS Keychain wrapper. Secrets are written through `security -i` (commands on stdin)
// so they never appear in process argument lists. Env var FIH_SECRET_<NAME> overrides (tests/CI only).
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

const SERVICE_PREFIX = 'fih.';
// Outside macOS there is no Keychain: secrets live in an owner-only file in the state directory (or in FIH_SECRET_<NAME>).
const MAC = process.platform === 'darwin' && process.env.FIH_SECRET_STORE !== 'file';   // FIH_SECRET_STORE=file keeps a second install away from the Keychain
const FILE = () => join(process.env.FIH_STATE_DIR ?? join(homedir(), 'FedIntelState'), 'secrets.json');
function readStore(): Record<string, string> { try { return JSON.parse(readFileSync(FILE(), 'utf8')); } catch { return {}; } }
function writeStore(s: Record<string, string>) { mkdirSync(dirname(FILE()), { recursive: true, mode: 0o700 }); writeFileSync(FILE(), JSON.stringify(s), { mode: 0o600 }); chmodSync(FILE(), 0o600); }
export type SecretName = 'postgres' | 'sam_gov_api_key' | 'yahoo_app_password' | 'anthropic_api_key' | 'session_secret' | 'teams_webhook' | 'smtp_password' | 'govwin_client_id' | 'govwin_client_secret' | 'govwin_username' | 'govwin_password' | 'govwin_token';

function envName(name: string) { return 'FIH_SECRET_' + name.toUpperCase(); }

export async function getSecret(name: SecretName, account = 'fih'): Promise<string | null> {
  const fromEnv = process.env[envName(name)];
  if (fromEnv) return fromEnv;
  if (!MAC) return readStore()[`${name}:${account}`] ?? null;
  try {
    const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-s', SERVICE_PREFIX + name, '-a', account, '-w']);
    return stdout.replace(/\n$/, '');
  } catch {
    return null;
  }
}

export async function hasSecret(name: SecretName, account = 'fih'): Promise<boolean> {
  return (await getSecret(name, account)) !== null;
}

export async function setSecret(name: SecretName, value: string, account = 'fih'): Promise<void> {
  if (/[\n\r]/.test(value)) throw new Error('secret must not contain line breaks');
  if (!MAC) return writeStore({ ...readStore(), [`${name}:${account}`]: value });
  const special = /["\\]/.test(value);                       // quotes/backslashes are stored as hex (-X) so no shell/command quoting is involved
  await new Promise<void>((resolve, reject) => {
    const p = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => (code === 0 && !err.includes('error') ? resolve() : reject(new Error('keychain write failed'))));
    p.stdin.write(special ? `add-generic-password -U -s "${SERVICE_PREFIX + name}" -a "${account}" -X "${Buffer.from(value, 'utf8').toString('hex')}"\n` : `add-generic-password -U -s "${SERVICE_PREFIX + name}" -a "${account}" -w "${value}"\n`);
    p.stdin.end();
  });
}

export async function deleteSecret(name: SecretName, account = 'fih'): Promise<void> {
  if (!MAC) { const all = readStore(); delete all[`${name}:${account}`]; writeStore(all); return; }
  try { await exec('/usr/bin/security', ['delete-generic-password', '-s', SERVICE_PREFIX + name, '-a', account]); } catch { /* absent */ }
}
