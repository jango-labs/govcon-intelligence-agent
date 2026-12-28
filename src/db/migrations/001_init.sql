-- Federal Intelligence Hub — initial schema.
create extension if not exists pg_trgm;
create extension if not exists vector;

-- ───────── identity / settings ─────────
create table app_user (
  id bigserial primary key,
  username text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);
create table app_session (
  id bigserial primary key,
  user_id bigint not null references app_user(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now()
);
create table setting (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
create table audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  subject text,
  detail jsonb not null default '{}'
);

-- ───────── sources and ingestion ─────────
-- license_class: private_licensed | public_fact | original_analysis | approved_distributable
create table source (
  id text primary key,
  name text not null,
  kind text not null,                       -- newsletter | mcp_cli | api | email | web
  editorial_class text,                     -- e.g. Health / FedCiv / Defense
  license_class text not null default 'private_licensed',
  enabled boolean not null default true,
  config jsonb not null default '{}',
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  consecutive_failures int not null default 0
);
create table ingest_run (
  id bigserial primary key,
  source_id text not null references source(id),
  trigger text not null default 'schedule',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running',   -- running | ok | partial | failed
  stats jsonb not null default '{}',
  error text
);
create index on ingest_run (source_id, started_at desc);

create table source_document (
  id bigserial primary key,
  source_id text not null references source(id),
  external_id text not null,                -- message-id, URL, record id
  content_hash text not null,
  title text,
  url text,
  published_at timestamptz,
  retrieved_at timestamptz not null default now(),
  license_class text not null,
  storage_path text,                        -- restricted raw copy (outside Git, 0700 dir)
  parsed jsonb,                             -- structured parse (links, sections), no bulk licensed prose
  meta jsonb not null default '{}',
  unique (source_id, external_id)
);
create index on source_document (published_at desc);

create table api_cache (
  key text primary key,
  value jsonb not null,
  fetched_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- ───────── entities ─────────
create table entity (
  id bigserial primary key,
  kind text not null,                       -- agency | contractor | person | vehicle | program
  name text not null,
  canonical_key text not null,
  parent_id bigint references entity(id),
  aliases text[] not null default '{}',
  identifiers jsonb not null default '{}',  -- uei, cage, toptier_code ...
  meta jsonb not null default '{}',
  created_at timestamptz not null default now(),
  unique (kind, canonical_key)
);
create index entity_name_trgm on entity using gin (name gin_trgm_ops);

-- ───────── consolidated intelligence ─────────
create table development (
  id bigserial primary key,
  headline text not null,
  event_type text not null,                 -- award | opportunity | recompete | protest | forecast | policy | leadership_agency | leadership_contractor | industry | event | teaming | market_research | modification | other
  summary text,
  implications text,
  market_category text,                     -- National Security | Federal Health | Federal Civilian | Governmentwide Acquisition | Policy and Regulatory | Industry and Competitor Intelligence
  categories text[] not null default '{}',
  editorial_classes text[] not null default '{}',  -- Health / FedCiv / Defense / OrangeSlices as published
  agency_id bigint references entity(id),
  agency_text text,
  department text,
  sub_agency text,
  program text,
  identifiers text[] not null default '{}', -- contract / solicitation / protest numbers
  awardee_id bigint references entity(id),
  awardee_text text,
  incumbent_text text,
  competitors text[] not null default '{}',
  vehicle text,
  naics text[] not null default '{}',
  psc text[] not null default '{}',
  value_ceiling numeric,
  award_amount numeric,
  initial_obligation numeric,
  cumulative_obligation numeric,
  obligation_as_of date,
  value_note text,                          -- e.g. "headline value as published; type not stated"
  award_date date,
  est_expiration date,
  stage text,
  protest_status text,
  geography text,
  capabilities text[] not null default '{}',
  verification text not null default 'unverified', -- government_confirmed | publisher_reported | analytical | unverified
  confidence numeric,
  license_class text not null default 'private_licensed',
  score numeric,
  score_breakdown jsonb,
  occurred_at date,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  dedupe_key text,
  field_provenance jsonb not null default '{}',
  status text not null default 'active',    -- active | merged | suppressed
  merged_into bigint references development(id),
  fts tsvector generated always as (
    setweight(to_tsvector('english', coalesce(headline,'')), 'A') ||
    setweight(to_tsvector('english', coalesce(agency_text,'') || ' ' || coalesce(awardee_text,'') || ' ' || coalesce(program,'')), 'B') ||
    setweight(to_tsvector('english', coalesce(summary,'') || ' ' || coalesce(implications,'')), 'C')
  ) stored
);
create index on development using gin (fts);
create index on development using gin (identifiers);
create index on development (occurred_at desc);
create index on development (event_type, occurred_at desc);
create index on development (dedupe_key);
create index development_headline_trgm on development using gin (headline gin_trgm_ops);

create table development_source (
  id bigserial primary key,
  development_id bigint not null references development(id) on delete cascade,
  source_document_id bigint references source_document(id),
  source_id text not null references source(id),
  section text,
  headline_as_published text not null,
  url text,
  item_hash text not null,
  seen_at timestamptz not null default now(),
  unique (source_id, item_hash)
);
create index on development_source (development_id);

create table development_version (
  id bigserial primary key,
  development_id bigint not null references development(id) on delete cascade,
  version int not null,
  changed_at timestamptz not null default now(),
  changed_by text not null,
  reason text,
  snapshot jsonb not null,
  unique (development_id, version)
);

-- typed relationships over time (same contract, follow-on, protest-of, amendment-of ...)
create table development_link (
  from_id bigint not null references development(id) on delete cascade,
  to_id bigint not null references development(id) on delete cascade,
  relation text not null,
  basis text,
  created_at timestamptz not null default now(),
  primary key (from_id, to_id, relation)
);

-- ───────── official records ─────────
create table contract_record (
  id bigserial primary key,
  piid text not null,
  parent_piid text,
  source_id text not null references source(id),
  agency text, sub_agency text, awarding_office text,
  awardee text, awardee_uei text,
  vehicle text, description text,
  base_value numeric,                       -- base_and_exercised_options
  ceiling_value numeric,                    -- base_and_all_options / potential
  cumulative_obligation numeric,            -- total_obligation (as of obligation_as_of)
  obligation_as_of date,
  start_date date, end_date date, potential_end_date date,
  naics text, psc text,
  competition text,                         -- extent_competed
  url text,
  raw jsonb not null default '{}',
  retrieved_at timestamptz not null default now(),
  unique (source_id, piid)
);
create index on contract_record (end_date);
create index on contract_record (agency);
create index contract_awardee_trgm on contract_record using gin (awardee gin_trgm_ops);

create table contract_transaction (
  id bigserial primary key,
  contract_id bigint not null references contract_record(id) on delete cascade,
  mod_number text, action_date date, action_type text,
  federal_action_obligation numeric, description text,
  raw jsonb not null default '{}',
  unique (contract_id, mod_number, action_date, federal_action_obligation)
);

create table opportunity (
  id bigserial primary key,
  source_id text not null references source(id),
  notice_id text not null,
  solicitation_number text,
  title text not null,
  notice_type text,                         -- forecast | sources_sought | rfi | presolicitation | solicitation | award | ...
  agency text, office text, naics text, psc text, set_aside text,
  posted_date date, response_deadline timestamptz,
  stage text, url text,
  amendment_count int not null default 0,
  raw jsonb not null default '{}',
  retrieved_at timestamptz not null default now(),
  unique (source_id, notice_id)
);
create index on opportunity (solicitation_number);
create index on opportunity (response_deadline);

create table protest (
  id bigserial primary key,
  source_id text not null references source(id),
  docket text not null,
  protester text, agency text, solicitation text,
  status text, outcome text,
  filed_at date, decided_at date, due_at date,
  url text,
  raw jsonb not null default '{}',
  unique (source_id, docket)
);

-- ───────── watchlists / alerts ─────────
create table watchlist (
  id bigserial primary key,
  name text not null unique,
  created_at timestamptz not null default now()
);
create table watchlist_item (
  id bigserial primary key,
  watchlist_id bigint not null references watchlist(id) on delete cascade,
  kind text not null,                       -- agency | contractor | program | contract | opportunity | keyword
  value text not null,
  note text,
  created_at timestamptz not null default now(),
  unique (watchlist_id, kind, value)
);
create table alert (
  id bigserial primary key,
  development_id bigint references development(id) on delete cascade,
  watchlist_item_id bigint references watchlist_item(id) on delete set null,
  reason text not null,
  created_at timestamptz not null default now(),
  acknowledged_at timestamptz
);

-- ───────── briefings ─────────
create table briefing (
  id bigserial primary key,
  kind text not null check (kind in ('daily','weekly')),
  period_start date not null,
  period_end date not null,
  title text not null,
  status text not null default 'draft' check (status in ('draft','ready_for_review','approved','published','rejected')),
  profile text not null default 'neutral',  -- neutral | company
  content jsonb not null,                   -- structured sections/items (source of truth)
  compliance jsonb,                         -- last compliance review result
  html_path text, pdf_path text, png_path text,
  generated_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  approved_at timestamptz, published_at timestamptz,
  version int not null default 1
);
create index on briefing (kind, period_end desc);
create table briefing_event (
  id bigserial primary key,
  briefing_id bigint not null references briefing(id) on delete cascade,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  detail jsonb not null default '{}'
);
create table publication (
  id bigserial primary key,
  briefing_id bigint not null references briefing(id) on delete cascade,
  channel text not null,                    -- email | teams | pdf | html | web
  status text not null,                     -- blocked | sent | failed | exported
  at timestamptz not null default now(),
  detail jsonb not null default '{}'
);

-- ───────── research assistant ─────────
create table research_session (
  id bigserial primary key,
  title text not null,
  context jsonb not null default '{}',      -- resolved entities carried across follow-ups
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table research_message (
  id bigserial primary key,
  session_id bigint not null references research_session(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  answer jsonb,                             -- structured answer: facts, citations, caveats, trace
  created_at timestamptz not null default now()
);
create index on research_message (session_id, id);

-- ───────── jobs / scheduling ─────────
create table job (
  id bigserial primary key,
  kind text not null,
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued','running','done','failed','dead')),
  unique_key text,
  run_after timestamptz not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 4,
  locked_by text, locked_at timestamptz,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  result jsonb, error text
);
create unique index job_unique_active on job (unique_key) where status in ('queued','running');
create index on job (status, run_after);
create table schedule (
  name text primary key,
  job_kind text not null,
  payload jsonb not null default '{}',
  cron text not null,                       -- "m h dom mon dow" in local time, or "@every 30m"
  enabled boolean not null default true,
  last_run_at timestamptz,
  next_run_at timestamptz
);

create table llm_usage (
  id bigserial primary key,
  at timestamptz not null default now(),
  provider text not null, model text,
  purpose text,
  input_tokens int, output_tokens int,
  est_cost_usd numeric not null default 0
);

-- ───────── seed sources ─────────
insert into source (id, name, kind, editorial_class, license_class) values
 ('g2x_health',  'G2X Health Daily Take',  'newsletter', 'Health',  'private_licensed'),
 ('g2x_fedciv',  'G2X FedCiv Daily Take',  'newsletter', 'FedCiv',  'private_licensed'),
 ('g2x_defense', 'G2X Defense Daily Take', 'newsletter', 'Defense', 'private_licensed'),
 ('g2x_cli',     'G2X GovCon CLI / MCP',   'mcp_cli',    null,      'private_licensed'),
 ('orange_slices','Orange Slices Fresh Squeezed Daily','newsletter', null, 'private_licensed'),
 ('usaspending', 'USAspending.gov',        'api',        null,      'public_fact'),
 ('sam_gov',     'SAM.gov Opportunities',  'api',        null,      'public_fact'),
 ('gao_protests','GAO Bid Protest Docket', 'web',        null,      'public_fact'),
 ('manual',      'Manual import',          'web',        null,      'private_licensed'),
 ('analysis',    'Hub analysis',           'web',        null,      'original_analysis')
on conflict do nothing;
