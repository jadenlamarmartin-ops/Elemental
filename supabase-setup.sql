-- ELEMENTAL v5.0 — Supabase setup
-- Run this ONCE in the Supabase SQL editor (Dashboard → SQL → New query).
-- It creates the Profiles table the game links every account to, and locks
-- it down with Row Level Security so a user can only ever touch their own row.

create table if not exists "Profiles" (
  id          uuid primary key,                    -- the Supabase Auth UUID (auth.uid())
  email       text,
  name        text,
  language    text default 'en',
  save        jsonb,                               -- cloud save (settings + characters + updated_at)
  updated_at  timestamptz default now()
);

alter table "Profiles" enable row level security;

drop policy if exists "profiles_self_select" on "Profiles";
drop policy if exists "profiles_self_insert" on "Profiles";
drop policy if exists "profiles_self_update" on "Profiles";

create policy "profiles_self_select" on "Profiles"
  for select using (auth.uid() = id);

create policy "profiles_self_insert" on "Profiles"
  for insert with check (auth.uid() = id);

create policy "profiles_self_update" on "Profiles"
  for update using (auth.uid() = id);

-- Realtime (WebSocket sync of profile/save changes across devices)
do $$
begin
  alter publication supabase_realtime add table "Profiles";
exception
  when duplicate_object then null;
end $$;
