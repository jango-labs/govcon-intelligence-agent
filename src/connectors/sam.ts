// SAM.gov Get Opportunities Public API v2 (https://open.gsa.gov/api/get-opportunities-public-api/).
// The API key is read from macOS Keychain per call, never logged, never stored in the database or prompts.
import { getSecret } from '../secrets/keychain.ts';
import { fetchJson, HttpError } from '../util/http.ts';
import { q } from '../db/pool.ts';
import { findAgencies } from '../intel/agencies.ts';

const BASE = () => process.env.FIH_SAM_URL ?? 'https://api.sam.gov/opportunities/v2/search';
const mdY = (d: Date) => `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;

export interface SamQuery { keyword?: string; ncode?: string; deptname?: string; subtier?: string; solnum?: string; noticeid?: string; ptype?: string; postedFrom?: Date; postedTo?: Date; limit?: number; offset?: number; setAside?: string }
export interface SamNotice {
  noticeId: string; title: string; solicitationNumber: string | null; department: string | null; subTier: string | null; office: string | null; postedDate: string | null; type: string | null; baseType: string | null;
  archiveType: string | null; naics: string | null; psc: string | null; active: boolean; responseDeadline: string | null; setAside: string | null; uiLink: string | null; descriptionUrl: string | null; raw: unknown;
}
export class SamError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }

export async function samKeyPresent(): Promise<boolean> { return !!(await getSecret('sam_gov_api_key')); }

export function samUrl(p: SamQuery, key: string): string {
  const u = new URL(BASE());
  const to = p.postedTo ?? new Date(); const from = p.postedFrom ?? new Date(to.getTime() - 30 * 864e5);
  const set = (k: string, v: string | number | undefined) => { if (v !== undefined && v !== '') u.searchParams.set(k, String(v)); };
  set('api_key', key); set('postedFrom', mdY(from)); set('postedTo', mdY(to)); set('limit', p.limit ?? 25); set('offset', p.offset ?? 0);
  set('title', p.keyword); set('ncode', p.ncode); set('deptname', p.deptname); set('organizationName', p.subtier); set('solnum', p.solnum); set('noticeid', p.noticeid); set('ptype', p.ptype); set('typeOfSetAside', p.setAside);
  return u.toString();
}

export async function searchSam(p: SamQuery, o: { noCache?: boolean } = {}): Promise<{ notices: SamNotice[]; total: number; fetchedAt: Date }> {
  const key = await getSecret('sam_gov_api_key');
  if (!key) throw new SamError(0, 'SAM.gov API key is not configured (Settings → Data Sources → SAM.gov)');
  try {
    const r = await fetchJson<any>(samUrl(p, key), { cacheTtlSec: 900, minIntervalMs: 1000, noCache: o.noCache });
    const list: any[] = r.data.opportunitiesData ?? [];
    return { total: Number(r.data.totalRecords ?? list.length), fetchedAt: r.fetchedAt, notices: list.map((n) => ({
      noticeId: n.noticeId, title: n.title, solicitationNumber: n.solicitationNumber ?? null, department: n.fullParentPathName?.split('.')[0] ?? n.department ?? null, subTier: n.subTier ?? null, office: n.office ?? null,
      postedDate: n.postedDate ?? null, type: n.type ?? null, baseType: n.baseType ?? null, archiveType: n.archiveType ?? null, naics: n.naicsCode ?? null, psc: n.classificationCode ?? null,
      active: String(n.active).toLowerCase() === 'yes', responseDeadline: n.responseDeadLine ?? null, setAside: n.typeOfSetAsideDescription ?? null, uiLink: n.uiLink ?? null, descriptionUrl: typeof n.description === 'string' && n.description.startsWith('http') ? n.description : null, raw: n,
    })) };
  } catch (e) {
    const msg = (e as Error).message.split(key).join('[redacted]');
    throw new SamError(e instanceof HttpError ? e.status : -1, msg);
  }
}

/** Connection test used by Settings: performs a real one-record query and reports the outcome. */
export async function testSam(): Promise<{ ok: boolean; detail: string; total?: number; sample?: string }> {
  try {
    const r = await searchSam({ limit: 1, postedFrom: new Date(Date.now() - 7 * 864e5) }, { noCache: true });
    return { ok: true, detail: `SAM.gov responded: ${r.total} notices posted in the last 7 days`, total: r.total, sample: r.notices[0]?.title };
  } catch (e) {
    const se = e as SamError;
    return { ok: false, detail: se.status === 401 || se.status === 403 ? 'SAM.gov rejected the key (HTTP ' + se.status + ')' : se.status === 429 ? 'SAM.gov rate limit reached; the public key quota resets daily' : se.message };
  }
}

export async function persistNotices(ns: SamNotice[]): Promise<number> {
  let n = 0;
  for (const x of ns) {
    const a = findAgencies(`${x.department ?? ''} ${x.subTier ?? ''}`);
    await q(`insert into opportunity(source_id, notice_id, solicitation_number, title, notice_type, agency, office, naics, psc, set_aside, posted_date, response_deadline, stage, url, raw)
             values ('sam_gov',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             on conflict (source_id, notice_id) do update set title=excluded.title, response_deadline=excluded.response_deadline, stage=excluded.stage, raw=excluded.raw, retrieved_at=now()`,
      [x.noticeId, x.solicitationNumber, x.title, x.type, a[0]?.key ?? x.department, x.office, x.naics, x.psc, x.setAside, x.postedDate, x.responseDeadline ? new Date(x.responseDeadline) : null, x.active ? 'active' : 'archived', x.uiLink, JSON.stringify(x.raw)]);
    n++;
  }
  return n;
}
