-- Sada, 28 Nov 2026 (D125): a mobile number is an Indian mobile, ten digits,
-- and nothing else. "I'm not willing to take this module outside of India, so
-- let us stick to a 10-digit mobile number and Indian mobile numbers only."
--
--   1 · public.valid_phone takes the ten digits opening 6, 7, 8 or 9: no +91,
--       no other country, no spaces. The screen's boxes stop at ten and say
--       what is wrong, as before; this is the same rule on the server.
--   2 · One shape stored everywhere. The numbers already held as +91 98765
--       43210, 09876543210, 98765-43210 and the like become 9876543210, so a
--       number is the same string wherever it is shown, searched or matched
--       (profiles.phone_normalized carries a uniqueness rule). A number that is
--       not an Indian mobile is left as it is: the rule fires only on what a
--       save changes, so it is refused the day somebody edits it, not today.
--   3 · A spreadsheet import takes the same forms and stores the ten digits:
--       a master sheet is typed by many hands, and +91 in a cell is not a
--       mistake worth refusing a person over.

-- ═══════════════════════════════════════════════════════ 1 · the rule

create or replace function public.valid_phone(_p text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select _p is null or btrim(_p) ~ '^[6-9][0-9]{9}$'
$$;

comment on function public.valid_phone(text) is
  'D125: an Indian mobile, the ten digits opening 6 to 9, and nothing else.';

-- The ten digits of an Indian mobile however it was typed (+91, 91, a leading
-- 0, spaces, dashes, brackets, dots), or the value untouched when it is not
-- one, so that valid_phone then refuses it with its own message.
create or replace function public.indian_mobile(_p text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when _p is null or btrim(_p) = '' then null
    when regexp_replace(btrim(_p), '[[:space:]().-]', '', 'g') ~ '^(\+?91|0)?[6-9][0-9]{9}$'
      then right(regexp_replace(btrim(_p), '[[:space:]().-]', '', 'g'), 10)
    else _p
  end
$$;

comment on function public.indian_mobile(text) is
  'D125: the ten digits of an Indian mobile however typed, or the value untouched when it is not one.';

-- ═══════════════════════════════════════════════════════ 2 · one shape stored

-- Row by row, so that two spellings of one number in one organisation (which
-- the uniqueness rule would refuse as the same number) leave the second as it
-- was rather than stopping the migration. Triggers stay on: the audit log
-- records each change, and each new value passes the rule above.
do $$
declare
  r record;
  n integer := 0;
begin
  for r in select id, phone from public.profiles
            where phone is not null and public.indian_mobile(phone) is distinct from phone loop
    begin
      update public.profiles set phone = public.indian_mobile(r.phone) where id = r.id;
      n := n + 1;
    exception when unique_violation then
      raise notice 'profile %: % left as it is, its ten digits are another person''s', r.id, r.phone;
    end;
  end loop;
  for r in select id, phone from public.invitations
            where phone is not null and public.indian_mobile(phone) is distinct from phone loop
    begin
      update public.invitations set phone = public.indian_mobile(r.phone) where id = r.id;
      n := n + 1;
    exception when unique_violation then
      raise notice 'invitation %: % left as it is, its ten digits are another invitation''s', r.id, r.phone;
    end;
  end loop;
  for r in select id from public.employees
            where public.indian_mobile(draft_phone) is distinct from draft_phone
               or public.indian_mobile(alternate_mobile) is distinct from alternate_mobile
               or public.indian_mobile(emergency_contact_phone) is distinct from emergency_contact_phone loop
    begin
      update public.employees set
        draft_phone             = public.indian_mobile(draft_phone),
        alternate_mobile        = public.indian_mobile(alternate_mobile),
        emergency_contact_phone = public.indian_mobile(emergency_contact_phone)
       where id = r.id;
      n := n + 1;
    exception when others then
      -- A record the save rules refuse for some other reason keeps its numbers
      -- as they were; it is said here, not silently.
      raise notice 'employee %: numbers left as they were (%)', r.id, sqlerrm;
    end;
  end loop;
  raise notice 'D125: % records'' numbers stored as ten digits', n;
end $$;

-- ═══════════════════════════════════════════════════════ 3 · the import

do $$
declare
  v_def text := pg_get_functiondef('public.employee_import_master(jsonb,boolean,boolean)'::regprocedure);
  v_mobile text := $q$'phone', nullif(btrim(coalesce(r ->> 'mobile', '')), ''),$q$;
  v_pick text := $q$          if v_ref is not null then x := x || jsonb_build_object('designationId', v_ref); end if;$q$;
begin
  if position(v_mobile in v_def) = 0 or position(v_pick in v_def) = 0 then
    raise exception 'employee_import_master no longer reads as expected; restate it here';
  end if;
  v_def := replace(v_def, v_mobile, $q$'phone', public.indian_mobile(r ->> 'mobile'),$q$);
  execute replace(v_def, v_pick, $q$          -- D125: a sheet's +91 98450 00001 is stored as 9845000001.
          foreach t in array array['alternateMobile', 'emergencyContactPhone'] loop
            if x ? t then
              x := x || jsonb_build_object(t, public.indian_mobile(x ->> t));
            end if;
          end loop;
$q$ || v_pick);
end $$;
