#!/usr/bin/env node
// Stand-in for the official `govcon` CLI used by connector tests (synthetic data only).
const args = process.argv.slice(2); const mode = process.env.FAKE_G2X ?? 'ok';
const out = (o, code = 0) => { process.stdout.write(JSON.stringify(o)); process.exit(code); };
if (mode === 'unauth') out({ ok: false, error: { code: 'unauthenticated', message: "You're not signed in to G2X. Run `govcon login`.", retryable: false } }, 3);
if (mode === 'rate') out({ ok: false, error: { code: 'rate_limited', message: 'slow down', retryable: true } }, 6);
if (mode === 'garbage') { process.stdout.write('not json'); process.exit(0); }
const cmd = args[0];
if (cmd === 'call') {
  const tool = args[1]; const input = JSON.parse(args[args.indexOf('--input') + 1] ?? '{}');
  const rows = (r, extra = {}) => out({ ok: true, data: { kind: 'dataset_rows', rows: r, ...extra } });
  const award = (id, piid, who, desc, end, start, obl) => ({ id, title: piid, summary: desc, record_url: 'https://g2x.com/app/awards/contracts/' + id, facts: { piid, recipient_name: who, agency_name: 'Centers for Disease Control and Prevention', obligated: obl, total_value: 12000000, pop_start_date: start, pop_end_date: end, award_date: start } });
  if (tool === 'g2x_search_records' && input.dataset === 'forecasts') {                       // exact fiscal-year totals, 25 rows per page
    const ag = input.filters?.agency, y = input.filters?.fiscal_year; const mk = (n, start) => Array.from({ length: n }, (_, i) => ({ id: `${ag}${y}-${start + i}`, title: `Cloud migration forecast ${ag} ${start + i}`, summary: 'cloud migration and data analytics support', record_url: 'https://g2x.com/f/' + (start + i), facts: { agency: ag, office: ag === 'HHS' ? 'NIH' : 'Office', naics_code: '541512', fiscal_year: y, status: 'Acquisition Planning' } }));
    if (ag === 'VA') out({ ok: false, error: { code: 'unavailable', message: 'temporarily unavailable', retryable: true } }, 7);
    if (ag === 'HHS' && y === 2027) { const page = input.cursor === 'f1' ? 1 : input.cursor === 'f2' ? 2 : 0; rows(mk(page === 2 ? 10 : 25, page * 25), { total: 60, ...(page < 2 ? { next_cursor: 'f' + (page + 1) } : {}) }); }
    rows([], { total: 0 });
  }
  if (tool === 'g2x_search_records' && input.dataset === 'agencies') rows([{ id: '7523', title: 'Centers for Disease Control and Prevention' }]);
  if (tool === 'g2x_search_records' && input.dataset === 'contracts' && /alert platform/i.test(input.query ?? '')) rows([
    award('CONT_AWD_75X00026C0001_7523_-NONE-_-NONE-', '75X00026C0001', 'NORTHWIND ALERTS LLC', 'SYNTHETIC EMERGENCY ALERT PLATFORM', '2027-03-01', '2026-03-02', process.env.FAKE_OBLIGATED ? Number(process.env.FAKE_OBLIGATED) : 4200000.5),
    ...(process.env.FAKE_NO_PRIOR ? [] : [award('CONT_AWD_75X00022C0007_7523_-NONE-_-NONE-', '75X00022C0007', 'CONTOSO ALERTS INC', 'SYNTHETIC EMERGENCY ALERT PLATFORM LEGACY', '2026-03-01', '2022-03-01', 3100000)])]);
  if (tool === 'g2x_search_records') rows([]);
  if (tool === 'g2x_search_companies') rows([{ id: 'SYNTH1234567', uei: 'SYNTH1234567', legal_business_name: 'Synth Corp, Inc.' }]);
  if (tool === 'g2x_expiring_awards' && input.pop_end_date_range?.start?.startsWith('2030-01-0')) {      // slice-completeness scenarios
    const day = input.pop_end_date_range.start; const row = (n) => ({ id: 'z' + day + n, title: 't', summary: 'SYNTH ' + n, facts: { piid: 'PZ' + day.slice(-2) + n, recipient_name: 'Z CO', agency_name: 'Synthetic Agency', obligated: 90000, total_value: 90000, pop_end_date: day } });
    if (day === '2030-01-01') input.obligated_min ? rows([row(1), row(2)]) : rows(Array.from({ length: 25 }, (_, i) => row(i + 10)), { next_cursor: 'more' });   // endless unless value-floored
    if (day === '2030-01-03') out({ ok: false, error: { code: 'unavailable', message: 'G2X is temporarily unavailable. Try again in a moment.', retryable: true } }, 7);   // never recovers
    rows([row(1)]);
  }
  if (tool === 'g2x_expiring_awards') {
    const page2 = input.cursor === 'c2';
    rows(page2 ? [{ id: 'e3', title: 't', summary: 'THIRD', facts: { piid: 'PIID-3', recipient_name: 'THIRD INC', agency_name: 'Synthetic Agency', obligated: 28000000, pop_end_date: '2027-02-01' } }]
      : [{ id: 'e1', title: 't', summary: 'ONE', facts: { piid: 'PIID-1', recipient_name: 'SYNTH CORP', agency_name: 'Synthetic Agency', obligated: 30000000, total_value: 40000000, pop_end_date: '2026-11-01' } }, { id: 'e2', title: 't', summary: 'TWO', facts: { piid: 'PIID-2', recipient_name: 'DUP LLC', agency_name: 'Synthetic Agency', obligated: 26000000, pop_end_date: '2026-12-01' } }], page2 ? {} : { next_cursor: 'c2' });
  }
  out({ ok: false, error: { code: 'invalid_input', message: 'unknown tool ' + tool } }, 2);
}
if (cmd === 'whoami') out({ ok: true, data: { kind: 'detail', plan: 'test' } });
if (cmd === 'tools') out({ ok: true, data: { tools: ['g2x_search_opportunities'] } });
if (cmd === 'expiring') { const a = args[args.indexOf('--ends-after') + 1]; out({ ok: true, data: { kind: 'dataset_rows', rows: [{ id: 'e' + a, title: 't', summary: 'SYNTH', record_url: 'https://g2x.com/app/awards/' + a, facts: { piid: 'PIID-' + a, recipient_name: 'SYNTH CORP', agency_name: 'Synthetic Agency', obligated: 30000000, total_value: 40000000, pop_end_date: a } }, { id: 'dup', title: 't', summary: 'DUP', facts: { piid: 'PIID-SAME', recipient_name: 'DUP LLC', agency_name: 'Synthetic Agency', obligated: 26000000, pop_end_date: a } }] } }); }
if (cmd === 'search' && args[1] === 'agencies') out({ ok: true, data: { kind: 'dataset_rows', rows: [{ id: '7523', title: 'Centers for Disease Control and Prevention' }] } });
if (cmd === 'search' && args[1] === 'contracts' && /alert platform/i.test(args[2] ?? '')) out({ ok: true, data: { kind: 'dataset_rows', rows: [{ id: 'CONT_AWD_75X00026C0001_7523_-NONE-_-NONE-', title: '75X00026C0001 — NORTHWIND ALERTS LLC (Contract)', summary: 'SYNTHETIC EMERGENCY ALERT PLATFORM', record_url: 'https://g2x.com/app/awards/contracts/CONT_AWD_75X00026C0001_7523_-NONE-_-NONE-', facts: { piid: '75X00026C0001', recipient_name: 'NORTHWIND ALERTS LLC', agency_name: 'Centers for Disease Control and Prevention', obligated: process.env.FAKE_OBLIGATED ? Number(process.env.FAKE_OBLIGATED) : 4200000.5, total_value: 12000000, pop_start_date: '2026-03-02', pop_end_date: '2027-03-01', award_date: '2026-03-01' } }] } });
if (cmd === 'search' || cmd === 'recompetes') out({ ok: true, data: { kind: 'dataset_rows', total: 2, next_cursor: 'c2', provenance: { outcome: mode === 'partial' ? 'partial' : 'complete' }, rows: [
  { id: 'a1', title: 'Synthetic Zero Trust Gateway Support', record_url: 'https://g2x.com/app/opp/a1', facts: { agency: 'DHS CBP', posted_date: '2026-10-10', solicitation_number: 'SYN-26-0001' } },
  { id: 'a2', title: 'Synthetic Data Platform Modernization', record_url: 'https://g2x.com/app/opp/a2', facts: { agency: 'VA', total_obligation: '5000000' } } ] } });
out({ ok: false, error: { code: 'invalid_input', message: 'unknown command' } }, 2);
