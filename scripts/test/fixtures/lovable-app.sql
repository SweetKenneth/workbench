-- A Lovable-style app with everything a hard move has: logins with a passkey, a profile row made by
-- a sign-up trigger, AI memories in their own schema with pgvector (extension in public, as memory
-- apps often do), storage policies, realtime, a Vault entry and a scheduled job that both carry the
-- old project's address and service key, and stored file links pointing at the old project.
-- psql variables: old_url, old_service
create extension if not exists vector with schema public;

insert into auth.users (id, aud, role, email, encrypted_password, email_confirmed_at, raw_user_meta_data) values
  ('11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated', 'kenneth@example.com', '$2a$10$abcdefghijklmnopqrstuuJ7cX8Q0kV5m1R2w3x4y5z6A7B8C9D0E', now(), '{"full_name":"Kenneth"}'),
  ('22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated', 'robin@example.com', '$2a$10$zyxwvutsrqponmlkjihgfeuJ7cX8Q0kV5m1R2w3x4y5z6A7B8C9D0E', now(), '{"full_name":"Robin"}');
insert into auth.identities (provider_id, user_id, identity_data, provider) values
  ('11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111', '{"sub":"11111111-1111-1111-1111-111111111111"}', 'email'),
  ('22222222-2222-2222-2222-222222222222', '22222222-2222-2222-2222-222222222222', '{"sub":"22222222-2222-2222-2222-222222222222"}', 'email');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, web_authn_credential) values
  ('33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111', 'Face ID', 'webauthn', 'verified', '{"id":"cred-faceid","publicKey":"pQECAyYgASFYIA"}');
insert into auth.sessions (id, user_id) values ('44444444-4444-4444-4444-444444444444', '11111111-1111-1111-1111-111111111111');

create table public.profiles (id uuid primary key references auth.users(id) on delete cascade, display_name text, avatar_url text, created_at timestamptz default now());
alter table public.profiles enable row level security;
create policy "own profile" on public.profiles for select using (auth.uid() = id);
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin insert into public.profiles (id, display_name) values (new.id, new.raw_user_meta_data->>'full_name'); return new; end $$;
insert into public.profiles (id, display_name, avatar_url) values
  ('11111111-1111-1111-1111-111111111111', 'Kenneth', :'old_url' || '/storage/v1/object/public/avatars/kenneth/face.png'),
  ('22222222-2222-2222-2222-222222222222', 'Robin', null);
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

create table public.messages (id bigserial primary key, user_id uuid references auth.users(id), body text, created_at timestamptz default now());
insert into public.messages (user_id, body) select '11111111-1111-1111-1111-111111111111', 'message ' || g from generate_series(1, 250) g;
alter publication supabase_realtime add table public.messages;

create schema brain;
create table brain.memories (id bigserial primary key, user_id uuid references auth.users(id), content text, embedding public.vector(3), voice_path text);
create index on brain.memories using hnsw (embedding public.vector_cosine_ops);
insert into brain.memories (user_id, content, embedding, voice_path) values
  ('11111111-1111-1111-1111-111111111111', 'Likes short answers', '[0.1,0.2,0.3]', 'maize/kenneth/2026-11-29.m4a'),
  ('11111111-1111-1111-1111-111111111111', 'Works from an iPhone', '[0.3,0.1,0.9]', null);
create or replace function brain.match_memories(query public.vector(3), k int) returns setof brain.memories language sql stable as $$
  select * from brain.memories order by embedding operator(public.<=>) query limit k $$;
grant usage on schema brain to authenticated, service_role;
grant select on brain.memories to authenticated;

create policy "avatars are public" on storage.objects for select using (bucket_id = 'avatars');
create policy "voices are private" on storage.objects for select using (bucket_id = 'maize-voice' and auth.uid()::text = (storage.foldername(name))[2]);
insert into storage.buckets (id, name, public) values ('avatars', 'avatars', true), ('maize-voice', 'maize-voice', false);

select vault.create_secret(:'old_service', 'edge_service_key', 'used by the nightly job');
select vault.create_secret(:'old_url' || '/functions/v1/nightly', 'nightly_url', null);

-- pg_cron stand-in (this test server cannot load pg_cron): the job table as pg_cron makes it
create schema cron;
create table cron.job (jobid bigserial primary key, schedule text, command text, nodename text default 'localhost', nodeport int default 5432, database text default 'postgres', username text default 'postgres', active boolean default true, jobname text);
insert into cron.job (schedule, command, jobname) values ('0 3 * * *',
  'select net.http_post(url := ''' || :'old_url' || '/functions/v1/nightly'', headers := ''{"Authorization":"Bearer ' || :'old_service' || '"}''::jsonb)', 'nightly-digest');
