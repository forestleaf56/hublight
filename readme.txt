==============================================================
 HUBLIGHT INTRANET v2 — SETUP GUIDE (Supabase + Vercel)
==============================================================

TWO WAYS TO RUN IT (same files, same app):
  ONLINE  — Supabase + Vercel, reachable from anywhere (steps 1–6).
  OFFLINE — on your local network, no internet and no accounts
            anywhere: see "LOCAL NETWORK MODE" near the bottom.

ALREADY RUNNING v1?  Skip to "UPGRADING FROM v1" at the bottom.
It's one SQL paste. The app keeps working until you run it; the
v2-only features (Lounge, Kudos, pinned posts, birthdays, job
titles) show an upgrade notice until then.

Files in this repo:
  index.html        the whole app (single file SPA)
  api/intranet.js   Vercel serverless function (admin actions,
                    uses the Supabase SERVICE ROLE key)
  readme.txt        this file

The FIRST user who registers becomes the only admin and is
auto-approved. Everyone who registers after that must be
approved by the admin (Admin panel -> Pending) before they
can use the intranet.

--------------------------------------------------------------
 STEP 1 — CREATE A SUPABASE PROJECT
--------------------------------------------------------------
1. Go to https://supabase.com -> New project.
2. Pick any name/password/region. Wait for it to provision.
3. In Project Settings -> API, note down:
      Project URL            (looks like https://xxxx.supabase.co)
      anon public key
      service_role key       (keep secret! server only)

4. RECOMMENDED: Authentication -> Providers -> Email ->
   turn OFF "Confirm email". This lets people sign in right
   after registering (they still can't use the app until the
   admin approves them). If you leave it on, users must click
   the confirmation e-mail first.

--------------------------------------------------------------
 STEP 2 — RUN THE DATABASE SCRIPT
--------------------------------------------------------------
Open SQL Editor in Supabase, paste EVERYTHING between the
BEGIN SQL / END SQL markers below, and click Run. It creates
all tables, security policies, storage buckets and the
"first user = admin" logic.

THEN, in a new SQL Editor tab, also run the v2 upgrade script
found under "UPGRADING FROM v1" at the bottom of this file.
(Fresh installs need both scripts, in that order.)

---------------------------- BEGIN SQL ----------------------------

-- ============ PROFILES + FIRST-USER-IS-ADMIN ============
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  name text not null default 'New member',
  avatar_url text,
  bio text not null default '',
  status text not null default '',
  is_admin boolean not null default false,
  approved boolean not null default false,
  created_at timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare cnt int;
begin
  select count(*) into cnt from public.profiles;
  insert into public.profiles (id, email, name, is_admin, approved)
  values (
    new.id,
    new.email,
    coalesce(nullif(new.raw_user_meta_data->>'name',''), split_part(new.email,'@',1)),
    cnt = 0,
    cnt = 0
  );
  return new;
end $$;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- helper functions used by security policies
create or replace function public.is_approved() returns boolean
language sql security definer stable set search_path = public as
$$ select coalesce((select approved from public.profiles where id = auth.uid()), false) $$;

create or replace function public.is_admin() returns boolean
language sql security definer stable set search_path = public as
$$ select coalesce((select is_admin from public.profiles where id = auth.uid()), false) $$;

-- ============ CONTENT TABLES ============
create table public.posts (
  id uuid primary key default gen_random_uuid(),
  author uuid not null references public.profiles(id) on delete cascade,
  content text not null default '',
  image_url text,
  file_url text,
  file_name text,
  created_at timestamptz not null default now()
);

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts(id) on delete cascade,
  author uuid not null references public.profiles(id) on delete cascade,
  content text not null,
  created_at timestamptz not null default now()
);

create table public.reactions (
  id uuid primary key default gen_random_uuid(),
  target_type text not null check (target_type in ('post','comment')),
  target_id uuid not null,
  user_id uuid not null references public.profiles(id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default now(),
  unique (target_type, target_id, user_id, emoji)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  sender uuid not null references public.profiles(id) on delete cascade,
  recipient uuid not null references public.profiles(id) on delete cascade,
  content text not null default '',
  file_url text,
  file_name text,
  read boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.events (
  id uuid primary key default gen_random_uuid(),
  creator uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  description text not null default '',
  location text not null default '',
  starts_at timestamptz not null,
  ends_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.event_rsvps (
  event_id uuid not null references public.events(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  response text not null check (response in ('yes','maybe','no')),
  primary key (event_id, user_id)
);

create table public.polls (
  id uuid primary key default gen_random_uuid(),
  creator uuid not null references public.profiles(id) on delete cascade,
  question text not null,
  options jsonb not null,
  closed boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.poll_votes (
  poll_id uuid not null references public.polls(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  option_index int not null,
  primary key (poll_id, user_id)
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  actor uuid references public.profiles(id) on delete set null,
  type text not null default 'info',
  body text not null,
  link text not null default '',
  read boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.gallery_items (
  id uuid primary key default gen_random_uuid(),
  uploader uuid not null references public.profiles(id) on delete cascade,
  image_url text not null,
  caption text not null default '',
  created_at timestamptz not null default now()
);

create table public.game_scores (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  game text not null,
  score int not null default 0,
  updated_at timestamptz not null default now(),
  unique (user_id, game)
);

-- ============ ROW LEVEL SECURITY ============
alter table public.profiles      enable row level security;
alter table public.posts         enable row level security;
alter table public.comments      enable row level security;
alter table public.reactions     enable row level security;
alter table public.messages      enable row level security;
alter table public.events        enable row level security;
alter table public.event_rsvps   enable row level security;
alter table public.polls         enable row level security;
alter table public.poll_votes    enable row level security;
alter table public.notifications enable row level security;
alter table public.gallery_items enable row level security;
alter table public.game_scores   enable row level security;

-- profiles: you can always see yourself; approved members see everyone.
create policy "profiles read" on public.profiles for select
  using (id = auth.uid() or public.is_approved());
create policy "profiles update own" on public.profiles for update
  using (id = auth.uid()) with check (id = auth.uid());
-- users may only edit these columns (NOT approved / is_admin):
revoke update on public.profiles from authenticated;
grant update (name, avatar_url, bio, status) on public.profiles to authenticated;

-- generic pattern: approved members read; write your own; admin can delete anything.
create policy "posts read"   on public.posts for select using (public.is_approved());
create policy "posts insert" on public.posts for insert with check (public.is_approved() and author = auth.uid());
create policy "posts update" on public.posts for update using (author = auth.uid());
create policy "posts delete" on public.posts for delete using (author = auth.uid() or public.is_admin());

create policy "comments read"   on public.comments for select using (public.is_approved());
create policy "comments insert" on public.comments for insert with check (public.is_approved() and author = auth.uid());
create policy "comments delete" on public.comments for delete using (author = auth.uid() or public.is_admin());

create policy "reactions read"   on public.reactions for select using (public.is_approved());
create policy "reactions insert" on public.reactions for insert with check (public.is_approved() and user_id = auth.uid());
create policy "reactions delete" on public.reactions for delete using (user_id = auth.uid());

create policy "messages read" on public.messages for select
  using (sender = auth.uid() or recipient = auth.uid());
create policy "messages insert" on public.messages for insert
  with check (public.is_approved() and sender = auth.uid());
create policy "messages mark read" on public.messages for update
  using (recipient = auth.uid()) with check (recipient = auth.uid());
create policy "messages delete" on public.messages for delete using (sender = auth.uid());

create policy "events read"   on public.events for select using (public.is_approved());
create policy "events insert" on public.events for insert with check (public.is_approved() and creator = auth.uid());
create policy "events update" on public.events for update using (creator = auth.uid() or public.is_admin());
create policy "events delete" on public.events for delete using (creator = auth.uid() or public.is_admin());

create policy "rsvps read"   on public.event_rsvps for select using (public.is_approved());
create policy "rsvps upsert" on public.event_rsvps for insert with check (public.is_approved() and user_id = auth.uid());
create policy "rsvps update" on public.event_rsvps for update using (user_id = auth.uid());
create policy "rsvps delete" on public.event_rsvps for delete using (user_id = auth.uid());

create policy "polls read"   on public.polls for select using (public.is_approved());
create policy "polls insert" on public.polls for insert with check (public.is_approved() and creator = auth.uid());
create policy "polls update" on public.polls for update using (creator = auth.uid() or public.is_admin());
create policy "polls delete" on public.polls for delete using (creator = auth.uid() or public.is_admin());

create policy "votes read"   on public.poll_votes for select using (public.is_approved());
create policy "votes insert" on public.poll_votes for insert with check (public.is_approved() and user_id = auth.uid());
create policy "votes update" on public.poll_votes for update using (user_id = auth.uid());

create policy "notif read"   on public.notifications for select using (user_id = auth.uid());
create policy "notif insert" on public.notifications for insert with check (public.is_approved());
create policy "notif update" on public.notifications for update using (user_id = auth.uid());
create policy "notif delete" on public.notifications for delete using (user_id = auth.uid());

create policy "gallery read"   on public.gallery_items for select using (public.is_approved());
create policy "gallery insert" on public.gallery_items for insert with check (public.is_approved() and uploader = auth.uid());
create policy "gallery delete" on public.gallery_items for delete using (uploader = auth.uid() or public.is_admin());

create policy "scores read"   on public.game_scores for select using (public.is_approved());
create policy "scores insert" on public.game_scores for insert with check (public.is_approved() and user_id = auth.uid());
create policy "scores update" on public.game_scores for update using (user_id = auth.uid());

-- ============ STORAGE BUCKETS ============
insert into storage.buckets (id, name, public) values
  ('avatars','avatars', true),
  ('uploads','uploads', true);

create policy "storage upload" on storage.objects for insert to authenticated
  with check (bucket_id in ('avatars','uploads'));
create policy "storage read" on storage.objects for select
  using (bucket_id in ('avatars','uploads'));
create policy "storage delete own" on storage.objects for delete to authenticated
  using (bucket_id in ('avatars','uploads') and owner = auth.uid());

-- ============ REALTIME (live messages & notifications) ============
alter publication supabase_realtime add table public.messages;
alter publication supabase_realtime add table public.notifications;
alter publication supabase_realtime add table public.posts;

----------------------------- END SQL -----------------------------

--------------------------------------------------------------
 STEP 3 — PUT YOUR KEYS IN index.html
--------------------------------------------------------------
Open index.html. Near the top of the <script> section:

    const SUPABASE_URL = "PASTE-YOUR-PROJECT-URL-HERE";
    const SUPABASE_ANON_KEY = "PASTE-YOUR-ANON-KEY-HERE";

Paste your Project URL and anon public key. The anon key is
safe to expose — all security is enforced by the database
policies you installed in step 2.

--------------------------------------------------------------
 STEP 4 — PUSH TO GITHUB
--------------------------------------------------------------
1. Create a new GitHub repository.
2. Add these three files (keep api/intranet.js inside the
   "api" folder) and push.

--------------------------------------------------------------
 STEP 5 — DEPLOY ON VERCEL
--------------------------------------------------------------
1. Go to https://vercel.com -> Add New -> Project -> import
   your GitHub repo. Framework preset: "Other". No build
   command, no output directory — just deploy.
2. In the project's Settings -> Environment Variables add:

      SUPABASE_URL                = your project URL
      SUPABASE_SERVICE_ROLE_KEY   = your service_role key

   (These are used only by api/intranet.js on the server for
   admin actions: approving, rejecting and removing members.)
3. Redeploy (Deployments -> ... -> Redeploy) so the variables
   take effect.

--------------------------------------------------------------
 STEP 6 — FIRST RUN
--------------------------------------------------------------
1. Open your Vercel URL and register. YOU are now the admin.
2. Ask others to register. They will see "waiting for
   approval" until you approve them in Admin -> Pending.
3. That's it. Enjoy the wall, messages, events, polls,
   gallery, games and the rest.

Troubleshooting:
- "relation already exists" when running SQL: you ran it
  twice. It only needs to run once on a fresh project.
- Members stuck on approval screen after you approved them:
  they can tap "Check again" or just sign in again.
- Admin buttons say "server not configured": the two Vercel
  environment variables from step 5 are missing.

==============================================================
 UPGRADING FROM v1  (run once — safe to run again)
==============================================================
Supabase -> SQL Editor -> New query -> paste everything between
the markers -> Run. Then reload the app. The Admin page shows
"Database: v2" when it worked.

------------------------- BEGIN v2 SQL -------------------------

-- Posts: pinning (admin only, via the server) and edit marker
alter table public.posts add column if not exists pinned boolean not null default false;
alter table public.posts add column if not exists edited_at timestamptz;
revoke update on public.posts from authenticated;
grant update (content, edited_at) on public.posts to authenticated;

-- Profiles: job title + birthday
alter table public.profiles add column if not exists title text not null default '';
alter table public.profiles add column if not exists birthday date;
revoke update on public.profiles from authenticated;
grant update (name, avatar_url, bio, status, title, birthday) on public.profiles to authenticated;

-- Kudos: public thank-yous between members
create table if not exists public.kudos (
  id uuid primary key default gen_random_uuid(),
  from_user uuid not null references public.profiles(id) on delete cascade,
  to_user uuid not null references public.profiles(id) on delete cascade,
  emoji text not null default '🌟',
  message text not null,
  created_at timestamptz not null default now(),
  check (from_user <> to_user)
);
alter table public.kudos enable row level security;
drop policy if exists "kudos read" on public.kudos;
drop policy if exists "kudos insert" on public.kudos;
drop policy if exists "kudos delete" on public.kudos;
create policy "kudos read" on public.kudos for select using (public.is_approved());
create policy "kudos insert" on public.kudos for insert
  with check (public.is_approved() and from_user = auth.uid());
create policy "kudos delete" on public.kudos for delete
  using (from_user = auth.uid() or public.is_admin());

-- Lounge: one shared team chat room
create table if not exists public.lounge_messages (
  id uuid primary key default gen_random_uuid(),
  author uuid not null references public.profiles(id) on delete cascade,
  content text not null default '',
  image_url text,
  created_at timestamptz not null default now()
);
alter table public.lounge_messages enable row level security;
drop policy if exists "lounge read" on public.lounge_messages;
drop policy if exists "lounge insert" on public.lounge_messages;
drop policy if exists "lounge delete" on public.lounge_messages;
create policy "lounge read" on public.lounge_messages for select using (public.is_approved());
create policy "lounge insert" on public.lounge_messages for insert
  with check (public.is_approved() and author = auth.uid());
create policy "lounge delete" on public.lounge_messages for delete
  using (author = auth.uid() or public.is_admin());

-- Realtime for the new tables
do $$ begin
  alter publication supabase_realtime add table public.lounge_messages;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.kudos;
exception when duplicate_object then null; end $$;

-------------------------- END v2 SQL --------------------------

What's new in v2:
- Fresh design: light/dark/auto theme, 6 accent colours, new
  icons, per-person avatar colours, smoother layout
- Online presence dots + "online now" on the dashboard
- Lounge: shared realtime team chat room
- Kudos: thank teammates publicly, with a monthly top list
- @mentions with autocomplete + notifications; **bold**,
  _italic_, `code` and clickable links in posts and chats
- Search everything (Ctrl/Cmd+K or the search button)
- Wall: pinned posts (admin), edit posts, filters, load more,
  live "new posts" bar, paste or drag-and-drop images
- Messages: typing indicator, image previews, conversation filter
- Events: tap a day, event details with attendee list, edit,
  end time, "Add to calendar" (.ics download)
- Polls show who voted; gallery multi-upload + swipeable viewer
- Dashboard: weather (Open-Meteo, no key needed), world clocks,
  personal task list, focus timer, birthdays, latest kudos
- Games: Minesweeper and Breakout added (6 total)
- Settings: theme, accent, weather city, world clocks,
  desktop notifications, sound
- Admin: pin posts, export members as CSV, database version

==============================================================
 LOCAL NETWORK MODE (works with no internet at all)
==============================================================
Run Hublight on any computer on your network (Windows, Mac,
Linux or a Raspberry Pi). Everyone else on the same Wi-Fi/LAN
opens it in their browser. No Supabase, no Vercel, no internet.

What you need: Node.js 18 or newer on that ONE computer
(https://nodejs.org — install while you still have internet).
No "npm install" needed; there are no dependencies.

1. Put index.html and the api folder on that computer
   (e.g. download the repo as a ZIP and unzip it).
2. Open a terminal in that folder and run:

       node api/intranet.js

   It prints the addresses to use, for example:
       On this computer:   http://localhost:8080
       On other devices:   http://192.168.1.23:8080
3. Open that address on every phone/computer on the network.
   The first person to register becomes the admin, exactly
   like the online version. Others wait for approval.

Options:
- Different port:   node api/intranet.js --port 8090
- Data location:    HUBLIGHT_DATA=/path/to/folder node api/intranet.js
  (default: a "hublight-data" folder where you started it)
- Stop with Ctrl+C. Start again any time; everything is kept.

Good to know:
- Everything is in the hublight-data folder (db.json + uploaded
  files). Back up that folder to back up your intranet.
- Live updates work on the LAN too: Lounge, messages, typing,
  who's online, new-post alerts.
- No e-mail offline: if someone forgets their password, the
  admin uses Admin -> "Reset password" and tells them the new one.
- Windows may ask to allow Node.js through the firewall the
  first time: click Allow (private networks).
- The computer running it must stay on and awake while people
  use Hublight. Give it a fixed IP address in your router so
  the address doesn't change.
- Without internet, the weather widget and the web fonts are
  skipped automatically; everything else works.
- Desktop pop-up notifications need https, so they're off on
  a local address. Sound and in-app notifications still work.
- The local and online versions are separate intranets with
  separate members and data. They don't sync with each other.
- Security: passwords are stored hashed and the same access
  rules as the online version are enforced by the server. The
  connection is plain http, so use it on networks you trust.
