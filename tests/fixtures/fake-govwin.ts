// In-process stand-in for the GovWin WSAPI V3 (synthetic data only) for connector and pipeline tests.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeGw { url: string; close: () => Promise<void>; stats: { tokens: number; passwordGrants: number; refreshGrants: number; calls: number; maxPageSize: number; paths: string[] }; mode: { value: 'ok' | 'ratelimit' | 'expire' | 'down'; badPassword: boolean }; data: { opps: any[] } }

const iso = (d: Date) => d.toISOString().slice(0, 19);
export function makeOpps(n: number, base = new Date()): any[] {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const grp = i % 4; const dod = grp === 0; const sol = new Date(base.getTime() + (30 + i * 9) * 864e5); const award = new Date(sol.getTime() + 120 * 864e5);
    out.push({ id: `OPP${100000 + i}`, iqOppId: 100000 + i, type: 'trackedopp', title: i === 7 ? 'Facilities support services 7' : i % 5 === 0 ? `Enterprise Cloud Migration and DevSecOps Support ${i}` : i % 3 === 0 ? `Agentic AI Mission Analytics Platform ${i}` : `Facilities landscaping services ${i}`,
      description: i === 7 ? 'General grounds and facilities support; includes some cloud migration planning in year three.' : i % 5 === 0 ? '<p>Cloud migration for legacy applications. This is a <b>recompete</b> of the incumbent contract.</p>' : i % 3 === 0 ? 'Data fusion and AI agents for mission analytics.' : 'Grounds maintenance.',
      status: 'Pre-RFP', solicitationNumber: `SOL-${['DOD', 'DHS', 'DOJ', 'HHS'][grp]}-${i}`, solicitationDate: { value: iso(sol), deltekEstimate: 'true', govtEstimate: 'false' }, awardDate: { value: iso(award), deltekEstimate: 'true', govtEstimate: 'false' },
      oppValue: i % 11 === 0 ? '0' : String(5000 + i * 100), primaryNAICS: { id: '541512', title: 'Computer Systems Design Services' }, typeOfAward: i % 4 === 0 ? 'Task / Delivery Order' : i % 9 === 0 ? 'Undetermined' : 'IDIQ - Agency Specific', competitionTypes: [{ id: '1', title: i % 7 === 0 ? 'Small Bus Set-Aside' : i % 13 === 0 ? 'Undetermined' : 'Full and Open / Unrestricted' }],
      govEntity: { id: [11, 21, 41, 51][grp], title: ['ARMY', 'CUSTOMS AND BORDER PROTECTION', 'FEDERAL BUREAU OF INVESTIGATION', 'NATIONAL INSTITUTES OF HEALTH'][grp] }, updateDate: iso(new Date(base.getTime() - 86400000)), links: { webHref: { href: `https://iq.govwin.com/neo/opportunity/view/${100000 + i}` } }, duration: i % 6 === 0 ? 'TBD' : '1 year(s) base plus 4 x 1 year(s) option(s) ', procurement: i % 5 === 0 ? 'Analyst: follow-on to current contract.' : '' });
  }
  return out;
}

export async function startFakeGovWin(nOpps = 130): Promise<FakeGw> {
  const stats = { tokens: 0, passwordGrants: 0, refreshGrants: 0, calls: 0, maxPageSize: 0, paths: [] as string[] };
  const mode: FakeGw['mode'] = { value: 'ok', badPassword: false };
  const data = { opps: makeOpps(nOpps) };
  let issued = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && u.pathname === '/oauth/token') {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        const f = new URLSearchParams(b); stats.tokens++;
        if (f.get('grant_type') === 'password') { stats.passwordGrants++; if (mode.badPassword || f.get('password') !== 'pw') return send(401, { error: 'invalid_grant', error_description: 'Bad credentials' }); }
        else if (f.get('grant_type') === 'refresh_token') { stats.refreshGrants++; if (f.get('refresh_token') !== 'refresh-1') return send(401, { error: 'invalid_grant' }); }
        issued++; return send(200, { access_token: `access-${issued}`, token_type: 'bearer', refresh_token: 'refresh-1', expires_in: mode.value === 'expire' ? 1 : 43200, scope: 'read' });
      }); return;
    }
    stats.calls++; stats.paths.push(u.pathname + u.search);
    if (mode.value === 'down') return send(503, { error: 'unavailable' });
    if (mode.value === 'ratelimit') return send(403, { errors: [{ logref: 'rateLimit', message: 'Too many requests' }] });
    const auth = req.headers.authorization ?? '';
    if (!/^Bearer access-\d+$/.test(auth) || (mode.value === 'expire' && auth !== `Bearer access-${issued}`)) return send(401, { error: 'invalid_token', error_description: 'Invalid access token' });
    const max = Number(u.searchParams.get('max') ?? 10); stats.maxPageSize = Math.max(stats.maxPageSize, max);
    if (max > 100) return send(422, { errors: [{ logref: 'max.invalid', message: 'max may not exceed 100' }] });
    const offset = Number(u.searchParams.get('offset') ?? 0);
    const page = (key: string, all: any[]) => send(200, { links: {}, meta: { paging: { max, offset, order: 'desc', sort: 'x', totalCount: all.length } }, [key]: all.slice(offset, offset + max) });
    if (u.pathname === '/govEntities') {
      const qs = (u.searchParams.get('q') ?? '').toLowerCase();
      const roots = [{ id: 1, title: 'DEFENSE', parentHierarchy: [] }, { id: 24988, title: 'DEFENSE NUCLEAR FACILITIES SAFETY BOARD', parentHierarchy: [] }, { id: 2, title: 'HOMELAND SECURITY', parentHierarchy: [] }, { id: 3, title: 'VETERANS AFFAIRS', parentHierarchy: [] }, { id: 4, title: 'JUSTICE', parentHierarchy: [] }, { id: 5, title: 'HEALTH AND HUMAN SERVICES', parentHierarchy: [] }, { id: 25157, title: 'FEDERAL MINE SAFETY AND HEALTH REVIEW COMMISSION', parentHierarchy: [] }, { id: 25775, title: 'STATE JUSTICE INSTITUTE', parentHierarchy: [] }];
      return page('govEntities', roots.filter((r) => r.title.toLowerCase().includes(qs)));
    }
    let m = /^\/govEntities\/(\d+)\/children$/.exec(u.pathname);
    if (m) return page('govEntities', m[1] === '1' ? [{ id: 11, title: 'ARMY' }] : m[1] === '2' ? [{ id: 21, title: 'CUSTOMS AND BORDER PROTECTION' }] : m[1] === '4' ? [{ id: 41, title: 'FEDERAL BUREAU OF INVESTIGATION' }] : m[1] === '5' ? [{ id: 51, title: 'NATIONAL INSTITUTES OF HEALTH' }] : []);
    if (u.pathname === '/opportunities') {
      const ent = Number(u.searchParams.get('govEntityId') ?? 0); const hasSol = u.searchParams.has('solDateFrom'); const hasAw = u.searchParams.has('pAwardDateFrom');
      let list = data.opps.filter((o) => !ent || o.govEntity.id === ent);
      if (hasAw && !hasSol) list = list.filter((o) => o.awardDate); if (u.searchParams.get('savedSearchId')) list = data.opps.slice(0, 5);
      return page('opportunities', list);
    }
    m = /^\/opportunities\/([A-Z0-9,]+)$/.exec(u.pathname);
    if (m) return send(200, { links: {}, opportunities: m[1].split(',').map((id) => data.opps.find((o) => o.id === id)).filter(Boolean) });
    m = /^\/opportunities\/([A-Z0-9]+)\/(contracts|milestones|contractVehicles)$/.exec(u.pathname);
    if (m) {
      const [, id, what] = m; const i = Number(id.slice(3)) - 100000;
      if (what === 'contracts') return page('contracts', i % 5 === 0 ? [{ id: '1', company: [{ id: 7, name: 'INCUMBENT SYSTEMS LLC' }], contractNumber: '47QTCA21D0001', taskOrderNumber: `TO${i}`, estimatedValue: '12000', awardDate: '2021-10-01T00:00:00.000', expirationDate: '2027-03-31T00:00:00.000', title: 'SYNTHETIC SUPPORT' }] : []);
      if (what === 'milestones') return page('milestones', [{ labelName: 'Solicitation Release', mileStoneDate: data.opps[i].solicitationDate.value, deltekEstimate: 'true', govtEstimate: 'false' }, ...(i === 3 ? [{ labelName: 'Deleted / Canceled', mileStoneDate: '2026-10-01T00:00:00.000', deltekEstimate: 'false', govtEstimate: 'false' }] : [])]);
      return page('contractVehicles', i % 4 === 0 ? [{ id: 1, title: 'OASIS PLUS MULTI AGENCY CONTRACT SMALL BUSINESS', type: 'IDIQ' }] : []);
    }
    return send(404, { errors: [{ logref: 'notFound', message: 'not found' }] });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, stats, mode, data, close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); }) };
}
