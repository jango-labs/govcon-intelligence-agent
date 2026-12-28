-- User-supplied lists (for example a GovWin task-order export) that must be part of every daily pipeline pull.
create table pipeline_import (
  id serial primary key,
  name text not null,
  filename text,
  sha256 text not null unique,
  imported_at timestamptz not null default now(),
  row_count int not null default 0,
  enabled boolean not null default true,
  note text
);
create table pipeline_import_row (
  id bigserial primary key,
  import_id int not null references pipeline_import(id) on delete cascade,
  row_no int not null,
  piid text,
  payload jsonb not null,
  unique (import_id, row_no)
);
create index on pipeline_import_row (piid);
insert into source (id, name, kind, license_class, enabled, config) values ('imported_list', 'Imported lists (user-supplied)', 'file', 'private_licensed', true, '{}') on conflict do nothing;
