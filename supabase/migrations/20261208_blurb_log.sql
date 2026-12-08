-- One row per blurb Claude writes for the graphic maker's blurb box.
-- The write-blurb edge function counts the last 24 hours against
-- BLURB_DAILY_LIMIT, so an open link can't run up the API bill.
-- RLS on with no policies: only the edge function (service role) reads or writes it.
create table if not exists public.blurb_log (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  date_from date,
  date_to date,
  model text,
  input_tokens integer,
  output_tokens integer
);
alter table public.blurb_log enable row level security;
create index if not exists blurb_log_created_at on public.blurb_log (created_at);
comment on table public.blurb_log is 'Blurbs written by the write-blurb edge function. Used for the daily limit. Service role only.';
