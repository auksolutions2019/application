-- 0008d: exports (Excel, CSV, SQL). Safe to run twice.
-- export_sheets (now in 0008f): readable tables for Excel and CSV, only what the caller's role may see
--   (co-admin: no costs, profit, supplier money, debts, lot or shop expenses; staff: nothing).
-- export_dump: every business row as SQL values, for a restorable .sql file (admin only).
-- Every export is written to Activity.

create or replace function private.in_range(d date, p_from date, p_to date) returns boolean
language sql immutable set search_path = '' as $$ select (p_from is null or d >= p_from) and (p_to is null or d <= p_to) $$;

-- Column list [["Header","type"],…] → [{"h","t"}]. Types: s text, i whole number, m money (₹), d date, t date and time.
create or replace function private.xcols(p jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('h', e ->> 0, 't', e ->> 1) order by n), '[]') from jsonb_array_elements(p) with ordinality as x(e, n)
$$;
create or replace function private.xsheet(p_name text, p_total boolean, p_cols jsonb, p_rows jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_array(jsonb_build_object('name', p_name, 'total', p_total, 'cols', private.xcols(p_cols), 'rows', coalesce(p_rows, '[]'::jsonb)))
$$;
-- Optional columns: the value only when the condition holds, otherwise nothing
create or replace function private.xif(p_on boolean, p jsonb) returns jsonb
language sql immutable set search_path = '' as $$ select case when p_on then p else '[]'::jsonb end $$;

create or replace function private.dump_tables() returns text[] language sql immutable as $$
  select array(select 'public.' || x from unnest(private.backup_tables()) x where x <> 'notification_reads') || array['private.deletions']
$$;

create or replace function public.export_dump()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare t text; sch text; tb text; cols text; vals text; v jsonb; out jsonb := '[]';
        users text[] := array['created_by','updated_by','deleted_by','voided_by','entered_by','given_by','received_by','advance_decided_by','actor_id','restored_by'];
begin
  perform private.require_admin();
  foreach t in array private.dump_tables() loop
    sch := split_part(t, '.', 1); tb := split_part(t, '.', 2);
    select string_agg(quote_ident(c.column_name), ', ' order by c.ordinal_position),
           string_agg(case when c.column_name = any (users) then '''NULL''' else format('quote_nullable(x.%I::text)', c.column_name) end,
                      ' || '', '' || ' order by c.ordinal_position)
      into cols, vals
    from information_schema.columns c
    where c.table_schema = sch and c.table_name = tb and c.is_generated = 'NEVER' and c.is_identity = 'NO';
    execute format('select coalesce(jsonb_agg(''('' || %s || '')'' order by %s), ''[]'') from %I.%I x', vals,
                   case when tb = 'activity_log' then 'x.id' when tb = 'deletions' then 'x.deleted_at' else 'x.created_at, x.ctid' end, sch, tb) into v;
    out := out || jsonb_build_array(jsonb_build_object('table', t, 'cols', cols, 'rows', v));
  end loop;
  perform private.log('export', 'export', 'sql', 'Exported a SQL backup (all data)');
  return jsonb_build_object('exported_at', now(), 'tables', out);
end $$;
