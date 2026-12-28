alter table development
  add column headline_value numeric,            -- publisher-reported headline dollar figure; type (ceiling/obligation) NOT established
  add column headline_value_text text,
  add column agency_keys text[] not null default '{}',
  add column work_type text,
  add column title_text text,
  add column company_fit jsonb;
create index on development using gin (agency_keys);
