insert into source (id, name, kind, license_class) values ('gao_reports', 'GAO Reports and Testimonies (RSS)', 'web', 'public_fact') on conflict do nothing;
update source set enabled=false, name='GAO Bid Protest Docket (not machine-accessible)',
  config = jsonb_build_object('note', 'gao.gov blocks automated access to the protest search (HTTP 403 bot protection); protest data comes from G2X protests dataset and newsletters. Bypassing is not attempted.')
 where id='gao_protests';
alter table development add column if not exists source_note text;
