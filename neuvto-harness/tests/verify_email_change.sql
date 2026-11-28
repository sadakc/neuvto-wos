-- NEUVTO WOS — an admin changes a person's work email (D125)
--
-- Raises on the first violation. Silence means pass. Rolled back.
--
-- PHASE-AWARE: exits quietly if employee_request_email_change does not exist yet.
--
--   who        an Employee Admin or Super Admin of the person's company; not the
--              person, not a manager, not another company's admin, and never
--              an admin for their own email;
--   what       a real address, not the present one, and one nobody else signs
--              in with, is a member, is invited or drafted as, or is waiting for;
--   not yet    a draft's email is corrected; an invitation waiting is withdrawn
--   signed in  and sent again to the new address;
--   signed in  the change waits 24 hours for the person's code, and replaces
--              one waiting; cancelled by an admin; lapsed after 24 hours;
--   the code   five sent and five wrong per change, the fifth wrong cancelling
--              it; confirmed only for the account's new address, and then the
--              record's email follows, in the admin's name, invitations naming
--              the person as manager follow, and both addresses are told;
--   reach      the sign-in side is the email-change function's alone: no
--              browser, signed in or not, can open, extend or complete one.
--
-- The sign-in service's own part (the code sent to the new address, the
-- account moved, every other session signed out) is proved against the real
-- service in e2e/devices/flows.spec.ts.

begin;

create or replace function pg_temp.ec_as(_uid uuid) returns void as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', _uid::text, 'role', 'authenticated')::text, true);
end $$ language plpgsql;

create or replace function pg_temp.ec_root() returns void as $$
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', '', true);
end $$ language plpgsql;

create or replace function pg_temp.ec_service() returns void as $$
begin
  perform set_config('role', 'service_role', true);
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
end $$ language plpgsql;

-- Signed in as somebody whose token carries this address (the sign-in service's word).
create or replace function pg_temp.ec_as_email(_uid uuid, _email text) returns void as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', _uid::text, 'role', 'authenticated', 'email', _email)::text, true);
end $$ language plpgsql;

create or replace function pg_temp.ec_refused(_label text, _uid uuid, _sql text, _needle text)
returns void as $$
declare v_msg text;
begin
  if _uid is null then perform set_config('role', 'anon', true);
  else perform pg_temp.ec_as(_uid);
  end if;
  begin
    execute _sql;
  exception when others then
    v_msg := sqlerrm;
  end;
  perform pg_temp.ec_root();
  if v_msg is null then
    raise exception 'EMAIL CHANGE FAIL: % — it was allowed', _label;
  end if;
  if v_msg not ilike '%' || _needle || '%' then
    raise exception 'EMAIL CHANGE FAIL: % — refused for the wrong reason: %', _label, v_msg;
  end if;
  raise notice 'ok: %', _label;
end $$ language plpgsql;

create or replace function pg_temp.ec_json(_uid uuid, _sql text) returns jsonb as $$
declare v jsonb;
begin
  perform pg_temp.ec_as(_uid);
  execute _sql into v;
  perform pg_temp.ec_root();
  return v;
exception when others then
  perform pg_temp.ec_root();
  raise exception 'EMAIL CHANGE FAIL: refused: % — %', _sql, sqlerrm;
end $$ language plpgsql;

create or replace function pg_temp.ec_check(_label text, _got text, _want text) returns void as $$
begin
  if _got is distinct from _want then
    raise exception 'EMAIL CHANGE FAIL: % — got %, wanted %', _label, _got, _want;
  end if;
  raise notice 'ok: %', _label;
end $$ language plpgsql;

do $$
declare
  acme   uuid := '00000000-0000-0000-0000-0000000000a0';
  alice  uuid := '00000000-0000-0000-0000-00000000a001';  -- Super Admin
  hema   uuid := '00000000-0000-0000-0000-00000000a002';  -- Employee Admin
  mark   uuid := '00000000-0000-0000-0000-00000000a004';  -- a manager
  ravi   uuid := '00000000-0000-0000-0000-00000000a005';
  bob    uuid := '00000000-0000-0000-0000-00000000b001';  -- another company's admin
  e_ravi uuid;
  e_hema uuid;
  d      uuid;
  inv1   uuid;
  r      jsonb;
  chg    uuid;
  ravi_email text;
  ok     boolean;
  i      integer;
begin
  if to_regprocedure('public.employee_request_email_change(uuid,text)') is null then
    raise notice 'skip: no email changes yet';
    return;
  end if;
  insert into public.organization_modules (organization_id, module_key, enabled, enabled_at)
  values (acme, 'employee', true, now()), ('00000000-0000-0000-0000-0000000000b0', 'employee', true, now())
  on conflict (organization_id, module_key) do update set enabled = true, deleted_at = null;
  select id into e_ravi from public.employees where profile_id = ravi;
  select id into e_hema from public.employees where profile_id = hema;
  select lower(email) into ravi_email from public.profiles where id = ravi;

  -- ── who
  perform pg_temp.ec_refused('the person cannot change their own work email', ravi,
    format($q$select public.employee_request_email_change(%L, 'ravi.new@acme.test')$q$, e_ravi), 'FORBIDDEN');
  perform pg_temp.ec_refused('nor their manager', mark,
    format($q$select public.employee_request_email_change(%L, 'ravi.new@acme.test')$q$, e_ravi), 'FORBIDDEN');
  -- Not even told the record is there.
  perform pg_temp.ec_refused('nor another company''s admin', bob,
    format($q$select public.employee_request_email_change(%L, 'ravi.new@acme.test')$q$, e_ravi), 'NOT_FOUND');
  perform pg_temp.ec_refused('nor anybody signed out', null,
    format($q$select public.employee_request_email_change(%L, 'ravi.new@acme.test')$q$, e_ravi), 'permission denied');
  perform pg_temp.ec_refused('an admin cannot change their own', hema,
    format($q$select public.employee_request_email_change(%L, 'hema.new@acme.test')$q$, e_hema), 'OWN_EMAIL');

  -- ── what
  perform pg_temp.ec_refused('an empty address is required', hema,
    format($q$select public.employee_request_email_change(%L, '  ')$q$, e_ravi), 'FIELD_REQUIRED');
  perform pg_temp.ec_refused('an address that is not one', hema,
    format($q$select public.employee_request_email_change(%L, 'ravi.acme.test')$q$, e_ravi), 'INVALID_VALUE');
  perform pg_temp.ec_refused('the address they have already', hema,
    format($q$select public.employee_request_email_change(%L, %L)$q$, e_ravi, upper(ravi_email)), 'SAME_EMAIL');
  perform pg_temp.ec_refused('an address another member signs in with', hema,
    format($q$select public.employee_request_email_change(%L, 'Priya.Emp@acme.test')$q$, e_ravi), 'EMAIL_IN_USE');
  perform pg_temp.ec_refused('even in another company', hema,
    format($q$select public.employee_request_email_change(%L, %L)$q$,
      e_ravi, (select email from public.profiles where id = bob)), 'EMAIL_IN_USE');

  -- ── not yet signed in: a draft, then an invitation
  d := (pg_temp.ec_json(hema, $q$select to_jsonb(public.employee_create_draft(jsonb_build_object(
    'fullName','Kiran Das','email','kiran.das@acme.test','joinedDate','2026-12-01')))$q$) #>> '{}')::uuid;
  perform pg_temp.ec_refused('an address a draft holds', hema,
    format($q$select public.employee_request_email_change(%L, 'kiran.das@acme.test')$q$, e_ravi), 'EMAIL_IN_USE');
  r := pg_temp.ec_json(hema, format($q$select public.employee_request_email_change(%L, 'Kiran.D@acme.test')$q$, d));
  perform pg_temp.ec_check('a draft''s email is simply corrected', r ->> 'status', 'draft');
  perform pg_temp.ec_check('and stored in small letters',
    (select draft_email from public.employees where id = d), 'kiran.d@acme.test');

  perform pg_temp.ec_as(hema);
  perform public.employee_send_invite(d, 'employee');
  perform pg_temp.ec_root();
  select invitation_id into inv1 from public.employees where id = d;
  r := pg_temp.ec_json(hema, format($q$select public.employee_request_email_change(%L, 'kiran@acme.test')$q$, d));
  perform pg_temp.ec_check('an invitation waiting is sent again', r ->> 'status', 'reinvited');
  perform pg_temp.ec_check('the first link is dead',
    ((select revoked_at from public.invitations where id = inv1) is not null)::text, 'true');
  perform pg_temp.ec_check('and the new one goes to the new address',
    (select i.email from public.employees e join public.invitations i on i.id = e.invitation_id where e.id = d),
    'kiran@acme.test');
  perform pg_temp.ec_check('nothing waits for somebody not yet signed in',
    (select count(*)::text from public.employee_email_changes where employee_id = d), '0');

  -- ── signed in: the change waits for the person
  r := pg_temp.ec_json(hema, format($q$select public.employee_request_email_change(%L, ' Ravi.New@Acme.test ')$q$, e_ravi));
  perform pg_temp.ec_check('a signed-in person''s change waits', r ->> 'status', 'pending');
  perform pg_temp.ec_check('nothing about them changes yet',
    (select lower(email) from public.profiles where id = ravi), ravi_email);
  perform pg_temp.ec_check('it lapses in 24 hours',
    (select extract(epoch from expires_at - requested_at)::text from public.employee_email_changes
      where employee_id = e_ravi and cancelled_at is null), '86400.000000');
  perform pg_temp.ec_check('the admin sees it waiting',
    pg_temp.ec_json(hema, format($q$select public.employee_email_change_waiting(%L)$q$, e_ravi)) ->> 'newEmail',
    'ravi.new@acme.test');
  perform pg_temp.ec_refused('the person does not', ravi,
    format($q$select public.employee_email_change_waiting(%L)$q$, e_ravi), 'FORBIDDEN');
  perform pg_temp.ec_refused('nobody else can ask for the address it waits for', hema,
    format($q$select public.employee_request_email_change(%L, 'ravi.new@acme.test')$q$, d), 'EMAIL_IN_USE');

  -- The card offers it where it works, and shows the change waiting to admins.
  perform pg_temp.ec_check('the card offers an admin the change',
    pg_temp.ec_json(hema, format($q$select public.employee_card(%L)$q$, e_ravi)) #>> '{capabilities,canChangeEmail}', 'true');
  perform pg_temp.ec_check('and shows it waiting',
    pg_temp.ec_json(hema, format($q$select public.employee_card(%L)$q$, e_ravi)) #>> '{capabilities,emailChange,newEmail}',
    'ravi.new@acme.test');
  perform pg_temp.ec_check('not to the person, who is not offered it either',
    coalesce(pg_temp.ec_json(ravi, format($q$select public.employee_card(%L)$q$, e_ravi)) #>> '{capabilities,emailChange}', 'none')
      || '/' || (pg_temp.ec_json(ravi, format($q$select public.employee_card(%L)$q$, e_ravi)) #>> '{capabilities,canChangeEmail}'),
    'none/false');
  perform pg_temp.ec_check('nor the admin, on their own card',
    pg_temp.ec_json(hema, format($q$select public.employee_card(%L)$q$, e_hema)) #>> '{capabilities,canChangeEmail}', 'false');
  perform pg_temp.ec_check('it is offered for an invitation waiting',
    pg_temp.ec_json(hema, format($q$select public.employee_card(%L)$q$, d)) #>> '{capabilities,canChangeEmail}', 'true');

  r := pg_temp.ec_json(alice, format($q$select public.employee_request_email_change(%L, 'ravi.k@acme.test')$q$, e_ravi));
  perform pg_temp.ec_check('a Super Admin may too, and a new change replaces the one waiting',
    (select string_agg(new_email || ':' || coalesce(cancel_reason, 'open'), ',' order by requested_at)
       from public.employee_email_changes where employee_id = e_ravi),
    'ravi.new@acme.test:replaced,ravi.k@acme.test:open');

  perform pg_temp.ec_as(hema);
  perform public.employee_cancel_email_change(e_ravi);
  perform pg_temp.ec_root();
  perform pg_temp.ec_check('an admin cancels it',
    (select cancel_reason from public.employee_email_changes where new_email = 'ravi.k@acme.test'), 'admin');
  perform pg_temp.ec_refused('and there is then nothing to cancel', hema,
    format($q$select public.employee_cancel_email_change(%L)$q$, e_ravi), 'NO_EMAIL_CHANGE_WAITING');

  -- ── the sign-in side: open, sent, wrong, confirmed
  perform pg_temp.ec_json(hema, format($q$select public.employee_request_email_change(%L, 'ravi.r@acme.test')$q$, e_ravi));
  select id into chg from public.employee_email_changes where new_email = 'ravi.r@acme.test';
  perform pg_temp.ec_check('the change is open for its new address only, in any case',
    (select count(*)::text from public.email_change_open('RAVI.R@acme.test')), '1');
  perform pg_temp.ec_check('and for no other',
    (select count(*)::text from public.email_change_open(ravi_email)), '0');

  update public.employee_email_changes set expires_at = now() - interval '1 second' where id = chg;
  perform pg_temp.ec_check('a lapsed change is not open',
    (select count(*)::text from public.email_change_open('ravi.r@acme.test')), '0');
  perform pg_temp.ec_check('and the admin sees it lapsed',
    pg_temp.ec_json(hema, format($q$select public.employee_email_change_waiting(%L)$q$, e_ravi)) ->> 'lapsed', 'true');
  update public.employee_email_changes set expires_at = now() + interval '1 hour' where id = chg;

  for i in 1 .. 5 loop
    if not public.email_change_code_sent(chg) then
      raise exception 'EMAIL CHANGE FAIL: code % of 5 was refused', i;
    end if;
  end loop;
  perform pg_temp.ec_check('five codes are sent, and no sixth', public.email_change_code_sent(chg)::text, 'false');

  for i in 1 .. 4 loop
    if not public.email_change_wrong_code(chg) then
      raise exception 'EMAIL CHANGE FAIL: wrong code % of 5 cancelled the change', i;
    end if;
  end loop;
  perform pg_temp.ec_check('the fifth wrong code cancels the change', public.email_change_wrong_code(chg)::text, 'false');
  perform pg_temp.ec_check('for that reason',
    (select cancel_reason from public.employee_email_changes where id = chg), 'wrong_codes');
  perform pg_temp.ec_check('and it is no longer open',
    (select count(*)::text from public.email_change_open('ravi.r@acme.test')), '0');

  perform pg_temp.ec_json(hema, format($q$select public.employee_request_email_change(%L, 'ravi.s@acme.test')$q$, e_ravi));
  select id into chg from public.employee_email_changes where new_email = 'ravi.s@acme.test';
  -- Ravi manages somebody invited, by email.
  update public.invitations set manager_email = ravi_email where id = (select invitation_id from public.employees where id = d);
  begin
    perform public.email_change_confirmed(chg, ravi_email);
    raise exception 'EMAIL CHANGE FAIL: confirmed for an account still on the old address';
  exception when others then
    if sqlerrm not like '%ACCOUNT_EMAIL_MISMATCH%' then raise; end if;
  end;
  raise notice 'ok: not confirmed unless the account is on the new address';

  delete from public.notifications where event_key = 'employee.sign_in_email_changed';
  perform pg_temp.ec_service();
  r := public.email_change_confirmed(chg, 'Ravi.S@acme.test');
  perform pg_temp.ec_root();
  perform pg_temp.ec_check('confirmed, the record''s email follows',
    (select email from public.profiles where id = ravi), 'ravi.s@acme.test');
  perform pg_temp.ec_check('in the name of the admin who asked',
    (select (actor_id = hema)::text from public.audit_logs
      where entity_id = ravi and entity_type = 'profiles' and after ->> 'email' = 'ravi.s@acme.test'
      order by created_at desc limit 1), 'true');
  perform pg_temp.ec_check('an invitation naming them as manager follows',
    (select i.manager_email from public.employees e join public.invitations i on i.id = e.invitation_id where e.id = d),
    'ravi.s@acme.test');
  perform pg_temp.ec_check('both addresses are told',
    (select string_agg(recipient_email, ',' order by recipient_email) from public.notifications
      where event_key = 'employee.sign_in_email_changed'),
    ravi_email || ',ravi.s@acme.test');
  perform pg_temp.ec_check('in words that say what happened',
    ((select body from public.notifications where event_key = 'employee.sign_in_email_changed' limit 1)
       ~ ('from ' || ravi_email || ' to ravi.s@acme.test'))::text, 'true');
  perform pg_temp.ec_check('the change is done, and not done twice',
    (select (confirmed_at is not null)::text from public.employee_email_changes where id = chg), 'true');
  begin
    perform public.email_change_confirmed(chg, 'ravi.s@acme.test');
    raise exception 'EMAIL CHANGE FAIL: confirmed twice';
  exception when others then
    if sqlerrm not like '%NO_EMAIL_CHANGE_WAITING%' then raise; end if;
  end;
  raise notice 'ok: a confirmed change cannot be confirmed again';

  -- ── the safety net: the account moved but the function did not finish
  perform pg_temp.ec_json(hema, format($q$select public.employee_request_email_change(%L, 'ravi.t@acme.test')$q$, e_ravi));
  select id into chg from public.employee_email_changes where new_email = 'ravi.t@acme.test';
  perform pg_temp.ec_as_email(ravi, 'ravi.s@acme.test');
  r := public.email_change_finish();
  perform pg_temp.ec_root();
  perform pg_temp.ec_check('nothing is finished while the token carries the old address', coalesce(r::text, 'null'), 'null');
  perform pg_temp.ec_as_email(mark, 'ravi.t@acme.test');
  r := public.email_change_finish();
  perform pg_temp.ec_root();
  perform pg_temp.ec_check('nor for somebody else carrying it', coalesce(r::text, 'null'), 'null');
  -- Cancelled meanwhile, but the sign-in service had already moved the account.
  perform pg_temp.ec_as(hema);
  perform public.employee_cancel_email_change(e_ravi);
  perform pg_temp.ec_root();
  perform pg_temp.ec_as_email(ravi, 'RAVI.T@acme.test');
  r := public.email_change_finish();
  perform pg_temp.ec_root();
  perform pg_temp.ec_check('the token carries the new address: the change is finished',
    r ->> 'finished', 'true');
  perform pg_temp.ec_check('and the record follows the account, cancelled or not',
    (select email from public.profiles where id = ravi), 'ravi.t@acme.test');
  perform pg_temp.ec_check('the change is done',
    (select (confirmed_at is not null and cancelled_at is null)::text from public.employee_email_changes where id = chg),
    'true');
  perform pg_temp.ec_as_email(ravi, 'ravi.t@acme.test');
  r := public.email_change_finish();
  perform pg_temp.ec_root();
  perform pg_temp.ec_check('and not finished twice', coalesce(r::text, 'null'), 'null');
  perform pg_temp.ec_refused('nobody signed out finishes anything', null,
    $q$select public.email_change_finish()$q$, 'permission denied');

  -- ── reach: the sign-in side is the email-change function's alone
  perform pg_temp.ec_refused('a browser cannot look a change up', ravi,
    $q$select * from public.email_change_open('ravi.s@acme.test')$q$, 'permission denied');
  perform pg_temp.ec_refused('nor count a code sent', hema,
    format($q$select public.email_change_code_sent(%L)$q$, chg), 'permission denied');
  perform pg_temp.ec_refused('nor forgive a wrong one', ravi,
    format($q$select public.email_change_wrong_code(%L)$q$, chg), 'permission denied');
  perform pg_temp.ec_refused('nor confirm one', ravi,
    format($q$select public.email_change_confirmed(%L, 'x@acme.test')$q$, chg), 'permission denied');
  perform pg_temp.ec_refused('nor signed out', null,
    $q$select * from public.email_change_open('ravi.s@acme.test')$q$, 'permission denied');
  perform pg_temp.ec_refused('nor read the waiting changes', hema,
    $q$select * from public.employee_email_changes$q$, 'permission denied');
end $$;

rollback;
