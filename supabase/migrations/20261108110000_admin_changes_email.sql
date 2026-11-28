-- Sada, 28 Nov 2026 (D125): a person's work email is the address they sign in
-- with, and only an Employee Admin (or Super Admin) changes it. "The admin
-- serves as the identity for that particular employee."
--
--   · Somebody not yet signed in: a draft's email is simply corrected; an
--     invitation waiting is withdrawn and sent again to the new address.
--   · Somebody signed in: the change waits, for 24 hours, until the person
--     confirms it with a code sent to the NEW address, entered on the sign-in
--     page with that address. Until then nothing changes and the old address
--     keeps signing in. Once confirmed: the same account, now signing in with
--     the new address; signed out on every other device; the record's email
--     changed (the audit log keeps who, from what, to what, when); and a
--     notice to both the old address and the new.
--   · An admin cannot change their own email; another admin does, or Neuvto
--     for a company's first admin.
--
-- The code itself is the sign-in service's own: supabase/functions/email-change
-- asks it to send one to the new address and checks it, and only for a change
-- that is open here. That function holds the service key; no browser can open,
-- extend or complete a change except through the functions below.

-- ═══════════════════════════════════════════════════════ the waiting change

create table public.employee_email_changes (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  employee_id     uuid not null references public.employees(id) on delete cascade,
  -- The sign-in account whose address changes: the person's profile.
  user_id         uuid not null references public.profiles(id) on delete cascade,
  old_email       text not null,
  new_email       text not null
    check (new_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and new_email = lower(new_email)),
  requested_by    uuid references auth.users(id) on delete set null,
  requested_at    timestamptz not null default now(),
  expires_at      timestamptz not null,
  -- How many codes have been sent, and how many wrong ones entered: five of
  -- either and no more. A six-digit code is not guessed five times in a row.
  codes_sent      smallint not null default 0,
  wrong_codes     smallint not null default 0,
  confirmed_at    timestamptz,
  cancelled_at    timestamptz,
  cancel_reason   text check (cancel_reason in ('admin', 'replaced', 'wrong_codes')),
  constraint email_change_one_outcome check (confirmed_at is null or cancelled_at is null),
  constraint email_change_cancel_says_why check ((cancelled_at is null) = (cancel_reason is null))
);

-- One change waiting per person: a new one replaces it.
create unique index uq_email_change_open
  on public.employee_email_changes (employee_id)
  where confirmed_at is null and cancelled_at is null;
create index idx_email_change_new_email
  on public.employee_email_changes (lower(new_email))
  where confirmed_at is null and cancelled_at is null;

alter table public.employee_email_changes enable row level security;
-- Reached through the functions below only; no policy, no grant.
revoke all on public.employee_email_changes from anon, authenticated;

comment on table public.employee_email_changes is
  'D125: an admin''s change to a signed-in person''s work email, waiting for the person to confirm it.';

-- An address free for somebody to sign in with: no account, no member of any
-- company, no invitation or draft waiting, no other change waiting for it.
create or replace function public.employee_email_is_free_anywhere(_email text, _employee_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not exists (select 1 from auth.users u where lower(u.email) = _email)
     and not exists (select 1 from public.profiles p where lower(p.email) = _email and p.deleted_at is null)
     and not exists (select 1 from public.invitations i where lower(i.email) = _email
                      and i.deleted_at is null and i.revoked_at is null and i.accepted_at is null)
     and not exists (select 1 from public.employees e where lower(e.draft_email) = _email
                      and e.deleted_at is null and e.id <> _employee_id)
     and not exists (select 1 from public.employee_email_changes c where c.new_email = _email
                      and c.employee_id <> _employee_id and c.confirmed_at is null
                      and c.cancelled_at is null and c.expires_at > now())
$$;
revoke all on function public.employee_email_is_free_anywhere(text, uuid) from public, anon, authenticated;

-- ═══════════════════════════════════════════════════════ the admin's side

create or replace function public.employee_request_email_change(_employee_id uuid, _email text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(btrim(coalesce(_email, '')));
  v_e     public.employees%rowtype;
  v_p     public.profiles%rowtype;
  v_inv   public.invitations%rowtype;
  v_now   text;
  v_c     public.employee_email_changes%rowtype;
begin
  perform public.employee_require_admin(_employee_id);
  select * into v_e from public.employees where id = _employee_id and deleted_at is null;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_e.profile_id is not null and v_e.profile_id = (select auth.uid()) then
    raise exception 'OWN_EMAIL' using errcode = 'P0001';
  end if;
  if v_email = '' then
    raise exception 'FIELD_REQUIRED' using errcode = 'P0001', detail = 'New work email';
  end if;
  if v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'INVALID_VALUE' using errcode = 'P0001', detail = 'work_email_format';
  end if;

  select * into v_p from public.profiles where id = v_e.profile_id;
  select * into v_inv from public.invitations where id = v_e.invitation_id
     and accepted_at is null and revoked_at is null and deleted_at is null;
  v_now := lower(coalesce(v_p.email, v_inv.email, v_e.draft_email, ''));
  if v_email = v_now then
    raise exception 'SAME_EMAIL' using errcode = 'P0001';
  end if;
  if not public.employee_email_is_free_anywhere(v_email, _employee_id) then
    raise exception 'EMAIL_IN_USE' using errcode = 'P0001';
  end if;

  -- Not signed in yet: nothing to confirm, the address is the admin's to set.
  if v_e.profile_id is null then
    if v_inv.id is not null then
      perform public.employee_withdraw_invite(_employee_id);
      update public.employees set draft_email = v_email where id = _employee_id;
      perform public.employee_send_invite(_employee_id, v_inv.role);
      return jsonb_build_object('status', 'reinvited', 'email', v_email);
    end if;
    update public.employees set draft_email = v_email where id = _employee_id;
    return jsonb_build_object('status', 'draft', 'email', v_email);
  end if;

  -- Signed in: the change waits for the person, and replaces one waiting.
  update public.employee_email_changes
     set cancelled_at = now(), cancel_reason = 'replaced'
   where employee_id = _employee_id and confirmed_at is null and cancelled_at is null;
  insert into public.employee_email_changes
    (organization_id, employee_id, user_id, old_email, new_email, requested_by, expires_at)
  values
    (v_e.organization_id, _employee_id, v_e.profile_id, lower(v_p.email), v_email, (select auth.uid()),
     now() + interval '24 hours')
  returning * into v_c;
  return jsonb_build_object('status', 'pending', 'email', v_email, 'expiresAt', v_c.expires_at);
end $$;

comment on function public.employee_request_email_change(uuid, text) is
  'D125: an admin changes a person''s work email. Waits for the person''s code if they have signed in.';

create or replace function public.employee_cancel_email_change(_employee_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.employee_require_admin(_employee_id);
  update public.employee_email_changes
     set cancelled_at = now(), cancel_reason = 'admin'
   where employee_id = _employee_id and confirmed_at is null and cancelled_at is null;
  if not found then
    raise exception 'NO_EMAIL_CHANGE_WAITING' using errcode = 'P0001';
  end if;
end $$;

-- What the admin sees on the card: the change waiting, if any, and whether it
-- has lapsed (24 hours passed without the person confirming).
create or replace function public.employee_email_change_waiting(_employee_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_c public.employee_email_changes%rowtype;
begin
  perform public.employee_require_admin(_employee_id);
  select * into v_c from public.employee_email_changes
   where employee_id = _employee_id and confirmed_at is null and cancelled_at is null;
  if not found then
    return null;
  end if;
  return jsonb_build_object('newEmail', v_c.new_email, 'requestedAt', v_c.requested_at,
                            'expiresAt', v_c.expires_at, 'lapsed', v_c.expires_at <= now());
end $$;

grant execute on function public.employee_request_email_change(uuid, text) to authenticated;
grant execute on function public.employee_cancel_email_change(uuid) to authenticated;
grant execute on function public.employee_email_change_waiting(uuid) to authenticated;

-- ═══════════════════════════════════════════════════════ the sign-in side
-- For supabase/functions/email-change alone, which holds the service key.

-- The change open for this address: not confirmed, not cancelled, not lapsed.
create or replace function public.email_change_open(_email text)
returns table (id uuid, user_id uuid, new_email text, codes_sent smallint)
language sql
stable
security definer
set search_path = public
as $$
  select c.id, c.user_id, c.new_email, c.codes_sent
    from public.employee_email_changes c
   where c.new_email = lower(btrim(coalesce(_email, '')))
     and c.confirmed_at is null and c.cancelled_at is null and c.expires_at > now()
   limit 1
$$;

-- A code is going out: five per change, no more.
create or replace function public.email_change_code_sent(_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.employee_email_changes set codes_sent = codes_sent + 1
   where id = _id and codes_sent < 5 and confirmed_at is null and cancelled_at is null;
  return found;
end $$;

-- A wrong code: the fifth cancels the change, and the admin starts again.
create or replace function public.email_change_wrong_code(_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wrong smallint;
begin
  update public.employee_email_changes set wrong_codes = wrong_codes + 1
   where id = _id and confirmed_at is null and cancelled_at is null
   returning wrong_codes into v_wrong;
  if v_wrong >= 5 then
    update public.employee_email_changes set cancelled_at = now(), cancel_reason = 'wrong_codes'
     where id = _id;
    return false;
  end if;
  return true;
end $$;

-- The code was right and the sign-in service now has the new address on the
-- account (_account_email, as it reported it): the record follows, the change
-- is done, and both addresses are told.
create or replace function public.email_change_confirmed(_id uuid, _account_email text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c     public.employee_email_changes%rowtype;
  v_name  text;
  v_by    text;
  v_load  jsonb;
begin
  select * into v_c from public.employee_email_changes
   where id = _id and confirmed_at is null and cancelled_at is null
   for update;
  if not found then
    raise exception 'NO_EMAIL_CHANGE_WAITING' using errcode = 'P0001';
  end if;
  if lower(btrim(coalesce(_account_email, ''))) <> v_c.new_email then
    raise exception 'ACCOUNT_EMAIL_MISMATCH' using errcode = 'P0001';
  end if;

  -- The record's email, which the card, the directory and every invitation
  -- naming this person as a manager read. The audit log records the change,
  -- in the name of the admin who asked for it: this runs as the server, and
  -- the audit log takes its actor from the session (for this transaction only).
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_c.requested_by, 'role', 'service_role')::text, true);
  update public.profiles set email = v_c.new_email where id = v_c.user_id
  returning full_name into v_name;
  update public.invitations set manager_email = v_c.new_email
   where lower(manager_email) = v_c.old_email
     and accepted_at is null and revoked_at is null and deleted_at is null;
  update public.employee_email_changes set confirmed_at = now() where id = _id;

  select full_name into v_by from public.profiles where id = v_c.requested_by;
  v_load := jsonb_build_object(
    'person_name', coalesce(v_name, ''),
    'old_email', v_c.old_email,
    'new_email', v_c.new_email,
    'changed_by', coalesce(v_by, 'your administrator'),
    'changed_on', to_char(now() at time zone 'Asia/Kolkata', 'DD Mon YYYY, HH24:MI'));
  perform public.notify_address('employee.sign_in_email_changed', v_c.organization_id,
                                v_c.old_email, v_name, v_load);
  perform public.notify_address('employee.sign_in_email_changed', v_c.organization_id,
                                v_c.new_email, v_name, v_load);
  return jsonb_build_object('newEmail', v_c.new_email);
end $$;

-- The safety net. The sign-in service moves the account to the new address the
-- moment the code is right; the function then completes the change here. If
-- it dies in between, the account signs in with the new address and the
-- record still holds the old one. So after every sign-in the app asks this:
-- a change waiting for the address the caller's token carries (which only the
-- sign-in service can issue) is completed now, whatever happened to it since.
-- The app then signs out every other session.
create or replace function public.email_change_finish()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_c     public.employee_email_changes%rowtype;
begin
  if (select auth.uid()) is null or v_email = '' then
    return null;
  end if;
  select * into v_c from public.employee_email_changes
   where user_id = (select auth.uid()) and new_email = v_email and confirmed_at is null
   order by requested_at desc limit 1;
  if not found then
    return null;
  end if;
  -- The account moved, cancelled or lapsed here or not: the record follows it.
  update public.employee_email_changes set cancelled_at = null, cancel_reason = null
   where id = v_c.id;
  return public.email_change_confirmed(v_c.id, v_email) || jsonb_build_object('finished', true);
end $$;

revoke all on function public.email_change_finish() from public, anon;
grant execute on function public.email_change_finish() to authenticated;

revoke all on function public.email_change_open(text) from public, anon, authenticated;
revoke all on function public.email_change_code_sent(uuid) from public, anon, authenticated;
revoke all on function public.email_change_wrong_code(uuid) from public, anon, authenticated;
revoke all on function public.email_change_confirmed(uuid, text) from public, anon, authenticated;
revoke all on function public.employee_request_email_change(uuid, text) from public, anon;
revoke all on function public.employee_cancel_email_change(uuid) from public, anon;
revoke all on function public.employee_email_change_waiting(uuid) from public, anon;
grant execute on function public.email_change_open(text) to service_role;
grant execute on function public.email_change_code_sent(uuid) to service_role;
grant execute on function public.email_change_wrong_code(uuid) to service_role;
grant execute on function public.email_change_confirmed(uuid, text) to service_role;

-- ═══════════════════════════════════════════════════════ the notice, to both

insert into public.notification_templates
  (organization_id, event_key, channel, subject_template, body_template)
select null::uuid, 'employee.sign_in_email_changed', 'email'::public.notification_channel,
       'Your Neuvto sign-in email was changed',
       '<p>The Neuvto sign-in email for <strong>{{ person_name }}</strong> was changed from '
       '{{ old_email }} to {{ new_email }} on {{ changed_on }}, by {{ changed_by }}, and confirmed '
       'with a code sent to the new address.</p>'
       '<p>From now on, sign in with {{ new_email }}. Every device that was signed in has been signed out.</p>'
       '<p>If you did not expect this, tell your administrator straight away.</p>'
 where not exists (
   select 1 from public.notification_templates t
    where t.organization_id is null and t.event_key = 'employee.sign_in_email_changed'
      and t.channel = 'email' and t.deleted_at is null);

-- ═══════════════════════════════════════════════════════ on the card
-- Whether the one looking may change this person's work email (an admin, not
-- for their own, and not for a draft, whose email the draft editor sets), and
-- the change waiting, if any: admins only.

do $$
declare
  v_def text := pg_get_functiondef('public.employee_card(uuid)'::regprocedure);
  v_anchor text := $q$    'canEditDraft',  admin_ and v_p.id is null and v_inv.id is null and v_e.draft_full_name is not null
  ));$q$;
begin
  if position(v_anchor in v_def) = 0 then
    raise exception 'employee_card no longer reads as expected; restate it here';
  end if;
  execute replace(v_def, v_anchor, $q$    'canEditDraft',  admin_ and v_p.id is null and v_inv.id is null and v_e.draft_full_name is not null,
    -- D125: the admin is the person's identity: their work email is changed
    -- here, by an admin, and never by the admin for their own.
    'canChangeEmail', admin_ and not self_
                      and (v_p.id is not null
                           or (v_inv.id is not null and v_inv.accepted_at is null and v_inv.revoked_at is null)),
    'emailChange', case when admin_ then (
      select jsonb_build_object('newEmail', c.new_email, 'expiresAt', c.expires_at,
                                'lapsed', c.expires_at <= now())
        from public.employee_email_changes c
       where c.employee_id = v_e.id and c.confirmed_at is null and c.cancelled_at is null) end
  ));$q$);
end $$;
