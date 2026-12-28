-- Autonomous pipeline discovery (GovWin IQ + G2X + SAM): canonical opportunities, provenance, snapshots, changes, runs.
insert into source (id, name, kind, license_class, enabled, config) values
  ('govwin_wsapi', 'GovWin IQ Web Service API V3', 'api', 'private_licensed', true, '{"note":"Deltek-licensed; internal use only, never published to the public showcase"}'),
  ('g2x_forecasts', 'G2X forecasts, SAM notices and expiring awards (pipeline)', 'mcp_cli', 'private_licensed', true, '{}')
  on conflict do nothing;

create table pipeline_keyword (
  id serial primary key,
  term text not null unique,                    -- original spelling from Keywords for Pipeline.docx
  category text not null default 'General',
  synonyms text[] not null default '{}',
  exclusions text[] not null default '{}',
  weight numeric not null default 1,
  enabled boolean not null default true,
  origin text not null default 'docx',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table pipeline_run (
  id bigserial primary key,
  trigger text not null default 'schedule',      -- schedule | manual | api
  dry_run boolean not null default false,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running',        -- running | complete | partial | failed
  window_from date, window_to date,
  mode text not null default 'incremental',      -- backfill | incremental
  coverage jsonb not null default '{}',          -- per-source status, pages fetched vs totalCount, calls used
  counts jsonb not null default '{}',
  baseline_run_id bigint,
  report_file text, report_bytes bigint,
  notified_at timestamptz,
  log jsonb not null default '[]',
  error text
);
create index on pipeline_run (started_at desc);

create table pipeline_opp (
  id bigserial primary key,
  canon_key text not null unique,                -- deterministic identity: govwin id | solicitation no | source:id
  govwin_id text, solicitation_number text, piid text,
  title text not null,
  department text, agency text, subagency text,
  description text,
  sol_date date, sol_date_basis text,            -- deltek_estimate | govt_estimate | government | unknown
  award_date date, award_date_basis text,
  value_usd numeric, value_type text, value_note text,
  set_aside text, instrument text, vehicle text, duration text,
  naics text, psc text,
  status text,
  classification text not null default 'unknown',-- confirmed_recompete | likely_recompete | possible_followon | new_requirement | unknown
  incumbent jsonb not null default '{}',
  indicators jsonb not null default '[]',        -- incumbent vulnerability indicators (labelled)
  matched_keywords text[] not null default '{}', keyword_category text,
  relevance numeric, relevance_detail jsonb not null default '{}',
  priority text, priority_detail jsonb not null default '{}',
  confidence text, gaps text[] not null default '{}',
  sources text[] not null default '{}',
  primary_url text,
  source_updated timestamptz,
  first_discovered timestamptz not null default now(),
  last_seen_run bigint, last_seen_at timestamptz,
  lifecycle text not null default 'active',      -- active | out_of_window | no_longer_matched | awarded | cancelled | unavailable | unverified
  review_state text not null default 'none',     -- none | review (low confidence) | dismissed
  fields jsonb not null default '{}',
  updated_at timestamptz not null default now()
);
create index on pipeline_opp (department, lifecycle);
create index on pipeline_opp (sol_date);
create index on pipeline_opp (govwin_id);
create index on pipeline_opp (solicitation_number);

create table pipeline_source_record (
  id bigserial primary key,
  opp_id bigint not null references pipeline_opp(id) on delete cascade,
  source text not null, source_id text not null, url text,
  update_date timestamptz, fetched_at timestamptz not null default now(),
  payload jsonb not null default '{}',
  unique (source, source_id)
);
create index on pipeline_source_record (opp_id);

create table pipeline_snapshot (                 -- dated forecast snapshots (retained per licence policy)
  id bigserial primary key,
  opp_id bigint not null references pipeline_opp(id) on delete cascade,
  run_id bigint not null references pipeline_run(id) on delete cascade,
  taken_at timestamptz not null default now(),
  fields jsonb not null,
  unique (opp_id, run_id)
);

create table pipeline_change (
  id bigserial primary key,
  run_id bigint not null references pipeline_run(id) on delete cascade,
  opp_id bigint references pipeline_opp(id) on delete cascade,
  kind text not null,                            -- new | changed | status | out_of_window | no_longer_matched | disappeared_unverified | source_removed | awarded | cancelled | returned
  field text, old_value text, new_value text,
  evidence text, material boolean not null default true,
  detected_at timestamptz not null default now()
);
create index on pipeline_change (run_id);
create index on pipeline_change (opp_id);

create table pipeline_link_review (              -- probable matches awaiting a human decision (never auto-merged)
  id bigserial primary key,
  opp_id bigint not null references pipeline_opp(id) on delete cascade,
  candidate text not null, candidate_url text,
  reason text not null, score numeric,
  status text not null default 'open',           -- open | confirmed | rejected
  created_at timestamptz not null default now()
);

create table govwin_call (                       -- local organisation-quota ledger (4,000 calls / rolling hour is shared org-wide)
  id bigserial primary key,
  at timestamptz not null default now(),
  path text not null, status int
);
create index on govwin_call (at);
