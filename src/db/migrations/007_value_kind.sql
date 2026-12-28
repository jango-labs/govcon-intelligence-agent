-- Vehicle ceilings (GWAC / IDIQ / multiple-award contracts / BPAs) are reference values, not pipeline value: you still have to win task orders on them.
alter table pipeline_opp add column if not exists value_kind text not null default 'procurement';
alter table pipeline_opp add column if not exists counted_value_usd numeric;
update pipeline_opp set counted_value_usd = value_usd where counted_value_usd is null;
