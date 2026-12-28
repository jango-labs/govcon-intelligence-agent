alter table pipeline_run add column if not exists audit jsonb not null default '{}';
-- contracts that merely approach expiration (no follow-on evidence) are a class of their own
update pipeline_opp set classification='expiring_no_followon' where sources = array['g2x_expiring']::text[] and classification='possible_followon';
