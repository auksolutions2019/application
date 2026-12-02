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
