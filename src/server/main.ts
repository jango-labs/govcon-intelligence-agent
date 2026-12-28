import { buildApp } from './app.ts';
import { migrate } from '../db/migrate.ts';
import { logger } from '../util/log.ts';
import { closePool } from '../db/pool.ts';

const port = Number(process.env.FIH_PORT ?? 8790);
await migrate(() => {});
const app = await buildApp({ secureCookies: process.env.FIH_SECURE_COOKIES === '1' });
// Loopback only: remote access goes through `tailscale serve` (tailnet-only HTTPS), never funnel/public.
await app.listen({ host: '127.0.0.1', port });
logger.info('server listening', { host: '127.0.0.1', port });
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, async () => { await app.close(); await closePool(); process.exit(0); });
