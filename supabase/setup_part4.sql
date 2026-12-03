-- =====================================================================
-- First Choice Laptops, Stock Manager: database setup, PART 4 OF 4
-- Generated from supabase/migrations by tools/build-setup.mjs. Do not edit by hand.
-- The same SQL as setup_all.sql, split because the SQL Editor may refuse one big query.
-- Run the parts in order (1, 2, 3), each in a new query. All are safe to run again.
-- The last result shows how many tables were made and how many have access rules on.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0008c_accessories_rpc.sql
-- ---------------------------------------------------------------------
-- 0008c: accessories (add, stock in, sell or give, adjust, delete) and notifications. Safe to run twice.
-- Who may do what: staff sell or give and see quantities; co-admin also adds stock, adjusts and edits (never sees cost);
-- admin everything, including costs, profit and delete.

-- Average cost of one unit (purchases with a cost entered). Admin only, used for profit.
create or replace function private.acc_avg_cost(p_acc uuid) returns numeric
language sql stable set search_path = '' as $$
  select round(sum(c.unit_cost * m.delta) / nullif(sum(m.delta), 0), 2)
  from public.accessory_moves m join public.accessory_move_costs c on c.move_id = m.id
  where m.accessory_id = p_acc and m.kind = 'in'
$$;
create or replace function private.acc_last_cost(p_acc uuid) returns numeric
language sql stable set search_path = '' as $$
  select c.unit_cost from public.accessory_moves m join public.accessory_move_costs c on c.move_id = m.id
  where m.accessory_id = p_acc and m.kind = 'in' order by m.created_at desc limit 1
$$;

create or replace function private.accessory_json(p_acc uuid, p_role text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', a.id, 'name', a.name, 'qty', private.acc_qty(a.id), 'alert_at', a.alert_at, 'price', a.price,
                            'low', private.acc_qty(a.id) <= a.alert_at)
  || case when p_role = 'admin' then jsonb_build_object('cost', private.acc_last_cost(a.id), 'avg_cost', private.acc_avg_cost(a.id)) else '{}'::jsonb end
  from public.accessories a where a.id = p_acc
$$;

create or replace function private.acc_lock(p_acc uuid) returns public.accessories
language plpgsql set search_path = '' as $$
declare a public.accessories;
begin
  select * into a from public.accessories where id = p_acc for update;
  if not found or a.deleted_at is not null then raise exception 'Accessory not found'; end if;
  return a;
end $$;

-- ---------- add / edit ----------
create or replace function public.add_accessory(p_name text, p_opening int default 0, p_alert int default 2,
  p_cost numeric default null, p_price numeric default null, p_client_ref uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_id uuid; v_move uuid; r text := private.require_manager();
begin
  v := private.idem_get(p_client_ref); if v is not null then return v; end if;
  if btrim(coalesce(p_name, '')) = '' then raise exception 'Enter the name'; end if;
  if coalesce(p_opening, 0) < 0 then raise exception 'Opening stock cannot be below 0'; end if;
  if exists (select 1 from public.accessories where lower(btrim(name)) = lower(btrim(p_name)) and deleted_at is null) then
    raise exception '% is already in the list. Tap it to add stock.', btrim(p_name);
  end if;
  insert into public.accessories (name, alert_at, price) values (btrim(p_name), greatest(coalesce(p_alert, 2), 0), p_price)
  returning id into v_id;
  if coalesce(p_opening, 0) > 0 then
    insert into public.accessory_moves (accessory_id, kind, delta, note) values (v_id, 'in', p_opening, 'Opening stock') returning id into v_move;
    if p_cost is not null then insert into public.accessory_move_costs (move_id, unit_cost) values (v_move, p_cost); end if;
  else
    perform private.acc_check_low(v_id, 'Added with no stock');
  end if;
  v := jsonb_build_object('id', v_id);
  return private.idem_put(p_client_ref, v);
end $$;

create or replace function public.save_accessory(p_id uuid, p_name text, p_alert int, p_price numeric default null)
returns void language plpgsql security definer set search_path = '' as $$
declare a public.accessories;
begin
  perform private.require_manager();
  a := private.acc_lock(p_id);
  if btrim(coalesce(p_name, '')) = '' then raise exception 'Enter the name'; end if;
  if exists (select 1 from public.accessories where lower(btrim(name)) = lower(btrim(p_name)) and deleted_at is null and id <> p_id) then
    raise exception '% is already in the list.', btrim(p_name);
  end if;
  update public.accessories set name = btrim(p_name), alert_at = greatest(coalesce(p_alert, a.alert_at), 0), price = p_price where id = p_id;
end $$;

-- ---------- movements ----------
-- New stock bought (admin, co-admin). Cost is optional; only the admin ever sees it.
create or replace function public.accessory_in(p_id uuid, p_qty int, p_cost_each numeric default null, p_supplier_id uuid default null,
  p_on date default null, p_method text default 'Cash', p_note text default '', p_client_ref uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_move uuid;
begin
  perform private.require_manager();
  v := private.idem_get(p_client_ref); if v is not null then return v; end if;
  perform private.acc_lock(p_id);
  if coalesce(p_qty, 0) < 1 then raise exception 'Enter how many'; end if;
  if p_cost_each is not null and p_cost_each < 0 then raise exception 'Check the cost'; end if;
  if coalesce(p_on, private.today()) > private.today() then raise exception 'The date cannot be in the future'; end if;
  insert into public.accessory_moves (accessory_id, kind, delta, method, supplier_id, note, moved_on)
  values (p_id, 'in', p_qty, case when p_cost_each is null then null else coalesce(p_method, 'Cash') end, p_supplier_id,
          left(btrim(coalesce(p_note, '')), 300), coalesce(p_on, private.today()))
  returning id into v_move;
  if p_cost_each is not null then insert into public.accessory_move_costs (move_id, unit_cost) values (v_move, p_cost_each); end if;
  v := jsonb_build_object('qty', private.acc_qty(p_id));
  return private.idem_put(p_client_ref, v);
end $$;

create or replace function private.acc_out(p_id uuid, p_qty int, p_price_each numeric, p_free boolean, p_method text,
  p_customer text, p_mobile text, p_note text, p_sale uuid) returns void
language plpgsql set search_path = '' as $$
declare a public.accessories; q int; v_amt numeric;
begin
  a := private.acc_lock(p_id);
  if coalesce(p_qty, 0) < 1 then raise exception 'Enter how many'; end if;
  q := private.acc_qty(p_id);
  if p_qty > q then raise exception 'Only % % left.', q, a.name; end if;
  v_amt := case when coalesce(p_free, false) then 0 else round(coalesce(p_price_each, a.price, 0) * p_qty, 2) end;
  if v_amt < 0 then raise exception 'Check the price'; end if;
  insert into public.accessory_moves (accessory_id, kind, delta, amount, free, method, sale_id, customer, mobile, note)
  values (p_id, 'out', -p_qty, v_amt, coalesce(p_free, false) or v_amt = 0, case when v_amt > 0 then coalesce(p_method, 'Cash') end,
          p_sale, btrim(coalesce(p_customer, '')), regexp_replace(coalesce(p_mobile, ''), '\D', '', 'g'), left(btrim(coalesce(p_note, '')), 300));
end $$;

-- Sell or give (everyone, staff included)
create or replace function public.accessory_out(p_id uuid, p_qty int, p_price_each numeric default null, p_free boolean default false,
  p_method text default 'Cash', p_customer text default '', p_mobile text default '', p_note text default '', p_client_ref uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  perform private.require_user();
  v := private.idem_get(p_client_ref); if v is not null then return v; end if;
  perform private.acc_out(p_id, p_qty, p_price_each, p_free, p_method, p_customer, p_mobile, p_note, null);
  v := jsonb_build_object('qty', private.acc_qty(p_id));
  return private.idem_put(p_client_ref, v);
end $$;

-- Accessories given with a laptop sale (single sale, or the bulk sale it belongs to).
-- p_items: [{"id": "...", "qty": 2, "price_each": 400}]. Free: no charge; otherwise the money is received now.
create or replace function public.give_accessories(p_sale_id uuid default null, p_bulk_group uuid default null, p_items jsonb default '[]',
  p_free boolean default true, p_method text default 'Cash', p_client_ref uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; s public.sales; x jsonb; v_inv text;
begin
  perform private.require_user();
  v := private.idem_get(p_client_ref); if v is not null then return v; end if;
  select * into s from public.sales where status = 'active'
    and (id = p_sale_id or (p_bulk_group is not null and bulk_group = p_bulk_group)) order by created_at limit 1;
  if not found then raise exception 'Sale not found'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Pick the accessories'; end if;
  v_inv := case when s.invoice_no is not null then 'INV-' || s.invoice_no else '' end;
  -- lock in a fixed order, so two phones never wait on each other
  for x in select * from jsonb_array_elements(p_items) e order by e ->> 'id' loop
    perform private.acc_out((x ->> 'id')::uuid, (x ->> 'qty')::int, (x ->> 'price_each')::numeric, p_free, p_method,
                            private.cust_label(s.customer_name, s.lead_source), coalesce((select mobile from public.customers where id = s.customer_id), ''),
                            case when v_inv <> '' then 'With laptop sale ' || v_inv else 'With laptop sale' end, s.id);
  end loop;
  v := jsonb_build_object('sale_id', s.id);
  return private.idem_put(p_client_ref, v);
end $$;

-- Damaged, lost, found, count correction (admin, co-admin). Needs a reason.
create or replace function public.accessory_adjust(p_id uuid, p_delta int, p_reason text, p_note text default '', p_client_ref uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; a public.accessories;
begin
  perform private.require_manager();
  v := private.idem_get(p_client_ref); if v is not null then return v; end if;
  a := private.acc_lock(p_id);
  if coalesce(p_delta, 0) = 0 then raise exception 'Enter how many to add or take off'; end if;
  if btrim(coalesce(p_reason, '')) = '' then raise exception 'Choose a reason'; end if;
  if private.acc_qty(p_id) + p_delta < 0 then raise exception 'Only % % left. Stock cannot go below 0.', private.acc_qty(p_id), a.name; end if;
  insert into public.accessory_moves (accessory_id, kind, delta, reason, note)
  values (p_id, 'adjust', p_delta, left(btrim(p_reason), 60), left(btrim(coalesce(p_note, '')), 300));
  v := jsonb_build_object('qty', private.acc_qty(p_id));
  return private.idem_put(p_client_ref, v);
end $$;

-- Last movements of one accessory (who, when, note). Money only for admin and co-admin, cost only for admin.
create or replace function public.accessory_moves_list(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r text := private.require_user();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'kind', m.kind, 'delta', m.delta, 'on', m.moved_on, 'at', m.created_at,
      'by', coalesce((select name from public.profiles where id = m.created_by), 'Someone'),
      'customer', m.customer, 'free', m.free, 'reason', m.reason, 'note', m.note,
      'supplier', (select name from public.suppliers where id = m.supplier_id))
    || case when r <> 'staff' then jsonb_build_object('amount', m.amount, 'method', m.method) else '{}'::jsonb end
    || case when r = 'admin' then jsonb_build_object('unit_cost', (select unit_cost from public.accessory_move_costs where move_id = m.id)) else '{}'::jsonb end
    order by m.created_at desc)
    from (select * from public.accessory_moves where accessory_id = p_id order by created_at desc limit 60) m), '[]');
end $$;

-- Delete (admin): soft delete, in Recently deleted for 30 days. The movements stay in the history.
create or replace function public.delete_accessory(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.accessories; v_del uuid;
begin
  perform private.require_admin();
  a := private.acc_lock(p_id);
  update public.accessories set deleted_at = now(), deleted_by = auth.uid() where id = p_id;
  insert into private.deletions (kind, item_id, label, deleted_by)
  values ('accessory', p_id, format('Accessory %s (%s left)', a.name, private.acc_qty(p_id)), auth.uid()) returning id into v_del;
  perform private.log('delete', 'accessory', p_id::text, format('Deleted accessory %s', a.name));
  return jsonb_build_object('deletion_id', v_del);
end $$;

-- ---------- notifications ----------
-- Events that come from the calendar (not from one action): made when the app loads and by the daily ping.
create or replace function private.refresh_notifications() returns void
language plpgsql security definer set search_path = '' as $$
declare v_today date := private.today();
begin
  -- laptops with a service partner past the expected date
  insert into public.notifications (kind, key, title, body, link_kind, link_id, audience)
  select 'service_overdue', 'svc:' || j.id,
         format('%s at %s: %s day%s past the expected date', l.code, private.partner_label(j.partner_id),
                v_today - j.expected_on, case when v_today - j.expected_on = 1 then '' else 's' end),
         format('Given on %s, expected back %s', to_char(j.given_on, 'DD/MM/YYYY'), to_char(j.expected_on, 'DD/MM/YYYY')),
         'laptop', l.code, 'all'
  from public.service_jobs j join public.laptops l on l.id = j.laptop_id
  where j.status = 'out' and j.expected_on < v_today
  on conflict (key) do nothing;
  -- customer balances pending over 30 days
  insert into public.notifications (kind, key, title, body, link_kind, link_id, audience)
  select 'balance_pending', 'due:' || s.id,
         format('%s: %s pending %s days', private.cust_label(s.customer_name, s.lead_source), private.rs(s.price - private.sale_paid(s.id)), v_today - s.sold_on),
         format('Sold %s on %s', l.code, to_char(s.sold_on, 'DD/MM/YYYY')), 'laptop', l.code, 'mgr'
  from public.sales s join public.laptops l on l.id = s.laptop_id
  where s.status = 'active' and s.sold_on <= v_today - 30 and s.price - private.sale_paid(s.id) > 0
  on conflict (key) do nothing;
  -- advances held after a cancelled booking, waiting for the admin or co-admin
  insert into public.notifications (kind, key, title, body, link_kind, link_id, audience)
  select 'held_advance', 'held:' || b.id,
         format('Advance of %s held for %s', private.rs((select sum(amount) from public.booking_payments where booking_id = b.id)),
                private.cust_label(b.customer_name, b.lead_source)),
         format('Booking of %s was cancelled. Keep or refund the advance.', l.code), 'held', l.code, 'mgr'
  from public.bookings b join public.laptops l on l.id = b.laptop_id
  where b.advance_status = 'held'
  on conflict (key) do nothing;
end $$;

create or replace function private.notif_visible(p_audience text, p_role text) returns boolean
language sql immutable set search_path = '' as $$
  select p_audience = 'all' or (p_audience = 'mgr' and p_role in ('admin','coadmin')) or (p_audience = 'admin' and p_role = 'admin')
$$;

-- Makes the calendar notifications, then returns how many are unread for this user.
create or replace function public.notifications_check()
returns int language plpgsql security definer set search_path = '' as $$
declare r text := private.require_user();
begin
  perform private.refresh_notifications();
  return (select count(*) from public.notifications n
          where private.notif_visible(n.audience, r) and n.created_at > now() - interval '60 days'
            and not exists (select 1 from public.notification_reads x where x.notification_id = n.id and x.user_id = auth.uid()))::int;
end $$;

create or replace function public.my_notifications()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r text := private.require_user();
begin
  perform private.refresh_notifications();
  return coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'kind', n.kind, 'title', n.title, 'body', n.body,
      'link_kind', n.link_kind, 'link_id', n.link_id, 'at', n.created_at,
      'read', exists (select 1 from public.notification_reads x where x.notification_id = n.id and x.user_id = auth.uid()))
    order by n.created_at desc)
    from (select * from public.notifications where private.notif_visible(audience, r) and created_at > now() - interval '60 days'
          order by created_at desc limit 100) n), '[]');
end $$;

-- p_ids null = all of this user's notifications
create or replace function public.mark_notifications_read(p_ids uuid[] default null)
returns int language plpgsql security definer set search_path = '' as $$
declare r text := private.require_user(); n int;
begin
  insert into public.notification_reads (notification_id, user_id)
  select id, auth.uid() from public.notifications
  where private.notif_visible(audience, r) and (p_ids is null or id = any (p_ids))
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- The daily keep-alive also makes the calendar notifications and runs the 30-day cleanup
create or replace function public.ping() returns text
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform private.purge_deleted();
  perform private.refresh_notifications();
  return 'ok ' || (select count(*) from public.settings)::text;
end $$;

-- ---------------------------------------------------------------------
-- 0008d_export.sql
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- 0008e_add_to_lot.sql
-- ---------------------------------------------------------------------
-- 0008e: create a lot, and add laptops to a lot later (forgotten, or the supplier gave more). Safe to run twice.

create or replace function private.log_laptops_ins() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in
    select n.lot_id, count(*) c, min(n.code) first_code, min(n.piece_no) first_piece,
           max(coalesce(nullif(n.model, ''), nullif(n.shorthand, ''))) model, max(n.notes) note,
           lo.prefix, s.code sup_code
    from new_rows n join public.lots lo on lo.id = n.lot_id join public.suppliers s on s.id = lo.supplier_id
    group by n.lot_id, lo.prefix, s.code
  loop
    if r.sup_code = '00' then
      perform private.log('exchange_in', 'laptop', r.first_code,
        format('Took %s in exchange (%s), new code %s', coalesce(nullif(r.model, ''), 'a laptop'), r.note, r.first_code));
    else
      perform private.log('lot_created', 'lot', r.prefix,
        format(case when r.first_piece = 1 then 'Created lot %1$s with %2$s laptop%3$s' else 'Added %2$s laptop%3$s to lot %1$s' end,
               r.prefix, r.c, case when r.c = 1 then '' else 's' end));
    end if;
  end loop;
  return null;
end $$;
drop trigger if exists log_ins on public.laptops;
create trigger log_ins after insert on public.laptops referencing new table as new_rows
  for each statement execute function private.log_laptops_ins();

-- p_lines: [{"is_mixed":false,"brand":"HP","model":"4440s","processor":"i5","gen":3,"ram_gb":4,
--            "storage_type":"HDD","storage_gb":320,"qty":3,"cost":10500}, ...]   cost null/absent = missing
-- Adds groups of laptops to a lot. Numbers continue after the highest ever used, deleted laptops included.
create or replace function private.add_lot_lines(p_lot uuid, p_lines jsonb, p_added_on date) returns void
language plpgsql set search_path = '' as $$
declare v_prefix text; v_line uuid; ln jsonb; i int := 0; v_piece int; v_line_no int; v_live int;
        v_qty int; v_total int; v_cost numeric; v_mixed boolean;
begin
  select prefix into v_prefix from public.lots where id = p_lot;
  select coalesce(max(piece_no), 0), count(*) filter (where deleted_at is null) into v_piece, v_live from public.laptops where lot_id = p_lot;
  select coalesce(max(line_no), 0) into v_line_no from public.lot_lines where lot_id = p_lot;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Add at least one laptop';
  end if;
  if v_line_no + jsonb_array_length(p_lines) > 99 then raise exception 'A lot can have up to 99 kinds of laptops'; end if;
  select coalesce(sum((x ->> 'qty')::int), 0) into v_total from jsonb_array_elements(p_lines) x;
  if v_live + v_total > 500 then raise exception 'A lot can have up to 500 laptops'; end if;
  if v_piece + v_total > 999 then raise exception 'This lot has used all its sticker numbers. Add a new lot.'; end if;

  for ln in select * from jsonb_array_elements(p_lines) loop
    i := i + 1;
    v_qty := (ln ->> 'qty')::int;
    if v_qty is null or v_qty < 1 then raise exception 'Laptops %: enter how many', i; end if;
    v_cost := (ln ->> 'cost')::numeric;
    if v_cost is not null and (v_cost < 0 or v_cost <> round(v_cost, 2)) then raise exception 'Laptops %: check the cost', i; end if;
    v_mixed := coalesce((ln ->> 'is_mixed')::boolean, false);

    insert into public.lot_lines (lot_id, line_no, is_mixed, brand, brand_other, model, processor, processor_other,
                                  gen, ram_gb, storage_type, storage_gb, qty)
    values (p_lot, v_line_no + i, v_mixed,
            case when v_mixed then null else nullif(ln ->> 'brand', '') end,
            case when v_mixed then '' else btrim(coalesce(ln ->> 'brand_other', '')) end,
            case when v_mixed then '' else btrim(coalesce(ln ->> 'model', '')) end,
            case when v_mixed then null else nullif(ln ->> 'processor', '') end,
            case when v_mixed then '' else btrim(coalesce(ln ->> 'processor_other', '')) end,
            case when v_mixed then null else (ln ->> 'gen')::int end,
            case when v_mixed then null else (ln ->> 'ram_gb')::int end,
            case when v_mixed then null else nullif(ln ->> 'storage_type', '') end,
            case when v_mixed then null else (ln ->> 'storage_gb')::int end,
            v_qty)
    returning id into v_line;
    if v_cost is not null then
      insert into public.lot_line_costs (line_id, line_cost) values (v_line, v_cost);
    end if;

    -- piece numbers run across the whole lot
    insert into public.laptops (lot_id, line_id, piece_no, code, brand, brand_other, model, processor, processor_other,
                                gen, ram_gb, storage_type, storage_gb, added_on)
    select p_lot, v_line, v_piece + g, v_prefix || '-' || lpad((v_piece + g)::text, 3, '0'),
           ll.brand, ll.brand_other, ll.model, ll.processor, ll.processor_other, ll.gen, ll.ram_gb, ll.storage_type, ll.storage_gb,
           p_added_on
    from generate_series(1, v_qty) g, public.lot_lines ll where ll.id = v_line;
    v_piece := v_piece + v_qty;

    perform private.write_line_costs(v_line);
  end loop;
end $$;
revoke execute on function private.add_lot_lines(uuid, jsonb, date) from public;

create or replace function public.create_lot(
  p_supplier_id uuid, p_lot_no int, p_bought_on date, p_lines jsonb,
  p_kind text default 'purchase', p_note text default '', p_client_ref uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.suppliers; v_prefix text; v_lot uuid; v jsonb;
begin
  perform private.require_manager();
  v := private.idem_get(p_client_ref); if v is not null then return v; end if;

  select * into s from public.suppliers where id = p_supplier_id;
  if not found or s.code = '00' then raise exception 'Choose a supplier'; end if;
  if p_lot_no is null or p_lot_no not between 1 and 99 then raise exception 'Lot no. must be 1 to 99'; end if;
  if p_bought_on is null then raise exception 'Enter the purchase date'; end if;
  if p_bought_on > private.today() then raise exception 'The purchase date cannot be in the future'; end if;
  if p_kind not in ('purchase','opening') then raise exception 'Lot type must be purchase or opening stock'; end if;
  v_prefix := s.code || '-' || lpad(p_lot_no::text, 2, '0') || '-' || to_char(p_bought_on, 'MM') || '-' || to_char(p_bought_on, 'YY');
  if exists (select 1 from public.lots where prefix = v_prefix and deleted_at is not null) then
    raise exception 'Lot % was deleted, so its sticker numbers cannot be used again. Use the next lot number.', v_prefix;
  end if;
  if exists (select 1 from public.lots where prefix = v_prefix) then
    raise exception 'Lot % already exists. Change the lot number.', v_prefix;
  end if;

  insert into public.lots (supplier_id, lot_no, month, year, prefix, kind, bought_on, note)
  values (s.id, p_lot_no, extract(month from p_bought_on)::int, extract(year from p_bought_on)::int,
          v_prefix, p_kind, p_bought_on, btrim(coalesce(p_note, '')))
  returning id into v_lot;

  perform private.add_lot_lines(v_lot, p_lines, p_bought_on);

  v := jsonb_build_object('lot_id', v_lot, 'prefix', v_prefix, 'codes', (select jsonb_agg(code order by piece_no) from public.laptops where lot_id = v_lot));
  v := v || jsonb_build_object('qty', jsonb_array_length(v -> 'codes'));
  return private.idem_put(p_client_ref, v);
end $$;

create or replace function public.add_to_lot(p_lot_id uuid, p_lines jsonb, p_client_ref uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare lo public.lots; v jsonb; v_last int;
begin
  perform private.require_manager();
  v := private.idem_get(p_client_ref); if v is not null then return v; end if;
  select * into lo from public.lots where id = p_lot_id for update;
  if not found or lo.deleted_at is not null then raise exception 'Lot not found, or it was deleted'; end if;
  if lo.kind = 'exchange' then raise exception 'Exchange laptops are added from a sale'; end if;
  select coalesce(max(piece_no), 0) into v_last from public.laptops where lot_id = lo.id;
  perform private.add_lot_lines(lo.id, p_lines, private.today());
  v := jsonb_build_object('lot_id', lo.id, 'prefix', lo.prefix,
         'codes', (select jsonb_agg(code order by piece_no) from public.laptops where lot_id = lo.id and piece_no > v_last));
  v := v || jsonb_build_object('qty', jsonb_array_length(v -> 'codes'));
  return private.idem_put(p_client_ref, v);
end $$;
revoke execute on function public.add_to_lot(uuid, jsonb, uuid) from public, anon;
grant execute on function public.add_to_lot(uuid, jsonb, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 0008f_not_available.sql
-- ---------------------------------------------------------------------
-- 0008f: "Not available" for RAM and storage (a laptop that came without them). Stored as 0, shown as "NA".
-- Empty (null) still means "not entered yet". Safe to run twice.

-- 0 is allowed; storage 0 has no SSD/HDD
do $$
declare t text;
begin
  foreach t in array array['laptops', 'lot_lines'] loop
    execute format('alter table public.%1$I drop constraint if exists %1$s_ram_gb_check', t);
    execute format('alter table public.%1$I add constraint %1$s_ram_gb_check check (ram_gb in (0,2,4,6,8,12,16,24,32,64))', t);
    execute format('alter table public.%1$I drop constraint if exists %1$s_storage_gb_check', t);
    execute format('alter table public.%1$I add constraint %1$s_storage_gb_check check (storage_gb = 0 or storage_gb between 16 and 8000)', t);
    execute format('alter table public.%1$I drop constraint if exists %1$s_storage_na_check', t);
    execute format('alter table public.%1$I add constraint %1$s_storage_na_check check (storage_gb is distinct from 0 or storage_type is null)', t);
  end loop;
end $$;

-- The shop shorthand, "Dell i5 8th NA/256" (replaces the one in 0001, which the laptops table was created with)
create or replace function private.shorthand(
  p_brand text, p_brand_other text, p_processor text, p_processor_other text,
  p_gen int, p_ram int, p_storage_type text, p_storage_gb int
) returns text
language sql immutable set search_path = '' as $$
  select btrim(concat_ws(' ',
    nullif(case when p_brand = 'Other' then btrim(coalesce(p_brand_other, '')) else coalesce(p_brand, '') end, ''),
    nullif(case when p_processor = 'Other' then btrim(coalesce(p_processor_other, '')) else coalesce(p_processor, '') end, ''),
    private.ordinal(p_gen),
    case when p_ram is null and p_storage_gb is null then null
         else concat(case when p_ram = 0 then 'NA' else coalesce(p_ram::text, '?') end, '/',
                     case when p_storage_gb is null then 'N' when p_storage_gb = 0 then 'NA'
                          when p_storage_gb >= 1000 and p_storage_gb % 1000 = 0 then (p_storage_gb / 1000) || 'TB'
                          else p_storage_gb::text end) end,
    case when p_storage_type = 'HDD' then 'HDD' end
  ))
$$;

-- "8 GB", "1 TB", "NA" for exports
create or replace function private.size_text(p int) returns text
language sql immutable set search_path = '' as $$
  select case when p is null then null when p = 0 then 'NA'
              when p >= 1000 and p % 1000 = 0 then (p / 1000) || ' TB' else p || ' GB' end
$$;

-- Excel and CSV export (moved here from 0008d): RAM and storage as text, NA instead of 0
create or replace function public.export_sheets(p_from date default null, p_to date default null, p_deleted boolean default false, p_format text default 'xlsx')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r text := private.require_manager(); adm boolean := r = 'admin'; del boolean := coalesce(p_deleted, false);
        sh jsonb := '[]'; f date := p_from; t date := p_to; fmt text := lower(coalesce(p_format, 'xlsx'));
begin
  if f is not null and t is not null and f > t then raise exception 'The start date is after the end date'; end if;
  if fmt not in ('xlsx', 'csv') then raise exception 'Unknown format'; end if;

  -- Lots (all of them)
  sh := sh || private.xsheet('Lots', adm,
    '[["Lot code","s"],["Supplier","s"],["Bought on","d"],["Kind","s"],["Laptops","i"],["Sold","i"]]'::jsonb
      || private.xif(adm, '[["Cost","m"]]') || '[["Note","s"]]'::jsonb || private.xif(del, '[["Deleted on","d"]]'),
    (select jsonb_agg(jsonb_build_array(lo.prefix, s.name, lo.bought_on, lo.kind,
               (select count(*) from public.laptops x where x.lot_id = lo.id and (del or x.deleted_at is null)),
               (select count(*) from public.laptops x where x.lot_id = lo.id and (del or x.deleted_at is null) and private.is_sold(x.id)))
             || private.xif(adm, jsonb_build_array((select sum(lc.cost) from public.laptop_costs lc join public.laptops x on x.id = lc.laptop_id
                                                     where x.lot_id = lo.id and (del or x.deleted_at is null))))
             || jsonb_build_array(lo.note) || private.xif(del, jsonb_build_array(lo.deleted_at::date))
             order by lo.bought_on, lo.prefix)
     from public.lots lo join public.suppliers s on s.id = lo.supplier_id where del or lo.deleted_at is null));

  -- Laptops (all of them)
  sh := sh || private.xsheet('Laptops', false,
    '[["Sticker code","s"],["Specs","s"],["Brand","s"],["Model","s"],["Processor","s"],["Gen","i"],["RAM","s"],["Storage","s"],["Serial","s"],["Grade","s"],["Status","s"],["Lot","s"]]'::jsonb
      || private.xif(adm, '[["Cost","m"],["Full cost","m"]]')
      || '[["Sold to","s"],["Mobile","s"],["Sale date","d"],["Price","m"],["Paid","m"],["Balance","m"],["Warranty end","d"]]'::jsonb
      || private.xif(del, '[["Deleted on","d"]]'),
    (select jsonb_agg(jsonb_build_array(l.code, l.shorthand, case when l.brand = 'Other' then l.brand_other else l.brand end, l.model,
               case when l.processor = 'Other' then l.processor_other else l.processor end, l.gen, private.size_text(l.ram_gb),
               nullif(concat_ws(' ', private.size_text(l.storage_gb), l.storage_type), ''), l.serial, l.grade,
               case when l.deleted_at is not null then 'deleted' else replace(l.status, '_', ' ') end, lo.prefix)
             || private.xif(adm, jsonb_build_array(private.cost_of(l.id), private.full_cost(l.id)))
             || jsonb_build_array(case when s.id is not null then private.cust_label(s.customer_name, s.lead_source) end, cu.mobile, s.sold_on, s.price,
                  case when s.id is not null then private.sale_paid(s.id) end, case when s.id is not null then s.price - private.sale_paid(s.id) end,
                  case when s.warranty_months > 0 then (coalesce(i.issued_on, s.sold_on) + make_interval(months => s.warranty_months))::date end)
             || private.xif(del, jsonb_build_array(l.deleted_at::date))
             order by l.created_at, l.code)
     from public.laptops l join public.lots lo on lo.id = l.lot_id
     left join public.sales s on s.laptop_id = l.id and s.status = 'active'
     left join public.customers cu on cu.id = s.customer_id
     left join public.invoices i on i.no = s.invoice_no
     where del or l.deleted_at is null));

  -- Sales (in the date range)
  sh := sh || private.xsheet('Sales', true,
    '[["Invoice","s"],["Date","d"],["Customer","s"],["Mobile","s"],["Type","s"],["Lead source","s"],["Laptop","s"],["Specs","s"],["Price","m"],["Paid","m"],["Balance","m"]]'::jsonb
      || private.xif(adm, '[["Profit","m"]]') || '[["Warranty months","i"],["Status","s"]]'::jsonb,
    (select jsonb_agg(jsonb_build_array(case when s.invoice_no is not null then 'INV-' || s.invoice_no end, s.sold_on,
               private.cust_label(s.customer_name, s.lead_source), cu.mobile, s.customer_type, s.lead_source, l.code, l.shorthand,
               s.price, private.sale_paid(s.id), case when s.status = 'active' then s.price - private.sale_paid(s.id) else 0 end)
             || private.xif(adm, jsonb_build_array(case when s.status = 'active' then private.profit(s.id) end))
             || jsonb_build_array(s.warranty_months, s.status)
             order by s.sold_on, s.created_at)
     from public.sales s join public.laptops l on l.id = s.laptop_id left join public.customers cu on cu.id = s.customer_id
     where private.in_range(s.sold_on, f, t)));

  -- Payments received (in the date range): laptop sales, advances, accessory sales
  sh := sh || private.xsheet('Payments', true,
    '[["Date","d"],["Kind","s"],["Customer","s"],["Item","s"],["Amount","m"],["Method","s"],["Ref","s"],["Note","s"]]'::jsonb,
    (select jsonb_agg(jsonb_build_array(x.d, x.k, x.c, x.i, x.a, x.m, x.r, x.n) order by x.d, x.at) from (
       select p.paid_on d, case when p.reversal_of is not null then 'Reversal' else 'Sale payment' end k,
              private.cust_label(s.customer_name, s.lead_source) c, l.code i, p.amount a, p.method m, p.ref r, p.note n, p.created_at at
       from public.sale_payments p join public.sales s on s.id = p.sale_id join public.laptops l on l.id = s.laptop_id
       where p.booking_payment_id is null and private.in_range(p.paid_on, f, t)
       union all
       select bp.paid_on, 'Advance', private.cust_label(b.customer_name, b.lead_source), l.code, bp.amount, bp.method, bp.ref, bp.note, bp.created_at
       from public.booking_payments bp join public.bookings b on b.id = bp.booking_id join public.laptops l on l.id = b.laptop_id
       where private.in_range(bp.paid_on, f, t)
       union all
       select m.moved_on, 'Accessory sale', nullif(m.customer, ''), (-m.delta) || ' × ' || a.name, m.amount, m.method, '', m.note, m.created_at
       from public.accessory_moves m join public.accessories a on a.id = m.accessory_id
       where m.kind = 'out' and m.amount > 0 and private.in_range(m.moved_on, f, t)) x));

  -- Customers (all of them)
  sh := sh || private.xsheet('Customers', true,
    '[["Name","s"],["Mobile","s"],["Type","s"],["Lead source","s"],["Laptops bought","i"],["Total bought","m"],["Paid","m"],["Balance","m"]]'::jsonb,
    (select jsonb_agg(jsonb_build_array(x.name, x.mobile, x.ctype, x.lead, x.n, x.total, x.paid, x.total - x.paid) order by x.name)
     from (select coalesce(nullif(c.name, ''), (select private.cust_label(s2.customer_name, s2.lead_source) from public.sales s2
                                                where s2.customer_id = c.id order by s2.sold_on desc limit 1)) name,
                  c.mobile, c.customer_type ctype,
                  (select s2.lead_source from public.sales s2 where s2.customer_id = c.id order by s2.sold_on desc limit 1) lead,
                  count(s.id) n, coalesce(sum(s.price), 0) total, coalesce(sum(private.sale_paid(s.id)), 0) paid
           from public.customers c left join public.sales s on s.customer_id = c.id and s.status = 'active'
           group by c.id) x));

  -- Suppliers (money only for the admin)
  sh := sh || private.xsheet('Suppliers', adm,
    '[["Code","s"],["Name","s"],["Phone","s"],["Lots","i"]]'::jsonb || private.xif(adm, '[["Bought","m"],["Paid","m"],["Owed","m"]]')
      || private.xif(del, '[["Deleted on","d"]]'),
    (select jsonb_agg(jsonb_build_array(s.code, s.name, s.phone, (select count(*) from public.lots lo where lo.supplier_id = s.id and (del or lo.deleted_at is null)))
             || private.xif(adm, jsonb_build_array(
                  (select coalesce(sum(lc.cost), 0) from public.laptop_costs lc join private.live_laptops x on x.id = lc.laptop_id join private.live_lots lo on lo.id = x.lot_id where lo.supplier_id = s.id),
                  (select coalesce(sum(amount), 0) from public.supplier_payments where supplier_id = s.id), private.supplier_due(s.id)))
             || private.xif(del, jsonb_build_array(s.deleted_at::date))
             order by s.code)
     from public.suppliers s where del or s.deleted_at is null));

  if adm then
    sh := sh || private.xsheet('Supplier payments', true,
      '[["Date","d"],["Supplier","s"],["Amount","m"],["Method","s"],["Ref","s"],["Note","s"]]'::jsonb,
      (select jsonb_agg(jsonb_build_array(p.paid_on, s.code || ', ' || s.name, p.amount, p.method, p.ref, p.note) order by p.paid_on, p.created_at)
       from public.supplier_payments p join public.suppliers s on s.id = p.supplier_id where private.in_range(p.paid_on, f, t)));
    sh := sh || private.xsheet('Lot expenses', true,
      '[["Date","d"],["Lot","s"],["Type","s"],["Count","i"],["Amount","m"],["Method","s"],["Ref","s"],["Note","s"]]'::jsonb || private.xif(del, '[["Deleted on","d"]]'),
      (select jsonb_agg(jsonb_build_array(e.spent_on, lo.prefix, e.type, e.count, e.amount, e.method, e.ref, e.note) || private.xif(del, jsonb_build_array(e.deleted_at::date))
                        order by e.spent_on, e.created_at)
       from public.lot_expenses e join public.lots lo on lo.id = e.lot_id where (del or e.deleted_at is null) and private.in_range(e.spent_on, f, t)));
    sh := sh || private.xsheet('Shop expenses', true,
      '[["Date","d"],["Type","s"],["Amount","m"],["Method","s"],["Ref","s"],["Note","s"],["From Liabilities","s"]]'::jsonb,
      (select jsonb_agg(jsonb_build_array(x.spent_on, x.type, x.amount, x.method, x.ref, x.note, case when x.from_liabilities then 'Yes' else '' end) order by x.spent_on)
       from private.shop_expense_rows(coalesce(f, '1900-01-01'), coalesce(t, '2999-12-31')) x));
    sh := sh || private.xsheet('Liabilities', true,
      '[["Name","s"],["Type","s"],["Amount","m"],["Due date","d"],["Paid","m"],["Balance","m"]]'::jsonb,
      (select jsonb_agg(jsonb_build_array(d.name, d.type, d.amount, d.due_on, x.paid, d.amount - x.paid) order by d.created_at)
       from public.debts d, lateral (select coalesce(sum(amount), 0) paid from public.debt_payments where debt_id = d.id) x where d.deleted_at is null));
    sh := sh || private.xsheet('Liability payments', true,
      '[["Date","d"],["Liability","s"],["Amount","m"],["Method","s"],["Ref","s"],["Note","s"]]'::jsonb,
      (select jsonb_agg(jsonb_build_array(p.paid_on, d.name, p.amount, p.method, p.ref, p.note) order by p.paid_on, p.created_at)
       from public.debt_payments p join public.debts d on d.id = p.debt_id where private.in_range(p.paid_on, f, t)));
  end if;

  -- Service partners and jobs
  sh := sh || private.xsheet('Service partners', adm,
    '[["Name","s"],["Shop","s"],["Mobile","s"],["Address","s"],["Skills","s"],["Active","s"],["Laptops sent","i"]]'::jsonb
      || private.xif(adm, '[["Charges","m"],["Paid","m"],["Owed","m"]]') || private.xif(del, '[["Deleted on","d"]]'),
    (select jsonb_agg(jsonb_build_array(p.name, p.shop_name, p.mobile, p.address, array_to_string(p.skills, ', '), case when p.active then 'Yes' else 'No' end,
               (select count(*) from public.service_jobs j where j.partner_id = p.id))
             || private.xif(adm, jsonb_build_array(
                  (select coalesce(sum(c.charge), 0) from public.service_jobs j join public.service_charges c on c.job_id = j.id where j.partner_id = p.id),
                  (select coalesce(sum(amount), 0) from public.service_payments where partner_id = p.id), private.partner_owed(p.id)))
             || private.xif(del, jsonb_build_array(p.deleted_at::date))
             order by p.name)
     from public.service_partners p where del or p.deleted_at is null));
  sh := sh || private.xsheet('Service jobs', adm,
    '[["Laptop","s"],["Partner","s"],["Kind","s"],["Problems","s"],["Note","s"],["Given","d"],["Expected","d"],["Received","d"],["Outcome","s"],["Work done","s"]]'::jsonb
      || private.xif(adm, '[["Charge","m"]]'),
    (select jsonb_agg(jsonb_build_array(l.code, private.partner_label(j.partner_id), j.kind, array_to_string(j.issues, ', '), j.note, j.given_on, j.expected_on,
               j.received_on, replace(coalesce(j.outcome, ''), '_', ' '), j.work_done)
             || private.xif(adm, jsonb_build_array((select charge from public.service_charges where job_id = j.id)))
             order by j.given_on, j.created_at)
     from public.service_jobs j join public.laptops l on l.id = j.laptop_id where private.in_range(j.given_on, f, t)));

  -- Accessories and stock movements
  sh := sh || private.xsheet('Accessories', false,
    '[["Name","s"],["In stock","i"],["Alert at","i"],["Selling price","m"]]'::jsonb || private.xif(adm, '[["Average cost","m"]]') || private.xif(del, '[["Deleted on","d"]]'),
    (select jsonb_agg(jsonb_build_array(a.name, private.acc_qty(a.id), a.alert_at, a.price) || private.xif(adm, jsonb_build_array(private.acc_avg_cost(a.id)))
                      || private.xif(del, jsonb_build_array(a.deleted_at::date)) order by lower(a.name))
     from public.accessories a where del or a.deleted_at is null));
  sh := sh || private.xsheet('Stock movements', true,
    '[["Date","d"],["Accessory","s"],["Kind","s"],["Change","i"],["Amount","m"],["Free","s"],["Method","s"],["Customer","s"],["Supplier","s"],["Reason","s"],["Note","s"],["By","s"]]'::jsonb
      || private.xif(adm, '[["Unit cost","m"]]'),
    (select jsonb_agg(jsonb_build_array(m.moved_on, a.name, m.kind, m.delta, m.amount, case when m.free then 'Yes' else '' end, m.method, m.customer,
               (select name from public.suppliers where id = m.supplier_id), m.reason, m.note, (select name from public.profiles where id = m.created_by))
             || private.xif(adm, jsonb_build_array((select unit_cost from public.accessory_move_costs where move_id = m.id)))
             order by m.moved_on, m.created_at)
     from public.accessory_moves m join public.accessories a on a.id = m.accessory_id where private.in_range(m.moved_on, f, t)));

  -- Activity (co-admin: without the admin-only lines)
  sh := sh || private.xsheet('Activity', false,
    '[["Time","t"],["Who","s"],["Role","s"],["What","s"]]'::jsonb,
    (select jsonb_agg(jsonb_build_array(to_char(a.at at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS'), a.actor_name, a.actor_role, a.message) order by a.id)
     from public.activity_log a where (adm or not a.admin_only) and private.in_range((a.at at time zone 'Asia/Kolkata')::date, f, t)));

  perform private.log('export', 'export', fmt, format('Exported %s (%s%s)', case when fmt = 'xlsx' then 'Excel' else 'CSV' end,
    case when f is null and t is null then 'all time' else concat_ws(' to ', to_char(coalesce(f, '1900-01-01'), 'DD-MM-YYYY'), to_char(coalesce(t, private.today()), 'DD-MM-YYYY')) end,
    case when del then ', with deleted items' else '' end));
  return jsonb_build_object('role', r, 'from', f, 'to', t, 'deleted', del, 'exported_at', now(), 'sheets', sh);
end $$;

-- ---------- SQL dump (admin) ----------
-- Tables in load order (parents first), as the backup uses, plus Recently deleted. Read state of notifications is
-- per login, so it is not carried over. Columns that point at a login (created_by …) are left empty: logins are not exported.
revoke execute on function public.export_sheets(date, date, boolean, text) from public, anon;
grant execute on function public.export_sheets(date, date, boolean, text) to authenticated;

-- Private helpers: only what row level security and laptop edits need is open to logged-in users (as 0002 meant).
-- 0002 locks only the helpers that exist when it runs, so later ones stayed open until the setup ran a second time.
-- Repeated here so the live database and a fresh setup end up the same, however many times either ran.
revoke all on all functions in schema private from public;
grant execute on function private.my_role(), private.is_admin(), private.is_manager(), private.is_user() to authenticated;
grant execute on function private.today(), private.ordinal(int), private.brands(), private.processors(), private.lead_sources(),
  private.shorthand(text, text, text, text, int, int, text, int), private.service_skills() to authenticated;

-- ---------------------------------------------------------------------
-- 0008g_pin_lock.sql
-- ---------------------------------------------------------------------
-- 0008g: the PIN lock counts a try BEFORE the PIN is checked, in one step, so many guesses sent at the same
-- time cannot get past the limit (before, each one read the count first, and they all saw the same count).
-- Called only by the auth-login and change-pin Edge Functions (service key). Safe to run twice.

-- Counts one try for this mobile. Returns {locked: true, locked_until} when it must be refused without checking.
-- Otherwise {locked: false, tries_left}: tries left if this one is wrong. The last allowed try sets the lock at once
-- (with locked_until), so tries sent at the same moment are refused; if its PIN is right, the login clears the lock.
create or replace function public.pin_try(p_mobile text, p_max int default 5, p_lock_min int default 15)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.login_attempts;
begin
  insert into public.login_attempts as t (mobile, failed_count) values (p_mobile, 1)
  on conflict (mobile) do update set
    failed_count = case when t.locked_until > now() then t.failed_count
                        when t.locked_until is not null then 1          -- an old lock has run out: start again
                        else t.failed_count + 1 end,
    locked_until = case when t.locked_until > now() then t.locked_until end,
    updated_at = now()
  returning * into a;
  if a.locked_until is not null then
    return jsonb_build_object('locked', true, 'locked_until', a.locked_until);
  end if;
  if a.failed_count >= p_max then
    update public.login_attempts set locked_until = now() + make_interval(mins => p_lock_min), failed_count = 0
    where mobile = p_mobile returning * into a;
    return jsonb_build_object('locked', false, 'tries_left', 0, 'locked_until', a.locked_until);
  end if;
  return jsonb_build_object('locked', false, 'tries_left', p_max - a.failed_count);
end $$;
revoke execute on function public.pin_try(text, int, int) from public, anon, authenticated;
grant execute on function public.pin_try(text, int, int) to service_role;

-- ---------------------------------------------------------------------
-- 0009_seed_grants.sql
-- ---------------------------------------------------------------------
-- 0009: seed rows and function permissions (run last)

insert into public.settings (id) values (1) on conflict (id) do nothing;
insert into public.suppliers (code, name) values ('00', 'Customer exchange') on conflict (code) do nothing;

-- RPCs: logged-in users only. Each function checks the role itself.
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated;
-- The first admin is created once from the SQL editor, never from the app.
revoke execute on function public.bootstrap_first_admin(uuid, text, text) from authenticated;
-- The public warranty check is run only by the warranty-check Edge Function (service key), never by the app.
revoke execute on function public.warranty_lookup(text, text) from authenticated;
grant execute on function public.warranty_lookup(text, text) to service_role;
-- The photo-delete Edge Function reports what Cloudinary said (service key only).
revoke execute on function public.photo_cloud_result(uuid, text, text) from authenticated;
grant execute on function public.photo_cloud_result(uuid, text, text) to service_role;
-- The PIN try counter is run only by the auth-login and change-pin Edge Functions (service key): a logged-in user
-- could otherwise lock someone else out.
revoke execute on function public.pin_try(text, int, int) from authenticated;
grant execute on function public.pin_try(text, int, int) to service_role;
-- The daily keep-alive call is the only thing the public key may run.
grant execute on function public.ping() to anon;
alter default privileges in schema public revoke execute on functions from public, anon;

-- ---------------------------------------------------------------------
-- Check: both numbers must be the same (every table has its access rules on)
-- ---------------------------------------------------------------------
select count(*) as tables, count(*) filter (where c.relrowsecurity) as tables_with_rls_on
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r';
