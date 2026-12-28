// Operator CLI: node scripts/hub.ts <command>
import { createInterface } from 'node:readline';
import { createUser } from '../src/server/auth.ts';
import { closePool, q } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { ingestPdf, ingestEml } from '../src/ingest/pipeline.ts';
import { readFile } from 'node:fs/promises';
import { runBackup, restoreDrill } from '../src/ops/backup.ts';
import { setSecret, type SecretName } from '../src/secrets/keychain.ts';

function prompt(label: string, hidden = false): Promise<string> {
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) { (rl as any)._writeToOutput = (s: string) => { if (s.includes(label)) process.stdout.write(s); }; }
    rl.question(label, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); res(a); });
  });
}
const [cmd, ...args] = process.argv.slice(2);
try {
  switch (cmd) {
    case 'migrate': await migrate(); break;
    case 'create-user': { const u = args[0] ?? (await prompt('username: ')); const p = await prompt('password (min 12 chars): ', true); await createUser(u, p); console.log('user saved'); break; }
    case 'set-secret': { const name = args[0] as SecretName; const v = await prompt(`${name}: `, true); await setSecret(name, v); console.log('stored in Keychain'); break; }
    case 'import': for (const f of args) { const r = f.endsWith('.pdf') ? await ingestPdf(f) : await ingestEml(await readFile(f)); console.log(f, JSON.stringify(r?.stats ?? r)); } break;
    case 'backup': console.log(await runBackup()); break;
    case 'restore-drill': { const f = args[0]; if (!f) throw new Error('usage: restore-drill <dump file>'); console.log(await restoreDrill(f)); break; }
    case 'status': console.log((await q(`select (select count(*) from development) devs, (select count(*) from source_document) docs, (select count(*) from briefing) briefings, (select count(*) from job where status='queued') queued`)).rows[0]); break;
    default: console.log('commands: migrate | create-user [name] | set-secret <name> | import <files…> | backup | restore-drill <dump> | status');
  }
} catch (e) { console.error((e as Error).message); process.exitCode = 1; } finally { await closePool(); }
