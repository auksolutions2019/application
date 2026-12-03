// Runs all migrations on a throwaway local Postgres (PGlite) and checks the required tests.
// Usage:  cd tests/local && npm install && node run.mjs
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

process.on('uncaughtException', e => {
  console.error(`\nCRASH: ${e.message}${e.query ? `\n  in: ${e.query}` : ''}${e.where ? `\n  at: ${e.where}` : ''}`);
  process.exit(1);
});
const here = dirname(fileURLToPath(import.meta.url));
const migDir = join(here, '..', '..', 'supabase', 'migrations');
const db = new PGlite({ extensions: { pgcrypto } });

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
};
const eq = (a, b, name) => ok(String(a) === String(b), name, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

// ---------- setup ----------
await db.exec(readFileSync(join(here, 'supabase_stub.sql'), 'utf8'));
// --upgrade-from <file>: first load an older setup_all.sql (e.g. what is live), to prove the new one upgrades it.
const upIdx = process.argv.indexOf('--upgrade-from');
if (upIdx > 0) { await db.exec(readFileSync(process.argv[upIdx + 1], 'utf8')); console.log('loaded the older setup first:', process.argv[upIdx + 1]); }
// --setup: load the single supabase/setup_all.sql (twice, to prove it is safe to re-run); otherwise each migration.
// --parts: load setup_part1.sql, 2, 3, 4 in order (twice), the split version of the same file.
const useParts = process.argv.includes('--parts');
const useSetup = useParts || process.argv.includes('--setup');
const partFiles = readdirSync(join(migDir, '..')).filter(f => /^setup_part\d+\.sql$/.test(f)).sort();
const sources = useParts ? [...partFiles, ...partFiles]
  : useSetup ? ['setup_all.sql', 'setup_all.sql (second run)'] : readdirSync(migDir).filter(f => f.endsWith('.sql')).sort();
for (const f of sources) {
  const file = useSetup ? join(migDir, '..', f.split(' ')[0]) : join(migDir, f);
  try {
    const res = await db.exec(readFileSync(file, 'utf8'));
    if (useSetup && (!useParts || f === partFiles.at(-1))) { const last = res.at(-1).rows[0]; console.log(`loaded ${f}: ${last.tables} tables, ${last.tables_with_rls_on} with RLS on`);
      ok(last.tables === last.tables_with_rls_on && last.tables >= 30, `${f}: every table has RLS on`); }
    else console.log('migrated', f);
  } catch (e) { console.error(`${f} failed: ${e.message}`); process.exit(1); }
}
if (!useSetup) {   // also prove the migrations can run a second time
  for (const f of sources) {
    try { await db.exec(readFileSync(join(migDir, f), 'utf8')); }
    catch (e) { console.error(`Second run of ${f} failed: ${e.message}`); process.exit(1); }
  }
  console.log('all migrations ran a second time without errors');
}

const U = {
  admin:   { id: '00000000-0000-0000-0000-00000000000a', sess: '10000000-0000-0000-0000-00000000000a', name: 'Ayan',   mobile: '9900000001', role: 'admin' },
  coadmin: { id: '00000000-0000-0000-0000-00000000000b', sess: '10000000-0000-0000-0000-00000000000b', name: 'Raheem', mobile: '9900000002', role: 'coadmin' },
  staff:   { id: '00000000-0000-0000-0000-00000000000c', sess: '10000000-0000-0000-0000-00000000000c', name: 'Worker', mobile: '9900000003', role: 'staff' },
};
await db.query(`insert into auth.users (id, email) values ($1,'a'),($2,'b'),($3,'c')`, [U.admin.id, U.coadmin.id, U.staff.id]);
eq((await db.query(`select public.bootstrap_first_admin($1, 'Ayan', '9900000001') r`, [U.admin.id])).rows[0].r.startsWith('Admin Ayan'), true, 'bootstrap_first_admin creates Ayan as admin');
await db.query(`insert into public.profiles (id, name, mobile, role) values ($1,'Raheem','9900000002','coadmin'),($2,'Worker','9900000003','staff')`, [U.coadmin.id, U.staff.id]);
for (const u of Object.values(U)) await db.query(`insert into public.app_sessions (session_id, user_id) values ($1, $2)`, [u.sess, u.id]);

// Run SQL as a logged-in user (role authenticated + JWT claims), like PostgREST does.
async function as(user, sql, params = []) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claims', '${JSON.stringify({ sub: user.id, session_id: user.sess, role: 'authenticated' })}', false);`);
  try { return await db.query(sql, params); }
  finally { await db.exec(`reset role; select set_config('request.jwt.claims', '', false);`); }
}
// Call an RPC with named arguments.
async function rpc(user, fn, args = {}) {
  const keys = Object.keys(args);
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
  const vals = keys.map(k => (args[k] !== null && typeof args[k] === 'object' && !Array.isArray(args[k])) ? JSON.stringify(args[k])
                          : Array.isArray(args[k]) ? (typeof args[k][0] === 'object' ? JSON.stringify(args[k]) : `{${args[k].join(',')}}`) : args[k]);
  return (await as(user, sql, vals)).rows[0].r;
}
async function rpcErr(user, fn, args) {
  try { await rpc(user, fn, args); return null; } catch (e) { return e; }
}
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
const today = (await one(`select private.today()::text d`)).d;
const MM = today.slice(5, 7), YY = today.slice(2, 4);
const lap = async code => one(`select * from public.laptops where code = $1`, [code]);
const passAll = async (user, id) => rpc(user, 'set_all_tests', { p_laptop_id: id });
const inStock = async () => +(await one(`select count(*) n from public.laptops where status = 'in_stock'`)).n;

// ---------- Test 1: lot ----------
console.log('\nTest 1: lot of 20 for ₹3,00,000');
const sup = await rpc(U.admin, 'add_supplier', { p_name: 'Ali Traders', p_phone: '98450 11223' });
eq(sup.code, '01', 'first supplier gets code 01');
const lot1 = await rpc(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 1, p_bought_on: today,
  p_lines: [{ brand: 'Dell', model: 'Latitude 5490', processor: 'i5', gen: 8, ram_gb: 8, storage_type: 'SSD', storage_gb: 256, qty: 20, cost: 300000 }] });
eq(lot1.codes[0], `01-01-${MM}-${YY}-001`, 'first sticker');
eq(lot1.codes[19], `01-01-${MM}-${YY}-020`, 'last sticker');
eq(lot1.codes.length, 20, '20 stickers');
const c1 = await one(`select min(cost) mn, max(cost) mx, sum(cost) s from public.laptop_costs c join public.laptops l on l.id = c.laptop_id where l.lot_id = $1`, [lot1.lot_id]);
ok(+c1.mn === 15000 && +c1.mx === 15000 && +c1.s === 300000, 'each laptop costs ₹15,000');
eq((await lap(lot1.codes[0])).shorthand, 'Dell i5 8th 8/256', 'shorthand "Dell i5 8th 8/256"');
const dup = await rpcErr(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 1, p_bought_on: today, p_lines: [{ qty: 1, is_mixed: true }] });
ok(dup && /already exists/.test(dup.message), 'same lot number refused');

// ---------- Test 2: tests rule ----------
console.log('\nTest 2: tests must pass');
const L2 = await lap(lot1.codes[1]);
await rpc(U.coadmin, 'set_test', { p_laptop_id: L2.id, p_test: 'Battery', p_result: 'fail' });
const sale2 = { p_laptop_id: L2.id, p_price: 25000, p_lead_source: 'OLX', p_name: 'Test', p_mobile: '9800000002', p_paid: 25000, p_method: 'Cash' };
const e2a = await rpcErr(U.coadmin, 'sell_laptop', sale2);
ok(e2a && /All tests must pass/.test(e2a.message), 'co-admin cannot sell with a failed test', e2a?.message);
const e2s = await rpcErr(U.staff, 'sell_laptop', { ...sale2, p_override_tests: true });
ok(e2s && /All tests must pass/.test(e2s.message), 'staff cannot override the tests rule');
const e2b = await rpcErr(U.admin, 'sell_laptop', sale2);
ok(e2b && /Sell anyway/.test(e2b.message), 'admin is asked to confirm first', e2b?.message);
const s2 = await rpc(U.admin, 'sell_laptop', { ...sale2, p_override_tests: true });
eq(s2.balance, 0, 'admin can sell after confirming');

// ---------- Test 3: sale with balance ----------
console.log('\nTest 3: ₹29,500 with ₹15,000 paid');
const L3 = await lap(lot1.codes[2]);
await passAll(U.coadmin, L3.id);
const before3 = await inStock();
const s3 = await rpc(U.coadmin, 'sell_laptop', { p_laptop_id: L3.id, p_price: 29500, p_paid: 15000, p_method: 'Cash',
  p_lead_source: 'Instagram', p_name: 'Mohammed Irfan', p_mobile: '+91 98000 00003', p_warranty_months: 6 });
eq(s3.balance, 14500, 'balance ₹14,500');
eq(await inStock(), before3 - 1, 'stock goes down by 1');
const p3 = await rpc(U.coadmin, 'add_sale_payment', { p_sale_id: s3.sale_id, p_amount: 5000, p_method: 'UPI', p_ref: 'UTR123' });
eq(p3.balance, 9500, 'after ₹5,000 UPI the balance is ₹9,500');
const pays3 = (await rpc(U.coadmin, 'get_laptop', { p_code: L3.code })).sale.payments;
ok(pays3.length === 2 && pays3[1].method === 'UPI' && pays3[1].ref === 'UTR123', 'both payments listed, with method and ref');
const e3 = await rpcErr(U.coadmin, 'add_sale_payment', { p_sale_id: s3.sale_id, p_amount: 9501, p_method: 'Cash' });
ok(e3 && /more than the balance/.test(e3.message), 'cannot pay more than the balance');
const e3s = await rpcErr(U.staff, 'add_sale_payment', { p_sale_id: s3.sale_id, p_amount: 100, p_method: 'Cash' });
ok(e3s, 'staff cannot record a later customer payment');
const e3d = await rpcErr(U.coadmin, 'sell_laptop', { p_laptop_id: L3.id, p_price: 1000, p_lead_source: 'OLX', p_paid: 1000, p_method: 'Cash' });
ok(e3d && /already sold/.test(e3d.message), 'a laptop can never be sold twice');

// ---------- Test 4: exchange ----------
console.log('\nTest 4: exchange');
const L4 = await lap(lot1.codes[3]);
await passAll(U.admin, L4.id);
const s4 = await rpc(U.coadmin, 'sell_laptop', { p_laptop_id: L4.id, p_price: 20000, p_paid: 10000, p_method: 'UPI',
  p_lead_source: 'Walk-in', p_name: 'Priya Nair', p_mobile: '9800000004', p_exchange_model: 'HP 15 i3 7th', p_exchange_value: 5000 });
eq(s4.balance, 5000, '₹20,000 − ₹5,000 exchange − ₹10,000 UPI leaves ₹5,000');
eq(s4.exchange_code, `00-01-${MM}-${YY}-001`, 'exchange laptop gets 00-01-MM-YY-001');
const X4 = await lap(s4.exchange_code);
eq(X4.status, 'in_stock', 'exchange laptop is in stock');
eq((await one(`select cost from public.laptop_costs where laptop_id = $1`, [X4.id])).cost, '5000.00', 'exchange laptop costs ₹5,000');

// ---------- Test 5: booking ----------
console.log('\nTest 5: booking');
const L5 = await lap(lot1.codes[4]);
await passAll(U.staff, L5.id);
const b5 = await rpc(U.staff, 'book_laptop', { p_laptop_id: L5.id, p_mobile: '9800000005', p_lead_source: 'OLX', p_name: 'Sana Khan', p_agreed_price: 18000, p_advance: 3000, p_method: 'UPI' });
eq((await lap(L5.code)).status, 'booked', 'laptop is booked');
const s5 = await rpc(U.staff, 'complete_booking', { p_booking_id: b5.booking_id, p_price: 18000, p_paid: 15000, p_method: 'Cash' });
eq(s5.balance, 0, 'advance + ₹15,000 clears ₹18,000');
const pays5 = (await rpc(U.admin, 'get_laptop', { p_code: L5.code })).sale.payments;
ok(pays5.length === 2 && +pays5[0].amount === 3000 && +pays5[1].amount === 15000, 'two payments on the sale (₹3,000 and ₹15,000)');
const m5 = await rpc(U.admin, 'money_day', { p_date: today });
eq(m5.ins.filter(x => /Sana Khan/.test(x.t)).reduce((s, x) => s + +x.amt, 0), 18000, 'advance counted once in Today\'s money');

// ---------- Test 6: return ----------
console.log('\nTest 6: return with ₹12,000 refund');
const L6 = await lap(lot1.codes[5]);
await passAll(U.admin, L6.id);
const s6 = await rpc(U.admin, 'sell_laptop', { p_laptop_id: L6.id, p_price: 15000, p_paid: 15000, p_method: 'Cash', p_lead_source: 'Octo', p_name: 'Ravi', p_mobile: '9800000006' });
const e6 = await rpcErr(U.coadmin, 'return_sale', { p_sale_id: s6.sale_id, p_refund: 12000, p_method: 'Cash' });
ok(e6 && /Only the admin/.test(e6.message), 'co-admin cannot process a return');
await rpc(U.admin, 'return_sale', { p_sale_id: s6.sale_id, p_refund: 12000, p_method: 'Cash', p_note: 'screen issue' });
const m6 = await rpc(U.admin, 'money_day', { p_date: today });
ok(m6.outs.some(x => +x.amt === 12000 && /Refund to Ravi/.test(x.t)), '₹12,000 refund is money out in Today\'s money');
eq((await lap(L6.code)).status, 'in_stock', 'laptop is back in stock');
const r6 = await rpc(U.admin, 'get_laptop', { p_code: L6.code });
ok(r6.sale === null && r6.returns.length === 1 && +r6.returns[0].refund === 12000, 'old sale kept in history as returned');

// ---------- Test 7: profit and cost privacy ----------
console.log('\nTest 7: profit ₹8,150 and cost privacy');
const lot7 = await rpc(U.coadmin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 2, p_bought_on: today,
  p_lines: [{ brand: 'Lenovo', model: 'T480', processor: 'i5', gen: 8, ram_gb: 16, storage_type: 'SSD', storage_gb: 512, qty: 1, cost: 20000 }] });
const L7 = await lap(lot7.codes[0]);
await rpc(U.staff, 'add_repair', { p_laptop_id: L7.id, p_work: 'SSD changed', p_amount: 1000 });
await rpc(U.staff, 'add_repair', { p_laptop_id: L7.id, p_work: 'Battery', p_amount: 350 });
eq(await rpc(U.coadmin, 'safe_price', { p_laptop_id: L7.id }), 21350, 'co-admin gets only the floor price (₹21,350)');
ok(await rpcErr(U.staff, 'safe_price', { p_laptop_id: L7.id }), 'staff cannot get the floor price');
await passAll(U.coadmin, L7.id);
const eStaffLow = await rpcErr(U.staff, 'sell_laptop', { p_laptop_id: L7.id, p_price: 21000, p_paid: 21000, p_method: 'Cash', p_lead_source: 'OLX' });
ok(eStaffLow && /too low/.test(eStaffLow.message), 'staff price below the floor is refused');
const s7 = await rpc(U.coadmin, 'sell_laptop', { p_laptop_id: L7.id, p_price: 29500, p_paid: 29500, p_method: 'UPI', p_lead_source: 'Lead Matrix' });
eq((await rpc(U.admin, 'get_laptop', { p_code: L7.code })).sale.profit, 8150, 'admin sees profit ₹8,150');
for (const t of ['laptop_costs', 'lot_line_costs', 'supplier_payments', 'debts', 'shop_expenses'])
  eq((await as(U.coadmin, `select count(*) n from public.${t}`)).rows[0].n, 0, `co-admin reads 0 rows from ${t}`);
const snapC = JSON.stringify(await rpc(U.coadmin, 'get_snapshot'));
const leaked = snapC.match(/"(cost|full_cost|lot_share|profit|line_cost|bought|paid_to_supplier|gross|net|cost_missing)":/g);
ok(!leaked && /"stock_value":null/.test(snapC) && /"debts":\[\]/.test(snapC), 'co-admin snapshot has no cost or profit fields', leaked);
ok(!/"profit"|"cost"/.test(JSON.stringify(await rpc(U.coadmin, 'get_laptop', { p_code: L7.code }))), 'co-admin get_laptop has no cost or profit');
ok(!/"gross"|"net"/.test(JSON.stringify(await rpc(U.coadmin, 'report_year', { p_year: +today.slice(0, 4) }))), 'co-admin report has no profit');
ok(await rpcErr(U.coadmin, 'lot_pnl'), 'co-admin cannot open Lot P&L');
const snapS = await rpc(U.staff, 'get_snapshot');
ok(snapS.suppliers.length === 0 && snapS.activity.length === 0 && snapS.lots.every(l => l.supplier_name === null), 'staff snapshot hides suppliers and activity');
eq((await as(U.staff, `select count(*) n from public.suppliers`)).rows[0].n, 0, 'staff reads 0 suppliers');
ok(await rpcErr(U.staff, 'report_year', { p_year: 2026 }), 'staff cannot open reports');
ok(await rpcErr(U.staff, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 9, p_bought_on: today, p_lines: [{ qty: 1, is_mixed: true }] }), 'staff cannot add lots');

// ---------- Test 8: sync signal ----------
console.log('\nTest 8: live sync signal');
const lastLog = await one(`select message, actor_name from public.activity_log where action = 'sale' order by id desc limit 1`);
ok(/Sold .* to Lead Matrix customer for ₹29,500/.test(lastLog.message) && lastLog.actor_name === 'Raheem', 'a sale writes an activity line with the person\'s name', lastLog.message);
eq((await as(U.coadmin, `select count(*) n from public.activity_log where action = 'sale'`)).rows[0].n > 0, true, 'co-admin can receive the sale line (Realtime uses the same rule)');
eq((await as(U.staff, `select count(*) n from public.activity_log`)).rows[0].n, 0, 'staff sees no activity');
eq((await as(U.coadmin, `select count(*) n from public.activity_log where admin_only`)).rows[0].n, 0, 'co-admin never sees admin-only lines');
console.log('  NOTE  delivery from phone A to phone B needs real Supabase Realtime; checked by hand in Phase 8');

// ---------- Test 9: scanner lookups ----------
console.log('\nTest 9: sticker lookups');
eq((await rpc(U.staff, 'get_laptop', { p_code: lot1.codes[0] })).code, lot1.codes[0], 'scanned code opens the right laptop');
eq((await rpc(U.staff, 'get_laptop', { p_code: lot1.codes[0].replace(/-/g, '') })).code, lot1.codes[0], 'typed 11 digits open it');
eq((await rpc(U.staff, 'get_laptop', { p_code: ' ' + lot1.codes[0].toLowerCase() + '\n' })).code, lot1.codes[0], 'pasted text with spaces opens it');
eq(await rpc(U.staff, 'get_laptop', { p_code: '99-99-99-99-999' }), null, 'unknown code returns nothing (app shows a message)');
ok((await rpc(U.staff, 'search_laptops', { p_q: '0101' })).length >= 20, 'partial digits list matches');

// ---------- extra checks ----------
console.log('\nExtra checks');
// lot expenses, fitted parts, no double counting
const lotM = await rpc(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 3, p_bought_on: today, p_kind: 'purchase',
  p_lines: [{ is_mixed: true, qty: 4, cost: 40000 }] });
const ex = await rpc(U.coadmin, 'add_lot_expense', { p_lot_id: lotM.lot_id, p_type: 'Charger', p_count: 4, p_amount: 1200, p_method: 'Cash' });
const LM = await lap(lotM.codes[0]);
const fit = await rpc(U.staff, 'add_repair', { p_laptop_id: LM.id, p_work: '', p_lot_expense_id: ex.lot_expense_id });
eq(fit.amount, 300, 'a fitted charger costs one unit (₹300)');
const shares = await one(`select sum(private.lot_share(id) + private.repairs_of(id)) s from public.laptops where lot_id = $1`, [lotM.lot_id]);
eq(+(+shares.s).toFixed(2), 1200, 'the lot expense is counted exactly once across the lot');
const lj = (await rpc(U.coadmin, 'get_snapshot')).lots.find(l => l.id === lotM.lot_id);
eq(lj.expenses[0].units_left, 3, 'units left: 3 of 4');
ok(await rpcErr(U.admin, 'delete_lot_expense', { p_id: ex.lot_expense_id }), 'cannot delete an expense with fitted parts');
// cost missing
const lotO = await rpc(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 4, p_bought_on: today, p_kind: 'opening', p_note: 'Excel lot 786',
  p_lines: [{ is_mixed: true, qty: 2 }] });
const snapA = await rpc(U.admin, 'get_snapshot');
eq(snapA.lots.find(l => l.id === lotO.lot_id).cost_missing, 2, 'opening lot shows 2 laptops with cost missing');
ok(snapA.stock_value.cost_missing >= 2, 'stock value counts laptops with cost missing');
const LO = await lap(lotO.codes[0]); await passAll(U.admin, LO.id);
const sO = await rpc(U.admin, 'sell_laptop', { p_laptop_id: LO.id, p_price: 9000, p_paid: 9000, p_method: 'UPI', p_lead_source: 'OLX' });
eq((await rpc(U.admin, 'get_laptop', { p_code: LO.code })).sale.profit, null, 'profit shows as missing, not a wrong number');
const lineO = snapA.lots.find(l => l.id === lotO.lot_id).lines[0].id;
await rpc(U.admin, 'set_line_cost', { p_line_id: lineO, p_cost: 13000 });
eq((await rpc(U.admin, 'get_laptop', { p_code: LO.code })).sale.profit, 2500, 'after the admin fills the cost, profit appears (₹9,000 − ₹6,500)');
// optional name and mobile
const L10 = await lap(lot1.codes[10]); await passAll(U.admin, L10.id);
const eW = await rpcErr(U.coadmin, 'sell_laptop', { p_laptop_id: L10.id, p_price: 10000, p_paid: 10000, p_method: 'UPI', p_lead_source: 'OLX', p_warranty_months: 3 });
ok(eW && /mobile number to give a warranty/.test(eW.message), 'warranty needs a mobile');
const eD = await rpcErr(U.coadmin, 'sell_laptop', { p_laptop_id: L10.id, p_price: 10000, p_paid: 4000, p_method: 'UPI', p_lead_source: 'OLX' });
ok(eD && /money is still due/.test(eD.message), 'a balance needs a mobile');
const eL = await rpcErr(U.coadmin, 'sell_laptop', { p_laptop_id: L10.id, p_price: 10000, p_paid: 10000, p_method: 'UPI' });
ok(eL && /came from/.test(eL.message), 'lead source is required');
await rpc(U.coadmin, 'sell_laptop', { p_laptop_id: L10.id, p_price: 10000, p_paid: 10000, p_method: 'UPI', p_lead_source: 'OLX' });
ok(true, 'paid-in-full sale with no name or mobile is allowed');
// bulk sale for a dealer
const ids = [];
for (const c of lot1.codes.slice(11, 14)) { const l = await lap(c); await passAll(U.admin, l.id); ids.push(l.id); }
const bk = await rpc(U.coadmin, 'sell_laptops_bulk', { p_laptop_ids: ids, p_price_each: 11000, p_total_paid: 25000, p_method: 'UPI', p_name: 'Shahid', p_mobile: '9800000011' });
eq(bk.balance, 8000, 'bulk sale of 3 at ₹11,000 with ₹25,000 paid leaves ₹8,000');
const bpaid = (await db.query(`select private.sale_paid(s.id) p from public.sales s where s.bulk_group = $1 order by array_position($2::uuid[], s.laptop_id)`, [bk.bulk_group, `{${ids.join(',')}}`])).rows.map(r => +r.p);
eq(bpaid.join(','), '11000,11000,3000', 'bulk payment shared in the order ticked');
const rc = await rpc(U.coadmin, 'receive_customer_payment', { p_mobile: '98000 00011', p_amount: 8000, p_method: 'Cash' });
eq(rc.balance, 0, 'customer payment clears the oldest balance');
// undo sale
const L15 = await lap(lot1.codes[15]); await passAll(U.admin, L15.id);
const s15 = await rpc(U.admin, 'sell_laptop', { p_laptop_id: L15.id, p_price: 10000, p_paid: 6000, p_method: 'Cash', p_lead_source: 'OLX', p_mobile: '9800000015' });
await rpc(U.admin, 'undo_sale', { p_sale_id: s15.sale_id, p_reason: 'wrong laptop' });
const u15 = await one(`select count(*) n, sum(amount) s from public.sale_payments where sale_id = $1`, [s15.sale_id]);
ok(+u15.n === 2 && +u15.s === 0, 'undo keeps the payment and adds a reversal');
eq((await lap(L15.code)).status, 'in_stock', 'undone laptop is back in stock');
// payments can't be edited or deleted
let blocked = false;
try { await db.query(`delete from public.sale_payments where sale_id = $1`, [s3.sale_id]); } catch (e) { blocked = /cannot be changed/.test(e.message); }
ok(blocked, 'payments cannot be deleted, even by the database owner');
const eUp = await (async () => { try { await as(U.coadmin, `update public.laptops set status = 'in_stock' where id = $1`, [L3.id]); return null; } catch (e) { return e; } })();
ok(eUp && /permission denied/.test(eUp.message), 'nobody can change a laptop status directly');
await as(U.staff, `update public.laptops set ram_gb = 16, notes = 'small scratch' where id = $1`, [L10.id]);
eq((await lap(L10.code)).shorthand, 'Dell i5 8th 16/256', 'staff can edit specs; shorthand updates');
// idempotency
const ref = '20000000-0000-0000-0000-000000000001';
await rpc(U.coadmin, 'add_sale_payment', { p_sale_id: s4.sale_id, p_amount: 1000, p_method: 'Cash', p_client_ref: ref });
const again = await rpc(U.coadmin, 'add_sale_payment', { p_sale_id: s4.sale_id, p_amount: 1000, p_method: 'Cash', p_client_ref: ref });
ok(again.repeat === true, 'a double-tapped save is not recorded twice');
eq((await one(`select count(*) n from public.sale_payments where sale_id = $1 and method = 'Cash'`, [s4.sale_id])).n, 1, 'only one ₹1,000 payment exists');
// shop expenses and Liabilities
await rpc(U.admin, 'add_debt', { p_name: 'Shop rent November', p_type: 'Shop rent', p_amount: 18000 });
const eR = await rpcErr(U.admin, 'add_shop_expense', { p_type: 'Rent', p_amount: 18000, p_method: 'Cash' });
ok(eR && /Liabilities/.test(eR.message), 'rent cannot be entered twice while it is open in Liabilities');
const debtId = (await one(`select id from public.debts limit 1`)).id;
await rpc(U.admin, 'pay_debt', { p_debt_id: debtId, p_amount: 18000, p_method: 'Bank' });
await rpc(U.admin, 'add_shop_expense', { p_type: 'Salary', p_amount: 12000, p_method: 'Cash' });
const se = await rpc(U.admin, 'shop_expense_list', { p_from: today, p_to: today });
ok(se.length === 2 && se.some(x => x.from_liabilities && +x.amount === 18000), 'rent paid in Liabilities shows in Shop expenses, marked from Liabilities');
const rep = await rpc(U.admin, 'report_year', { p_year: +today.slice(0, 4) });
const mrow = rep.months[+MM - 1];
eq(mrow.shop, 30000, 'month shop expenses ₹30,000');
eq(+(mrow.gross - mrow.shop).toFixed(2), mrow.net, 'net profit = gross − shop expenses');
// co-admin's Today's money: business payments combined, no names, totals still match
await rpc(U.admin, 'pay_supplier', { p_supplier_id: sup.id, p_amount: 5000, p_method: 'Cash', p_ref: 'cheque 11' });
await rpc(U.admin, 'add_shop_expense', { p_type: 'Internet', p_amount: 700, p_method: 'UPI', p_note: 'Airtel' });
const mA = await rpc(U.admin, 'money_day', { p_date: today });
const mC = await rpc(U.coadmin, 'money_day', { p_date: today });
const bizC = mC.outs.filter(x => x.t === 'Business payments (by admin)');
ok(bizC.length > 0 && !JSON.stringify(mC.outs).match(/Supplier|Ali Traders|Shop rent|Shop:|Airtel|Salary/),
   'co-admin sees supplier, Liabilities and shop payments only as "Business payments (by admin)"', JSON.stringify(mC.outs));
eq(bizC.map(x => x.m).length, new Set(bizC.map(x => x.m)).size, 'one combined line per payment method');
const byM = (a, m) => a.outs.filter(x => x.m === m).reduce((s, x) => s + +x.amt, 0);
ok(['Cash', 'UPI', 'Bank'].every(m => byM(mA, m) === byM(mC, m)), 'cash drawer totals are the same for admin and co-admin',
   ['Cash', 'UPI', 'Bank'].map(m => `${m} ${byM(mA, m)}/${byM(mC, m)}`).join(' '));
ok(mA.outs.some(x => x.t === 'Supplier Ali Traders' && +x.amt === 5000), 'admin still sees each payment in full');
// staff cancels a booking: no refund, the advance is held for admin or co-admin
const bookAs = async (code, mob) => { const l = await lap(code);
  return [l, await rpc(U.staff, 'book_laptop', { p_laptop_id: l.id, p_mobile: mob, p_lead_source: 'OLX', p_name: 'Imran', p_advance: 2000, p_method: 'UPI' })]; };
const [L16, b16] = await bookAs(lot1.codes[16], '9800000016');
const eSR = await rpcErr(U.staff, 'cancel_booking', { p_booking_id: b16.booking_id, p_refund: true });
ok(eSR && /Only the admin or co-admin can refund/.test(eSR.message), 'staff cannot refund an advance');
const c16 = await rpc(U.staff, 'cancel_booking', { p_booking_id: b16.booking_id });
eq(c16.advance_status, 'held', 'staff cancel leaves the advance held');
eq((await lap(L16.code)).status, 'in_stock', 'the laptop goes back on sale straight away');
eq((await one(`select count(*) n from public.refunds where booking_id = $1`, [b16.booking_id])).n, 0, 'no refund is made by staff');
ok((await rpc(U.coadmin, 'get_snapshot')).held_advances.some(h => h.booking_id === b16.booking_id && +h.advance === 2000), 'co-admin sees the held ₹2,000 advance');
eq((await rpc(U.staff, 'get_snapshot')).held_advances.length, 0, 'staff does not get the held list');
ok(await rpcErr(U.staff, 'settle_held_advance', { p_booking_id: b16.booking_id, p_refund: true }), 'staff cannot decide on a held advance');
await rpc(U.coadmin, 'settle_held_advance', { p_booking_id: b16.booking_id, p_refund: true });
ok((await rpc(U.admin, 'money_day', { p_date: today })).outs.some(x => +x.amt === 2000 && /Advance back to Imran/.test(x.t)), 'co-admin refund shows as money out');
ok(await rpcErr(U.coadmin, 'settle_held_advance', { p_booking_id: b16.booking_id, p_refund: false }), 'an advance cannot be decided twice');
const [, b17] = await bookAs(lot1.codes[17], '9800000017');
await rpc(U.staff, 'cancel_booking', { p_booking_id: b17.booking_id });
await rpc(U.admin, 'settle_held_advance', { p_booking_id: b17.booking_id, p_refund: false });
const s17 = await one(`select advance_status, (select count(*) from public.refunds where booking_id = $1) n from public.bookings where id = $1`, [b17.booking_id]);
ok(s17.advance_status === 'kept' && +s17.n === 0, 'admin can keep a held advance (no refund)');
ok(!(await rpc(U.coadmin, 'get_snapshot')).held_advances.length, 'nothing is left waiting');
const [, b18] = await bookAs(lot1.codes[18], '9800000018');
eq((await rpc(U.coadmin, 'cancel_booking', { p_booking_id: b18.booking_id, p_refund: false })).advance_status, 'kept', 'co-admin cancel without refund keeps the advance');

// ---------- service partners ----------
console.log('\nService partners');
ok(await rpcErr(U.staff, 'save_service_partner', { p_name: 'X' }), 'staff cannot add a service partner');
const pt = await rpc(U.coadmin, 'save_service_partner', { p_name: 'Ravi', p_mobile: '98450 12345', p_shop_name: 'Ravi Chip Repair', p_skills: ['Chip-level', 'Screen'] });
const L19 = await lap(lot1.codes[19]); await passAll(U.admin, L19.id);
const g19 = await rpc(U.staff, 'give_for_service', { p_laptop_id: L19.id, p_partner_id: pt.partner_id, p_issues: ['Screen'], p_note: 'lines on screen' });
eq(g19.kind, 'stock', 'an in-stock laptop goes as a stock laptop');
eq((await lap(L19.code)).status, 'at_service', 'status becomes At service');
const eSvc = await rpcErr(U.admin, 'sell_laptop', { p_laptop_id: L19.id, p_price: 20000, p_paid: 20000, p_method: 'Cash', p_lead_source: 'OLX', p_override_tests: true });
ok(eSvc && /This laptop is with Ravi Chip Repair since \d\d\/\d\d\/\d{4}/.test(eSvc.message), 'a laptop at service cannot be sold', eSvc?.message);
ok(await rpcErr(U.admin, 'book_laptop', { p_laptop_id: L19.id, p_mobile: '9800000019', p_lead_source: 'OLX' }), 'a laptop at service cannot be booked');
ok(await rpcErr(U.admin, 'sell_laptops_bulk', { p_laptop_ids: [L19.id], p_price_each: 20000, p_total_paid: 20000, p_method: 'Cash', p_mobile: '9800000019' }), 'a laptop at service cannot be bulk sold');
ok(await rpcErr(U.staff, 'give_for_service', { p_laptop_id: L19.id, p_partner_id: pt.partner_id, p_issues: ['Screen'] }), 'cannot be given twice');
const svcLog = await one(`select message from public.activity_log where action = 'service_out' order by id desc limit 1`);
eq(svcLog.message, `Worker gave ${L19.code} to Ravi Chip Repair for screen`, 'activity reads "Worker gave … to Ravi Chip Repair for screen"');
const pdS = await rpc(U.staff, 'partner_detail', { p_partner_id: pt.partner_id });
ok(pdS.with_them.length === 1 && pdS.with_them[0].code === L19.code && pdS.money === undefined, 'partner page shows 1 laptop with them, no money for staff');
const costBefore = +(await rpc(U.admin, 'get_laptop', { p_code: L19.code })).full_cost;
const eStaffCharge = await rpcErr(U.staff, 'receive_from_service', { p_job_id: g19.job_id, p_outcome: 'fixed', p_charge: 1200 });
ok(eStaffCharge && /Staff cannot enter service charges/.test(eStaffCharge.message), 'staff cannot enter a charge');
const eCoPay = await rpcErr(U.coadmin, 'receive_from_service', { p_job_id: g19.job_id, p_outcome: 'fixed', p_charge: 1200, p_paid_now: true });
ok(eCoPay && /Only the admin can pay/.test(eCoPay.message), 'co-admin cannot pay the partner');
const r19 = await rpc(U.staff, 'receive_from_service', { p_job_id: g19.job_id, p_outcome: 'fixed', p_work_done: 'screen cable changed' });
ok(r19.charge_missing === true, 'staff receive leaves the charge missing');
eq((await lap(L19.code)).status, 'in_stock', 'stock laptop goes back to In stock');
ok((await rpc(U.coadmin, 'service_jobs_missing_charge')).some(j => j.id === g19.job_id), 'co-admin sees the job waiting for a charge');
ok((await rpc(U.admin, 'get_laptop', { p_code: L19.code })).service_charge_missing === true, 'admin sees "charge missing" on the laptop');
await rpc(U.coadmin, 'set_service_charge', { p_job_id: g19.job_id, p_charge: 1200 });
ok(await rpcErr(U.coadmin, 'set_service_charge', { p_job_id: g19.job_id, p_charge: 100 }), 'co-admin cannot change a charge once entered');
const costAfter = +(await rpc(U.admin, 'get_laptop', { p_code: L19.code })).full_cost;
eq(costAfter - costBefore, 1200, 'stock laptop cost goes up by ₹1,200');
const s19 = await rpc(U.admin, 'sell_laptop', { p_laptop_id: L19.id, p_price: 20000, p_paid: 20000, p_method: 'Cash', p_lead_source: 'OLX' });
eq((await rpc(U.admin, 'get_laptop', { p_code: L19.code })).sale.profit, +(20000 - costBefore - 1200).toFixed(2), 'profit is ₹1,200 lower');
for (const t of ['service_charges', 'service_payments']) eq((await as(U.staff, `select count(*) n from public.${t}`)).rows[0].n, 0, `staff reads 0 rows from ${t}`);
eq((await as(U.coadmin, `select count(*) n from public.service_charges`)).rows[0].n, 0, 'co-admin reads 0 rows from service_charges');
const hS = JSON.stringify(await rpc(U.staff, 'get_laptop', { p_code: L19.code }));
ok(!/"charge"|"charge_entered"|"service_cost"|"owed"/.test(hS), 'staff sees no charges on the laptop');
ok(!/"owed"/.test(JSON.stringify((await rpc(U.coadmin, 'get_snapshot')).partners)), 'co-admin sees no partner totals');
ok(await rpcErr(U.coadmin, 'pay_service_partner', { p_partner_id: pt.partner_id, p_amount: 100, p_method: 'Cash' }), 'co-admin cannot pay partners');
// warranty job: sold laptop L3 (balance still due)
const prof3 = (await rpc(U.admin, 'get_laptop', { p_code: L3.code })).sale.profit;
const g3 = await rpc(U.staff, 'give_for_service', { p_laptop_id: L3.id, p_partner_id: pt.partner_id, p_issues: ['Keyboard'] });
eq(g3.kind, 'warranty', 'a sold laptop goes as a warranty laptop');
ok(await rpcErr(U.admin, 'return_sale', { p_sale_id: s3.sale_id, p_refund: 0 }), 'a sold laptop at service cannot be returned');
await rpc(U.admin, 'receive_from_service', { p_job_id: g3.job_id, p_outcome: 'fixed', p_charge: 800, p_paid_now: true, p_method: 'Cash', p_ref: 'cash' });
eq((await lap(L3.code)).status, 'sold', 'warranty laptop goes back to Sold');
eq((await rpc(U.admin, 'get_laptop', { p_code: L3.code })).sale.profit, prof3, 'a warranty job does not change the profit of the original sale');
const repS = await rpc(U.admin, 'report_year', { p_year: +today.slice(0, 4) });
const mS = repS.months[+MM - 1];
ok(+mS.warranty === 800 && +mS.service_stock === 1200, 'report: stock service ₹1,200 and warranty repairs ₹800, separately', JSON.stringify(mS));
eq(+(mS.gross - mS.shop - mS.warranty).toFixed(2), mS.net, 'net profit takes off warranty repairs');
ok((await rpc(U.admin, 'money_day', { p_date: today })).outs.some(x => x.t === 'Service: Ravi Chip Repair' && +x.amt === 800), 'service payment is money out');
ok(!JSON.stringify((await rpc(U.coadmin, 'money_day', { p_date: today })).outs).includes('Service:'), 'co-admin sees it only inside Business payments');
const pdA = await rpc(U.admin, 'partner_detail', { p_partner_id: pt.partner_id });
ok(+pdA.money.charges === 2000 && +pdA.money.paid === 800 && +pdA.money.owed === 1200, 'partner page money: ₹2,000 charges, ₹800 paid, ₹1,200 owed', JSON.stringify(pdA.money));
eq((await rpc(U.admin, 'get_snapshot')).service_owed, 1200, 'Home: owed to service partners ₹1,200');
ok(await rpcErr(U.admin, 'pay_service_partner', { p_partner_id: pt.partner_id, p_amount: 1300, p_method: 'Cash' }), 'cannot pay more than is owed');
await rpc(U.admin, 'pay_service_partner', { p_partner_id: pt.partner_id, p_amount: 1200, p_method: 'UPI', p_ref: 'UTR9' });
eq((await rpc(U.admin, 'get_snapshot')).service_owed, 0, 'after paying, nothing is owed');
// partner page count with several laptops out, one overdue
const back5 = (await one(`select (private.today() - 5)::text d`)).d, back1 = (await one(`select (private.today() - 1)::text d`)).d;
const lotS = await rpc(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 5, p_bought_on: back5, p_lines: [{ is_mixed: true, qty: 3, cost: 30000 }] });
for (const c of lotS.codes.slice(0, 2)) await rpc(U.staff, 'give_for_service', { p_laptop_id: (await lap(c)).id, p_partner_id: pt.partner_id, p_issues: ['Chip-level'], p_given_on: back5, p_expected_on: back1 });
const pd2 = await rpc(U.coadmin, 'partner_detail', { p_partner_id: pt.partner_id });
eq(pd2.with_them.length, 2, 'partner page counts 2 laptops with them now');
ok(pd2.with_them.every(j => j.overdue && j.days_out === 5), 'past the expected date: marked overdue, 5 days out');
ok(pd2.history.sent === 4 && pd2.history.returned === 2 && pd2.history.fixed === 2, 'history: 4 sent, 2 returned, 2 fixed', JSON.stringify(pd2.history));
eq((await rpc(U.staff, 'get_snapshot')).partners.find(p => p.id === pt.partner_id).out_count, 2, 'partner list shows 2 out');

// ---------- invoices, warranty QR, notes ----------
console.log('\nInvoices');
const invAll = (await db.query(`select invoice_no from public.sales where invoice_no is not null`)).rows.map(r => r.invoice_no);
ok(invAll.length > 0 && new Set(invAll.filter((_, i, a) => true)).size >= 1 && Math.min(...invAll) === 58, 'invoice numbers start at INV-58 (after the dealer\'s INV-57)', String(Math.min(...invAll)));
const lotI = await rpc(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 6, p_bought_on: today, p_lines: [{ is_mixed: true, qty: 8, cost: 80000 }] });
const idsI = []; for (const c of lotI.codes) { const l = await lap(c); await passAll(U.admin, l.id); idsI.push(l.id); }
const before6 = +(await one(`select invoice_next from public.settings`)).invoice_next;
const par = await Promise.all(idsI.slice(0, 6).map((id, i) => rpc(i % 2 ? U.coadmin : U.staff, 'sell_laptop', { p_laptop_id: id, p_price: 15000, p_paid: 15000, p_method: 'UPI', p_lead_source: 'OLX' })));
const nos = par.map(r => r.invoice_no).sort((a, b) => a - b);
ok(new Set(nos).size === 6 && nos.at(-1) - nos[0] === 5 && nos[0] === before6, '6 sales at the same time from two phones get 6 different, consecutive invoice numbers', nos.join(','));
let dupInv = null; try { await db.query(`insert into public.invoices (no, issued_on) values ($1, current_date)`, [nos[0]]); } catch (e) { dupInv = e.message; }
ok(dupInv && /duplicate key/.test(dupInv), 'the database refuses a repeated invoice number');
const eLow = await rpcErr(U.admin, 'save_settings', { p_shop_name: 'First Choice Laptops', p_phone: '', p_addr: '', p_default_warranty_months: 6, p_old_days: 60, p_cloud_name: '', p_upload_preset: '', p_invoice_next: nos[0] });
ok(eLow && /already used/.test(eLow.message), 'the next invoice number cannot be set to one already used');
eq((await rpc(U.coadmin, 'get_snapshot')).settings.bill_print_bw, true, 'bills print in black and white by default');
await rpc(U.admin, 'save_settings', { p_shop_name: 'First Choice Laptops', p_phone: '', p_addr: '', p_default_warranty_months: 6, p_old_days: 60, p_cloud_name: '', p_upload_preset: '', p_bill_print_bw: false });
eq((await rpc(U.admin, 'get_snapshot')).settings.bill_print_bw, false, 'the admin can switch black-and-white printing off');
await rpc(U.admin, 'save_settings', { p_shop_name: 'First Choice Laptops', p_phone: '', p_addr: '', p_default_warranty_months: 6, p_old_days: 60, p_cloud_name: '', p_upload_preset: '', p_bill_print_bw: true });
const bkI = await rpc(U.admin, 'sell_laptops_bulk', { p_laptop_ids: idsI.slice(6, 8), p_price_each: 12000, p_total_paid: 24000, p_method: 'Cash', p_mobile: '9800000088', p_name: 'Kalu', p_note: 'dealer cash' });
eq((await one(`select count(distinct invoice_no) n, count(*) c from public.sales where bulk_group = $1`, [bkI.bulk_group])).n, 1, 'a bulk sale is one bill (one invoice number)');

console.log('\nWarranty QR');
const wl = await rpc(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 7, p_bought_on: '2026-09-01', p_lines: [{ brand: 'HP', model: '240 G3', processor: 'i3', gen: 4, ram_gb: 8, storage_type: 'HDD', storage_gb: 320, qty: 1, cost: 6000 }] });
const LW = await lap(wl.codes[0]); await passAll(U.admin, LW.id);
const sW = await rpc(U.coadmin, 'sell_laptop', { p_laptop_id: LW.id, p_price: 8300, p_paid: 8300, p_method: 'Cash', p_lead_source: 'Walk-in', p_name: 'Secret Customer', p_mobile: '9876500000',
  p_sold_on: '2026-10-04', p_warranty_months: 3, p_accessory_warranty_months: 12, p_note: 'paid at counter' });
ok(/^[0-9a-f]{64}$/.test(sW.warranty_token), 'every sale gets a long random warranty token (64 characters)');
const asService = async (sql, p) => { await db.exec('set role service_role'); try { return (await db.query(sql, p)).rows[0].r; } finally { await db.exec('reset role'); } };
const wr = await asService(`select public.warranty_lookup($1, 'phone-1') r`, [sW.warranty_token]);
eq(wr.laptop_warranty_end, '2027-01-04', 'laptop warranty end = bill date 04-10-2026 + 3 months = 04-01-2027');
eq(wr.accessory_warranty_end, '2027-10-04', 'charger and battery warranty end = bill date + 12 months');
ok(wr.invoice_no === `INV-${sW.invoice_no}` && wr.code === LW.code && wr.laptop === 'HP i3 4th 8/320 HDD 240 G3' && wr.status === 'Valid', 'warranty check shows invoice, laptop, sticker code and status', JSON.stringify(wr));
const allowed = ['business', 'invoice_no', 'laptop', 'code', 'bill_date', 'laptop_warranty_end', 'accessory_warranty_end', 'laptop_status', 'accessory_status', 'status'];
ok(Object.keys(wr).every(k => allowed.includes(k)) && !/Secret Customer|98765|8300|8,300|counter/.test(JSON.stringify(wr)), 'warranty check returns no customer name, mobile, price or payments');
eq((await asService(`select public.warranty_lookup($1, 'phone-1') r`, ['0'.repeat(64)])).error, 'not_found', 'a wrong token returns "not found"');
eq((await asService(`select public.warranty_lookup($1, 'phone-1') r`, ['abc'])).error, 'not_found', 'a malformed token returns "not found"');
let wDenied = null; try { await as(U.admin, `select public.warranty_lookup($1, 'x')`, [sW.warranty_token]); } catch (e) { wDenied = e.message; }
ok(wDenied && /permission denied/.test(wDenied), 'the app itself cannot call the warranty lookup (only the warranty-check function can)');
let rl; for (let i = 0; i < 21; i++) rl = await asService(`select public.warranty_lookup($1, 'phone-2') r`, [sW.warranty_token]);
eq(rl.error, 'rate_limited', 'more than 20 checks in 10 minutes from one phone are refused');
eq((await rpc(U.staff, 'find_by_warranty_token', { p_token: sW.warranty_token })).code, LW.code, 'scanning the bill\'s warranty QR in the app opens that laptop');
const ii = await rpc(U.staff, 'issue_invoice', { p_sale_id: sW.sale_id });
eq(ii.invoice_no, sW.invoice_no, 'printing the bill again keeps the same invoice number');

console.log('\nNotes on every money movement');
const lotN = await rpc(U.admin, 'create_lot', { p_supplier_id: sup.id, p_lot_no: 8, p_bought_on: today, p_lines: [{ is_mixed: true, qty: 3, cost: 30000 }] });
for (const c of lotN.codes) await passAll(U.admin, (await lap(c)).id);
const L20 = await lap(lotN.codes[0]);
const noteOf = async (tab, where, p) => (await one(`select note from public.${tab} where ${where} order by created_at desc limit 1`, p)).note;
eq(await noteOf('sale_payments', 'sale_id = $1', [sW.sale_id]), 'paid at counter', 'payment at sale');
const bNote = await rpc(U.staff, 'book_laptop', { p_laptop_id: (await lap(lotS.codes[2])).id, p_mobile: '9800000077', p_lead_source: 'OLX', p_advance: 1000, p_method: 'UPI', p_ref: 'UTR1', p_note: 'advance by GPay' });
eq(await noteOf('booking_payments', 'booking_id = $1', [bNote.booking_id]), 'advance by GPay', 'booking advance');
await rpc(U.coadmin, 'cancel_booking', { p_booking_id: bNote.booking_id, p_refund: true, p_note: 'refunded in cash' });
eq(await noteOf('refunds', 'booking_id = $1', [bNote.booking_id]), 'refunded in cash', 'refund of an advance');
const s5n = (await rpc(U.admin, 'get_laptop', { p_code: L5.code })).sale;
eq((await one(`select count(*) n from public.sale_payments where sale_id = $1`, [s5n.id])).n >= 1, true, 'booking-carried payments still present');
const bulkNote = await one(`select note from public.sale_payments p join public.sales s on s.id = p.sale_id where s.bulk_group = $1 limit 1`, [bkI.bulk_group]);
eq(bulkNote.note, 'dealer cash', 'bulk sale payment');
await rpc(U.admin, 'sell_laptop', { p_laptop_id: L20.id, p_price: 20000, p_paid: 5000, p_method: 'Cash', p_lead_source: 'OLX', p_mobile: '9800000066', p_note: 'first part' });
const s20 = (await rpc(U.admin, 'get_laptop', { p_code: L20.code })).sale;
await rpc(U.coadmin, 'add_sale_payment', { p_sale_id: s20.id, p_amount: 2000, p_method: 'UPI', p_ref: 'UTR2', p_note: 'second part' });
await rpc(U.coadmin, 'receive_customer_payment', { p_mobile: '9800000066', p_amount: 3000, p_method: 'Cash', p_note: 'third part' });
const p20 = (await rpc(U.coadmin, 'get_laptop', { p_code: L20.code })).sale.payments.map(p => p.note);
eq(p20.join('|'), 'first part|second part|third part', 'customer payments: at sale, added later, received for the customer (shown under each payment)');
await rpc(U.admin, 'pay_supplier', { p_supplier_id: sup.id, p_amount: 1000, p_method: 'Bank', p_ref: 'NEFT', p_note: 'part of lot 6' });
ok((await rpc(U.admin, 'get_snapshot')).suppliers.find(x => x.id === sup.id).payments.some(p => p.note === 'part of lot 6'), 'supplier payment (on the supplier page)');
const dN = await rpc(U.admin, 'add_debt', { p_name: 'Loan from Salim', p_type: 'Borrowed', p_amount: 10000 });
await rpc(U.admin, 'pay_debt', { p_debt_id: dN.debt_id, p_amount: 2000, p_method: 'Cash', p_note: 'first instalment' });
ok((await rpc(U.admin, 'get_snapshot')).debts.find(x => x.id === dN.debt_id).payments.some(p => p.note === 'first instalment'), 'debt payment (in Liabilities)');
await rpc(U.admin, 'add_shop_expense', { p_type: 'Transport', p_amount: 300, p_method: 'Cash', p_note: 'auto to SP Road' });
await rpc(U.coadmin, 'add_lot_expense', { p_lot_id: lotI.lot_id, p_type: 'SSD', p_count: 2, p_amount: 3600, p_method: 'UPI', p_note: 'from SP Road' });
const gN = await rpc(U.staff, 'give_for_service', { p_laptop_id: (await lap(lotN.codes[1])).id, p_partner_id: pt.partner_id, p_issues: ['Battery'] });
await rpc(U.admin, 'receive_from_service', { p_job_id: gN.job_id, p_outcome: 'fixed', p_charge: 500, p_paid_now: true, p_method: 'UPI', p_note: 'paid on the spot' });
ok((await rpc(U.admin, 'partner_detail', { p_partner_id: pt.partner_id })).money.payments.some(p => p.note === 'paid on the spot'), 'service partner payment (on the partner page)');
const mN = await rpc(U.admin, 'money_day', { p_date: today });
for (const [n, what] of [['part of lot 6', 'supplier'], ['first instalment', 'debt'], ['auto to SP Road', 'shop expense'], ['from SP Road', 'lot expense'], ['paid on the spot', 'service'], ['refunded in cash', 'refund']])
  ok(mN.outs.some(x => x.n === n), `Today's money shows the note on the ${what} payment`);
for (const n of ['second part', 'third part', 'advance by GPay', 'dealer cash']) ok(mN.ins.some(x => x.n === n), `Today's money shows the note "${n}"`);
ok(!(await rpc(U.coadmin, 'money_day', { p_date: today })).outs.some(x => x.n === 'part of lot 6'), 'co-admin does not see notes on business payments');
const actN = await one(`select message from public.activity_log where action = 'payment' order by id desc limit 1`);
ok(/– third part$/.test(actN.message), 'Activity shows the note', actN.message);
// editing a note later (admin only, amount never)
const pid = (await rpc(U.admin, 'get_laptop', { p_code: L20.code })).sale.payments[1].id;
ok(await rpcErr(U.coadmin, 'edit_payment_note', { p_kind: 'sale_payment', p_id: pid, p_note: 'x' }), 'co-admin cannot edit a note');
await rpc(U.admin, 'edit_payment_note', { p_kind: 'sale_payment', p_id: pid, p_note: 'second part, GPay' });
const after20 = (await rpc(U.admin, 'get_laptop', { p_code: L20.code })).sale.payments[1];
ok(after20.note === 'second part, GPay' && +after20.amount === 2000, 'admin edits the note; the amount stays');
ok(/from "second part" to "second part, GPay"/.test((await one(`select message from public.activity_log where action = 'note_edit' order by id desc limit 1`)).message), 'the edit is in Activity with the old text');
let amtBlocked = false; try { await db.query(`update public.sale_payments set amount = 1 where id = $1`, [pid]); } catch (e) { amtBlocked = /cannot be changed/.test(e.message); }
ok(amtBlocked, 'the amount of a payment still cannot be changed');
for (const k of ['booking_payment', 'refund', 'supplier_payment', 'debt_payment', 'service_payment', 'shop_expense', 'lot_expense']) {
  const row = await one(`select id from public.${{ booking_payment: 'booking_payments', refund: 'refunds', supplier_payment: 'supplier_payments', debt_payment: 'debt_payments', service_payment: 'service_payments', shop_expense: 'shop_expenses', lot_expense: 'lot_expenses' }[k]} where note <> '' limit 1`);
  await rpc(U.admin, 'edit_payment_note', { p_kind: k, p_id: row.id, p_note: 'edited ' + k });
}
eq((await one(`select count(*) n from public.activity_log where action = 'note_edit'`)).n, 8, 'notes can be edited on all 8 kinds of money movement');

console.log('\nExtra admin added from the SQL Editor');
const addSql = (await db.query(`select private.admin_add_user_sql('Test Admin', '9123456780', '054321', 'admin') r`)).rows[0].r;
ok(/^Added Test Admin as admin/.test(addSql), 'admin_add_user_sql adds the login', addSql);
const au = await one(`select u.email, u.encrypted_password h, p.role, p.active, p.name from auth.users u join public.profiles p on p.id = u.id where p.mobile = '9123456780'`);
ok(/^919123456780\.[0-9a-f]{8}@fcl\.local$/.test(au.email), 'hidden email with a random part', au.email);
ok(au.h.startsWith('$2a$10$') && !au.h.includes('054321'), 'the PIN is stored only as a bcrypt hash');
eq((await one(`select extensions.crypt('054321', $1) = $1 ok`, [au.h])).ok, true, 'PIN 054321 (with its leading 0) matches the hash');
eq((await one(`select extensions.crypt('54321', $1) = $1 ok`, [au.h])).ok, false, 'PIN 54321 (zero lost) does not match');
ok(au.role === 'admin' && au.active === true && au.name === 'Test Admin', 'profile: admin, active');
eq((await one(`select count(*) n from auth.identities i join auth.users u on u.id = i.user_id where u.email = $1 and i.provider = 'email'`, [au.email])).n, 1, 'email identity created');
ok(/^Nothing done/.test((await db.query(`select private.admin_add_user_sql('Test Admin', '9123456780', '054321', 'admin') r`)).rows[0].r), 'running it twice does nothing and says so');
let addDenied = null; try { await as(U.admin, `select private.admin_add_user_sql('X', '9123456781', '111111', 'admin')`); } catch (e) { addDenied = e.message; }
ok(addDenied && /permission denied/.test(addDenied), 'the app (even the admin) cannot call it');
ok(await (async () => { try { await db.query(`select private.admin_add_user_sql('X', '9123456782', '12345', 'admin')`); return false; } catch (e) { return /exactly 6 digits/.test(e.message); } })(), 'a PIN without its leading 0 is refused');

// session expiry and turned-off users
await db.query(`update public.app_sessions set created_at = now() - interval '8 days' where user_id = $1`, [U.staff.id]);
const eS = await rpcErr(U.staff, 'get_snapshot');
ok(eS && /log in again/.test(eS.message), 'a login older than 7 days can read nothing');
await db.query(`update public.app_sessions set created_at = now() where user_id = $1`, [U.staff.id]);
await db.query(`update public.profiles set active = false where id = $1`, [U.staff.id]);
eq((await as(U.staff, `select count(*) n from public.laptops`)).rows[0].n, 0, 'a turned-off user reads nothing');
ok(await rpcErr(U.staff, 'get_snapshot'), 'a turned-off user cannot call RPCs');
// anon
const eAnon = await (async () => { try { await db.exec(`set role anon`); await db.query(`select public.get_snapshot()`); return null; } catch (e) { return e; } finally { await db.exec('reset role'); } })();
ok(eAnon && /permission denied/.test(eAnon.message), 'not logged in: no access');
// lead report and lot P&L
const lr = await rpc(U.admin, 'lead_report', { p_year: +today.slice(0, 4) });
ok(lr.some(x => x.lead_source === 'Dealer' && x.n === 5), 'lead report counts the 5 dealer sales (3 + the 2 in the invoice test)');
const pnl = await rpc(U.admin, 'lot_pnl');
const p1 = pnl.find(x => x.prefix === `01-01-${MM}-${YY}`);
ok(p1 && p1.status === 'Part sold' && p1.qty === 20, 'Lot P&L shows lot 1 as Part sold', JSON.stringify(p1));

// ---------- backup and restore (run last: restore replaces everything) ----------
console.log('\nAdd laptops to a lot later');
const addSup = await rpc(U.admin, 'add_supplier', { p_name: 'Add Later Traders' });
const addL = await rpc(U.admin, 'create_lot', { p_supplier_id: addSup.id, p_lot_no: 1, p_bought_on: today,
  p_lines: [{ brand: 'Dell', processor: 'i5', qty: 2, cost: 20000 }] });
const addOne = [{ brand: 'Lenovo', processor: 'i5', gen: 8, qty: 1, cost: 9000 }];
ok(await rpcErr(U.staff, 'add_to_lot', { p_lot_id: addL.lot_id, p_lines: addOne }), 'staff cannot add laptops to a lot');
const addRef = '20000000-0000-0000-0000-0000000000ad';
const addR = await rpc(U.coadmin, 'add_to_lot', { p_lot_id: addL.lot_id, p_lines: addOne, p_client_ref: addRef });
eq(addR.codes.join(), `${addL.prefix}-003`, 'the added laptop gets the next sticker number');
await rpc(U.coadmin, 'add_to_lot', { p_lot_id: addL.lot_id, p_lines: addOne, p_client_ref: addRef });
const addSnap = async () => (await rpc(U.admin, 'get_snapshot')).lots.find(x => x.id === addL.lot_id);
const addS1 = await addSnap();
ok(addS1.qty === 3 && addS1.lines.length === 2 && +addS1.cost === 29000, 'a repeated save adds once; lot shows 3 laptops and ₹29,000', JSON.stringify(addS1));
eq((await one(`select min(cost) m from public.laptop_costs c join public.laptops l on l.id = c.laptop_id where l.lot_id = $1 and l.piece_no <= 2`, [addL.lot_id])).m, '10000.00', 'the first laptops keep their cost');
await rpc(U.admin, 'delete_laptop', { p_laptop_id: (await lap(addR.codes[0])).id });
const addR2 = await rpc(U.admin, 'add_to_lot', { p_lot_id: addL.lot_id, p_lines: [{ is_mixed: true, qty: 2 }] });
eq(addR2.codes.join(), `${addL.prefix}-004,${addL.prefix}-005`, 'a deleted laptop\'s sticker number is not used again');
ok((await rpc(U.admin, 'activity_page', {})).some(a => a.message === `Added 2 laptops to lot ${addL.prefix}`), 'Activity says the laptops were added');
ok(/at least one laptop/.test((await rpcErr(U.admin, 'add_to_lot', { p_lot_id: addL.lot_id, p_lines: [] }))?.message || ''), 'adding nothing is refused');
ok(/up to 500/.test((await rpcErr(U.admin, 'add_to_lot', { p_lot_id: addL.lot_id, p_lines: [{ is_mixed: true, qty: 497 }] }))?.message || ''), 'a lot still holds at most 500 laptops');
const addX = await one(`select id from public.lots where kind = 'exchange' limit 1`);
ok(/added from a sale/.test((await rpcErr(U.admin, 'add_to_lot', { p_lot_id: addX.id, p_lines: addOne }))?.message || ''), 'nothing is added to the exchange lot by hand');
await rpc(U.admin, 'delete_lot', { p_lot_id: addL.lot_id, p_confirm: addL.prefix });
ok(/was deleted/.test((await rpcErr(U.admin, 'add_to_lot', { p_lot_id: addL.lot_id, p_lines: addOne }))?.message || ''), 'nothing is added to a deleted lot');
for (const [f, a] of [['public.add_to_lot', 'uuid, jsonb, uuid'], ['private.add_lot_lines', 'uuid, jsonb, date']])
  ok(!(await one(`select has_function_privilege('anon', '${f}(${a})', 'execute') h`)).h, `the public key cannot run ${f}`);

console.log('\nPIN lock: each try is counted before the PIN is checked');
const pinTry = async m => { await db.exec('set role service_role'); try { return (await db.query(`select public.pin_try($1, 5, 15) r`, [m])).rows[0].r; } finally { await db.exec('reset role'); } };
const pinM = '9811100099', pinT = [];
for (let i = 0; i < 6; i++) pinT.push(await pinTry(pinM));
eq(pinT.slice(0, 4).map(x => x.tries_left).join(), '4,3,2,1', 'tries 1 to 4: tries left 4, 3, 2, 1');
ok(pinT[4].locked === false && pinT[4].tries_left === 0 && !!pinT[4].locked_until, 'try 5 may still be checked, and sets the lock at once');
ok(pinT[5].locked === true, 'try 6 is refused without checking the PIN (so guesses sent together stop at 5)');
await db.query(`update public.login_attempts set locked_until = now() - interval '1 minute' where mobile = $1`, [pinM]);
eq((await pinTry(pinM)).tries_left, 4, 'after the 15 minutes the count starts again');
await db.query(`delete from public.login_attempts where mobile = $1`, [pinM]);
eq((await pinTry(pinM)).tries_left, 4, 'a right PIN clears the count (the Edge Function deletes the row)');
for (const r of ['anon', 'authenticated'])
  ok(!(await one(`select has_function_privilege('${r}', 'public.pin_try(text, int, int)', 'execute') h`)).h, `${r} cannot run pin_try (nobody can lock someone else out)`);

console.log('\nRAM and storage "Not available" (0)');
const naL = await rpc(U.admin, 'create_lot', { p_supplier_id: addSup.id, p_lot_no: 2, p_bought_on: today,
  p_lines: [{ brand: 'Dell', processor: 'i5', gen: 8, ram_gb: 0, storage_gb: 0, qty: 1 }] });
const naLap = await lap(naL.codes[0]);
eq(naLap.shorthand, 'Dell i5 8th NA/NA', 'RAM and storage not available: "Dell i5 8th NA/NA"');
ok(/storage_na_check/.test((await rpcErr(U.admin, 'create_lot', { p_supplier_id: addSup.id, p_lot_no: 3, p_bought_on: today,
  p_lines: [{ brand: 'HP', processor: 'i3', storage_type: 'HDD', storage_gb: 0, qty: 1 }] }))?.message || ''), 'storage not available cannot also be SSD or HDD');
ok(await rpcErr(U.admin, 'create_lot', { p_supplier_id: addSup.id, p_lot_no: 3, p_bought_on: today, p_lines: [{ brand: 'HP', processor: 'i3', ram_gb: 5, qty: 1 }] }), 'RAM sizes are still checked');
ok(await rpcErr(U.admin, 'create_lot', { p_supplier_id: addSup.id, p_lot_no: 3, p_bought_on: today, p_lines: [{ brand: 'HP', processor: 'i3', storage_gb: 8, qty: 1 }] }), 'storage sizes are still checked');
await as(U.admin, `update public.laptops set ram_gb = 8, storage_type = 'SSD', storage_gb = 256 where id = $1`, [naLap.id]);
eq((await lap(naL.codes[0])).shorthand, 'Dell i5 8th 8/256', 'specs can be changed from NA to sizes');
await as(U.admin, `update public.laptops set ram_gb = 0, storage_type = null, storage_gb = 0 where id = $1`, [naLap.id]);
const naX = (await rpc(U.admin, 'export_sheets', {})).sheets.find(s => s.name === 'Laptops');
const naCol = n => naX.cols.findIndex(c => c.h === n), naRow = naX.rows.find(r => r[0] === naL.codes[0]);
ok(naRow[naCol('RAM')] === 'NA' && naRow[naCol('Storage')] === 'NA', 'Excel export shows NA, not 0', JSON.stringify(naRow?.slice(0, 9)));
ok(!naX.rows.some(r => /^0 GB/.test(r[naCol('RAM')] || '') || /^0 GB/.test(r[naCol('Storage')] || '')), 'export never shows "0 GB"');
const naL1 = naX.rows.find(r => r[0] === lot1.codes[0]);
ok(naL1[naCol('RAM')] === '8 GB' && naL1[naCol('Storage')] === '256 GB SSD', 'export shows other sizes as "8 GB" and "256 GB SSD"', JSON.stringify(naL1.slice(0, 9)));

console.log('\nDelete, Recently deleted and Restore');
const delDsup = await rpc(U.admin, 'add_supplier', { p_name: 'Delete Test Traders' });
const delDlot = await rpc(U.admin, 'create_lot', { p_supplier_id: delDsup.id, p_lot_no: 1, p_bought_on: today,
  p_lines: [{ brand: 'HP', processor: 'i5', gen: 8, ram_gb: 8, storage_type: 'SSD', storage_gb: 256, qty: 4, cost: 40000 }] });
const delD = await Promise.all(delDlot.codes.map(lap));
const delLineId = delD[0].line_id;
const delLotCost = async () => (await rpc(U.admin, 'get_snapshot')).lots.find(x => x.id === delDlot.lot_id);
const delCostOf = async id => +(await one(`select cost from public.laptop_costs where laptop_id = $1`, [id])).cost;
const delErrMsg = async (u, fn, a) => (await rpcErr(u, fn, a))?.message || '';
// who may delete
ok(await rpcErr(U.coadmin, 'delete_laptop', { p_laptop_id: delD[0].id }), 'co-admin cannot delete a laptop');
ok(await rpcErr(U.staff, 'delete_lot', { p_lot_id: delDlot.lot_id, p_confirm: delDlot.prefix }), 'staff cannot delete a lot');
// blocked: sold
await passAll(U.admin, delD[3].id);
await rpc(U.admin, 'sell_laptop', { p_laptop_id: delD[3].id, p_price: 15000, p_lead_source: 'OLX', p_name: 'Del', p_mobile: '9800000777', p_paid: 15000, p_method: 'Cash' });
const delChk3 = await rpc(U.admin, 'delete_laptop_check', { p_laptop_id: delD[3].id });
eq(delChk3.reason, 'This laptop has a sale. Use Undo sale or Return instead.', 'sold laptop: delete refused with the reason');
ok(/has a sale/.test(await delErrMsg(U.admin, 'delete_laptop', { p_laptop_id: delD[3].id })), 'sold laptop: the database refuses too');
// blocked: went for service
const delDpt = await rpc(U.admin, 'save_service_partner', { p_name: 'Delete Partner' });
await rpc(U.admin, 'give_for_service', { p_laptop_id: delD[2].id, p_partner_id: delDpt.partner_id, p_issues: ['Screen'] });
ok(/went for service/.test(await delErrMsg(U.admin, 'delete_laptop', { p_laptop_id: delD[2].id })), 'laptop that went for service: refused');
// allowed: reduce the lot cost
const delChk0 = await rpc(U.admin, 'delete_laptop_check', { p_laptop_id: delD[0].id });
ok(delChk0.reason === null && +delChk0.cost === 10000 && delChk0.can_keep === true, 'unsold laptop: allowed, its cost share is ₹10,000', JSON.stringify(delChk0));
const delBefore = await delLotCost();
const delDel0 = await rpc(U.admin, 'delete_laptop', { p_laptop_id: delD[0].id, p_lot_cost: 'reduce' });
const delAfter0 = await delLotCost();
ok(delAfter0.qty === 3 && +delAfter0.cost === +delBefore.cost - 10000, 'deleted with "reduce": lot shows 3 laptops and ₹10,000 less', JSON.stringify({ b: delBefore.cost, a: delAfter0.cost, q: delAfter0.qty }));
eq(+(await one(`select line_cost from public.lot_line_costs where line_id = $1`, [delLineId])).line_cost, 30000, 'group cost goes from ₹40,000 to ₹30,000');
const delSnapD = await rpc(U.admin, 'get_snapshot');
ok(!delSnapD.laptops.some(l => l.code === delD[0].code) && (await rpc(U.admin, 'get_laptop', { p_code: delD[0].code })) === null, 'deleted laptop is gone from the lists and from scanning');
ok(!(await rpc(U.admin, 'search_laptops', { p_q: delD[0].code })).length, 'deleted laptop is gone from search');
ok(await rpcErr(U.admin, 'set_test', { p_laptop_id: delD[0].id, p_test: 'Battery', p_result: 'pass' }), 'a deleted laptop cannot be changed');
ok(+(await as(U.staff, `select count(*) n from public.laptops where id = $1`, [delD[0].id])).rows[0].n === 0, 'RLS: a deleted laptop cannot be read directly');
// restore
const delRd = await rpc(U.admin, 'recently_deleted');
ok(delRd.some(x => x.id === delDel0.deletion_id && x.kind === 'laptop' && x.by === 'Ayan' && x.days_left === 30), 'Recently deleted lists it, by Ayan, 30 days left');
ok(await rpcErr(U.coadmin, 'recently_deleted'), 'only the admin sees Recently deleted');
await rpc(U.admin, 'restore_deleted', { p_deletion_id: delDel0.deletion_id });
const delBack0 = await delLotCost();
ok(delBack0.qty === 4 && +delBack0.cost === +delBefore.cost && +(await one(`select line_cost from public.lot_line_costs where line_id = $1`, [delLineId])).line_cost === 40000,
   'restore brings the laptop and the ₹10,000 back', JSON.stringify({ q: delBack0.qty, c: delBack0.cost }));
// allowed: keep the lot cost (shared over the other unsold laptops: delD[1] and delD[2]; delD[3] is sold)
const delDel0b = await rpc(U.admin, 'delete_laptop', { p_laptop_id: delD[0].id, p_lot_cost: 'keep' });
ok(+(await delLotCost()).cost === +delBefore.cost && await delCostOf(delD[1].id) === 15000 && await delCostOf(delD[2].id) === 15000 && await delCostOf(delD[3].id) === 10000,
   'deleted with "keep": lot cost unchanged, ₹10,000 moved to the 2 unsold laptops');
await rpc(U.admin, 'restore_deleted', { p_deletion_id: delDel0b.deletion_id });
ok(await delCostOf(delD[1].id) === 10000 && await delCostOf(delD[2].id) === 10000 && await delCostOf(delD[0].id) === 10000, 'restore moves the cost back');
// activity
const delActD = await rpc(U.admin, 'activity_page', {});
ok(delActD.some(a => a.message === `Deleted laptop ${delD[0].code}` && a.actor_name === 'Ayan') && delActD.some(a => a.message === `Restored laptop ${delD[0].code}`), 'delete and restore are in Activity with the name');
// lot: blocked by the sold and serviced laptops
const delLchk = await rpc(U.admin, 'delete_lot_check', { p_lot_id: delDlot.lot_id });
ok(delLchk.blockers.length === 2 && delLchk.blockers.some(b => b.code === delD[3].code), 'lot check lists the 2 laptops that block it', JSON.stringify(delLchk.blockers));
ok(/must stay[\s\S]*has a sale/.test(await delErrMsg(U.admin, 'delete_lot', { p_lot_id: delDlot.lot_id, p_confirm: delDlot.prefix })), 'lot with a sold laptop: refused, naming the laptops');
// lot: allowed
const delDlot2 = await rpc(U.admin, 'create_lot', { p_supplier_id: delDsup.id, p_lot_no: 2, p_bought_on: today, p_lines: [{ is_mixed: true, qty: 3, cost: 9000 }] });
const delLx = await rpc(U.admin, 'add_lot_expense', { p_lot_id: delDlot2.lot_id, p_type: 'Transport', p_count: 1, p_amount: 600, p_method: 'Cash' });
ok(/Type the lot code/.test(await delErrMsg(U.admin, 'delete_lot', { p_lot_id: delDlot2.lot_id, p_confirm: '01-01' })), 'lot delete needs the lot code typed');
const delDl2 = await rpc(U.admin, 'delete_lot', { p_lot_id: delDlot2.lot_id, p_confirm: delDlot2.prefix });
const delSnapL = await rpc(U.admin, 'get_snapshot');
ok(delDl2.laptops === 3 && !delSnapL.lots.some(x => x.id === delDlot2.lot_id) && !delSnapL.laptops.some(l => l.lot_id === delDlot2.lot_id), 'lot deleted with its 3 laptops; gone from the lists');
ok(+(await one(`select count(*) n from public.lot_expenses where id = $1 and deleted_at is not null`, [delLx.lot_expense_id])).n === 1, 'its expenses are deleted with it');
ok(/was deleted/.test(await delErrMsg(U.admin, 'create_lot', { p_supplier_id: delDsup.id, p_lot_no: 2, p_bought_on: today, p_lines: [{ is_mixed: true, qty: 1 }] })),
   "the deleted lot's sticker numbers are never reused");
eq(delSnapL.suppliers.find(s => s.id === delDsup.id).max_lot_no, 2, 'next lot number counts the deleted lot');
const delSv1 = +(await rpc(U.admin, 'get_snapshot')).stock_value.value;
await rpc(U.admin, 'restore_deleted', { p_deletion_id: delDl2.deletion_id });
const delSnapR = await rpc(U.admin, 'get_snapshot');
ok(delSnapR.lots.find(x => x.id === delDlot2.lot_id)?.qty === 3 && delSnapR.lots.find(x => x.id === delDlot2.lot_id).expenses.length === 1 && +delSnapR.stock_value.value > delSv1,
   'restore brings the lot, its laptops and expenses back (stock value too)');
// supplier and partner
ok(/has 2 lots/.test(await delErrMsg(U.admin, 'delete_supplier', { p_supplier_id: delDsup.id })), 'supplier with lots: refused');
const delEsup = await rpc(U.admin, 'add_supplier', { p_name: 'Empty Supplier' });
await rpc(U.admin, 'delete_supplier', { p_supplier_id: delEsup.id });
ok(!(await rpc(U.admin, 'get_snapshot')).suppliers.some(s => s.id === delEsup.id), 'supplier without lots or payments: deleted');
ok(/was deleted/.test(await delErrMsg(U.admin, 'create_lot', { p_supplier_id: delEsup.id, p_lot_no: 1, p_bought_on: today, p_lines: [{ is_mixed: true, qty: 1 }] })), 'no new lot for a deleted supplier');
ok(/service jobs/.test(await delErrMsg(U.admin, 'delete_service_partner', { p_partner_id: delDpt.partner_id })), 'partner with service jobs: refused');
const delEpt = await rpc(U.admin, 'save_service_partner', { p_name: 'Never Used' });
await rpc(U.admin, 'delete_service_partner', { p_partner_id: delEpt.partner_id });
ok(!(await rpc(U.admin, 'get_snapshot')).partners.some(p => p.id === delEpt.partner_id), 'partner without jobs: deleted');
ok(/was deleted/.test(await delErrMsg(U.admin, 'give_for_service', { p_laptop_id: delD[1].id, p_partner_id: delEpt.partner_id, p_issues: ['Screen'] })), 'a deleted partner cannot get laptops');
// photos
await rpc(U.coadmin, 'add_photo', { p_laptop_id: delD[1].id, p_url: 'https://res.cloudinary.com/demo/image/upload/v1/fcl/a.jpg' });
await rpc(U.coadmin, 'add_photo', { p_laptop_id: delD[1].id, p_url: 'https://res.cloudinary.com/demo/image/upload/v1/fcl/b.jpg' });
const delPh = await rpc(U.admin, 'get_laptop', { p_code: delD[1].code });
ok(delPh.photo_ids.length === 2 && delPh.photos.length === 2, 'laptop has 2 photos with their ids');
ok(await rpcErr(U.staff, 'delete_photo', { p_photo_id: delPh.photo_ids[0] }), 'staff cannot delete a photo');
const delPd = await rpc(U.coadmin, 'delete_photo', { p_photo_id: delPh.photo_ids[0] });
ok(delPd.url.endsWith('/a.jpg') && (await rpc(U.admin, 'get_laptop', { p_code: delD[1].code })).photos.length === 1, 'co-admin deletes a photo: gone from the app');
ok(await rpcErr(U.coadmin, 'photo_cloud_result', { p_deletion_id: delPd.deletion_id, p_status: 'deleted' }), 'only the Edge Function can record the Cloudinary result');
await db.query(`select public.photo_cloud_result($1, 'failed', 'Invalid signature')`, [delPd.deletion_id]);
ok((await rpc(U.admin, 'activity_page', {})).some(a => /Cloudinary copy could not be deleted/.test(a.message)), 'a failed Cloudinary delete is logged');
await rpc(U.admin, 'restore_deleted', { p_deletion_id: delPd.deletion_id });
eq((await rpc(U.admin, 'get_laptop', { p_code: delD[1].code })).photos.length, 2, 'photo still on Cloudinary: it can be restored');
const delPd2 = await rpc(U.admin, 'delete_photo', { p_photo_id: delPh.photo_ids[1] });
await db.query(`select public.photo_cloud_result($1, 'deleted', '')`, [delPd2.deletion_id]);
ok((await rpc(U.admin, 'recently_deleted')).find(x => x.id === delPd2.deletion_id)?.can_restore === false
   && /removed from Cloudinary/.test(await delErrMsg(U.admin, 'restore_deleted', { p_deletion_id: delPd2.deletion_id })), 'photo removed from Cloudinary: no restore');
// payments are never deleted
const delSp3 = await one(`select id from public.sale_payments order by created_at limit 1`);
ok(await db.query(`delete from public.sale_payments where id = $1`, [delSp3.id]).then(() => false, () => true), 'payments can never be deleted');
// 30-day cleanup, run by the daily keep-alive ping
const delOldDel = await rpc(U.admin, 'delete_supplier', { p_supplier_id: (await rpc(U.admin, 'add_supplier', { p_name: 'Old One' })).id });
await db.query(`update private.deletions set deleted_at = now() - interval '31 days' where id in ($1, $2)`, [delOldDel.deletion_id, delPd2.deletion_id]);
let delPingOk = true;
try { await db.exec(`set role anon; select public.ping();`); } catch (e) { delPingOk = e.message; } finally { await db.exec('reset role'); }
ok(delPingOk === true, 'the daily ping runs the cleanup', delPingOk);
ok(!(await rpc(U.admin, 'recently_deleted')).some(x => x.id === delOldDel.deletion_id) && /gone for good/.test(await delErrMsg(U.admin, 'restore_deleted', { p_deletion_id: delOldDel.deletion_id })),
   'after 30 days: gone from Recently deleted, cannot be restored');
eq(+(await one(`select count(*) n from public.photos where id = $1`, [delPh.photo_ids[1]])).n, 0, 'after 30 days the photo row is removed');

console.log('\nAccessories and notifications');
{
  // a fresh staff login (the earlier one was aged past 7 days on purpose)
  const ST = { ...U.staff, sess: '10000000-0000-0000-0000-0000000000cc' };
  await db.query('update public.profiles set active = true where id = $1', [ST.id]);
  await db.query('insert into public.app_sessions (session_id, user_id) values ($1, $2) on conflict do nothing', [ST.sess, ST.id]);
  const accErr = async (u, fn, a) => (await rpcErr(u, fn, a))?.message || '';
  const lowCount = async id => +(await one(`select count(*) n from public.notifications where kind = 'low_stock' and link_id = $1`, [id])).n;
  ok(await rpcErr(ST, 'add_accessory', { p_name: 'Mouse' }), 'staff cannot add an accessory');
  const kb = await rpc(U.coadmin, 'add_accessory', { p_name: 'Keyboard, USB', p_opening: 10, p_alert: 2, p_cost: 250, p_price: 400 });
  const accOf = async u => (await rpc(u, 'get_snapshot')).accessories.find(a => a.id === kb.id);
  eq((await accOf(U.admin)).qty, 10, 'opening stock 10');
  eq(+(await accOf(U.admin)).cost, 250, 'admin sees the cost (₹250 each)');
  const staffKb = await accOf(ST), coKb = await accOf(U.coadmin);
  ok(staffKb.qty === 10 && !('cost' in staffKb) && !('avg_cost' in staffKb), 'staff sees the quantity, not the cost');
  ok(!('cost' in coKb), 'co-admin entered the cost but cannot see it');
  ok(+(await as(ST, `select count(*) n from public.accessory_move_costs`)).rows[0].n === 0, 'RLS: staff cannot read accessory costs directly');
  // sell 8 → 2 left, one notification
  await rpc(ST, 'accessory_out', { p_id: kb.id, p_qty: 3, p_price_each: 400, p_customer: 'Shahid' });
  eq(await lowCount(kb.id), 0, 'no notification while above the alert number (7 left)');
  await rpc(ST, 'accessory_out', { p_id: kb.id, p_qty: 5, p_price_each: 400, p_customer: 'Shahid' });
  eq((await accOf(U.admin)).qty, 2, 'sell 8 → 2 left');
  eq(await lowCount(kb.id), 1, 'one low-stock notification at the alert number');
  const nt = await one(`select title, body from public.notifications where kind = 'low_stock' and link_id = $1`, [kb.id]);
  ok(nt.title === 'Keyboard, USB: only 2 left' && /After the sale to Shahid/.test(nt.body), 'notification: "Keyboard, USB: only 2 left", after the sale to Shahid', JSON.stringify(nt));
  await rpc(ST, 'accessory_out', { p_id: kb.id, p_qty: 1, p_free: true });
  eq(await lowCount(kb.id), 1, 'not again on the next sale (once per crossing)');
  // never below 0
  ok(/Only 1 Keyboard, USB left/.test(await accErr(ST, 'accessory_out', { p_id: kb.id, p_qty: 2 })), "can't sell more than in stock");
  ok(/cannot go below 0/.test(await accErr(U.admin, 'accessory_adjust', { p_id: kb.id, p_delta: -2, p_reason: 'Damaged' })), "an adjustment can't go below 0 either");
  ok(await db.query(`insert into public.accessory_moves (accessory_id, kind, delta) values ($1, 'out', -5)`, [kb.id]).then(() => false, () => true), 'the database itself refuses a negative count');
  ok(await rpcErr(ST, 'accessory_adjust', { p_id: kb.id, p_delta: 1, p_reason: 'Found' }), 'staff cannot adjust');
  ok(await db.query(`update public.accessory_moves set delta = 1 where accessory_id = $1`, [kb.id]).then(() => false, () => true), 'movements are never edited');
  // back above the alert, then down again → a second notification
  await rpc(U.coadmin, 'accessory_in', { p_id: kb.id, p_qty: 10, p_cost_each: 260, p_supplier_id: null });
  await rpc(ST, 'accessory_out', { p_id: kb.id, p_qty: 9, p_price_each: 400 });
  eq(await lowCount(kb.id), 2, 'after restocking, the next drop notifies again');
  eq(+(await one(`select sum(delta) q from public.accessory_moves where accessory_id = $1`, [kb.id])).q, (await accOf(U.admin)).qty, 'the count is the sum of the movements');
  // with a laptop sale (bill lines), money and reports
  const accSale = await one(`select s.id from public.sales s where s.status = 'active' order by s.created_at desc limit 1`);
  await rpc(U.coadmin, 'accessory_in', { p_id: kb.id, p_qty: 5 });
  await rpc(ST, 'give_accessories', { p_sale_id: accSale.id, p_items: [{ id: kb.id, qty: 1, price_each: 450 }], p_free: false, p_method: 'UPI' });
  const saleAcc = (await rpc(U.admin, 'get_snapshot')).laptops.find(l => l.sale?.id === accSale.id)?.sale.accessories || [];
  ok(saleAcc.length === 1 && saleAcc[0].qty === 1 && +saleAcc[0].amount === 450 && saleAcc[0].free === false, 'accessory given with a sale shows on that sale (for the bill)', JSON.stringify(saleAcc));
  const md = await rpc(U.admin, 'money_day', { p_date: today });
  ok(md.ins.some(x => /Accessory: 1 × Keyboard, USB/.test(x.t) && +x.amt === 450 && x.m === 'UPI'), "accessory sale is in Today's money");
  ok(md.outs.some(x => /Accessory stock: 10 × Keyboard, USB/.test(x.t) && +x.amt === 2600), "accessory purchase is in Today's money (admin)");
  ok(!(await rpc(U.coadmin, 'money_day', { p_date: today })).outs.some(x => /Accessory stock/.test(x.t)), 'co-admin does not see accessory costs in money');
  const ry = await rpc(U.admin, 'report_year', { p_year: +today.slice(0, 4) }), mo = ry.months[+today.slice(5, 7) - 1];
  ok(+mo.acc_sales === 400 * 8 + 400 * 9 + 450 && mo.acc_profit != null, 'reports: accessory sales and profit (admin)', JSON.stringify({ s: mo.acc_sales, p: mo.acc_profit }));
  ok(!('acc_profit' in (await rpc(U.coadmin, 'report_year', { p_year: +today.slice(0, 4) })).months[0]), 'co-admin sees accessory sales, not profit');
  // notifications: read state per user
  const nA = await rpc(U.admin, 'my_notifications'), nS = await rpc(ST, 'my_notifications');
  ok(nA.some(n => n.kind === 'low_stock' && !n.read) && nS.some(n => n.kind === 'low_stock' && !n.read), 'admin and staff both see the low-stock notification, unread');
  const before = await rpc(ST, 'notifications_check');
  await rpc(U.admin, 'mark_notifications_read', {});
  ok(await rpc(U.admin, 'notifications_check') === 0 && await rpc(ST, 'notifications_check') === before && before > 0, 'mark all as read is per user (staff still has unread)');
  const one1 = nS.find(n => n.kind === 'low_stock');
  await rpc(ST, 'mark_notifications_read', { p_ids: [one1.id] });
  ok((await rpc(ST, 'my_notifications')).find(n => n.id === one1.id).read && await rpc(ST, 'notifications_check') === before - 1, 'one notification marked read');
  ok(!(await rpc(ST, 'my_notifications')).some(n => n.kind === 'balance_pending' || n.kind === 'held_advance'), 'staff does not get money notifications');
  // calendar notifications: overdue service, old balance
  await db.query(`update public.service_jobs set expected_on = $1::date - 3 where status = 'out'`, [today]);
  await db.query(`update public.sales set sold_on = $1::date - 40 where id = (select s.id from public.sales s where s.status = 'active' and s.price > (select coalesce(sum(amount),0) from public.sale_payments where sale_id = s.id) limit 1)`, [today]);
  const nA2 = await rpc(U.admin, 'my_notifications');
  ok(nA2.some(n => n.kind === 'service_overdue' && /past the expected date/.test(n.title)), 'laptop at a service partner past its date: notified');
  ok(nA2.some(n => n.kind === 'balance_pending' && /pending 40 days/.test(n.title)), 'balance pending over 30 days: notified');
  const cnt = (await one(`select count(*) n from public.notifications`)).n;
  await rpc(U.admin, 'my_notifications');
  eq((await one(`select count(*) n from public.notifications`)).n, cnt, 'the same event is never notified twice');
  // delete and restore
  ok(await rpcErr(U.coadmin, 'delete_accessory', { p_id: kb.id }), 'co-admin cannot delete an accessory');
  const dk = await rpc(U.admin, 'delete_accessory', { p_id: kb.id });
  ok(!(await rpc(U.admin, 'get_snapshot')).accessories.some(a => a.id === kb.id), 'deleted accessory leaves the list');
  await rpc(U.admin, 'restore_deleted', { p_deletion_id: dk.deletion_id });
  ok((await rpc(U.admin, 'get_snapshot')).accessories.some(a => a.id === kb.id), 'and comes back with Restore');
}

console.log('\nBackup and restore');
ok(await rpcErr(U.coadmin, 'export_backup'), 'only the admin can download a backup');
const counts = async () => (await one(`select (select count(*) from public.laptops) l, (select count(*) from public.sales) s,
  (select sum(amount) from public.sale_payments) p, (select count(*) from public.service_jobs) j, (select count(*) from public.repairs) r`));
const before = await counts();
const backup = await rpc(U.admin, 'export_backup');
eq(backup.format, 'fcl-v2', 'backup format fcl-v2');
ok(await rpcErr(U.admin, 'restore_backup', { p_data: backup, p_confirm: 'yes' }), 'restore needs RESTORE typed');
ok(await rpcErr(U.coadmin, 'restore_backup', { p_data: backup, p_confirm: 'RESTORE' }), 'co-admin cannot restore');
await rpc(U.admin, 'restore_backup', { p_data: backup, p_confirm: 'RESTORE' });
eq(JSON.stringify(await counts()), JSON.stringify(before), 'restore brings back the same laptops, sales, payments, service jobs and repairs');
eq((await rpc(U.admin, 'get_laptop', { p_code: L7.code })).sale.profit, 8150, 'profit after restore is still ₹8,150');
const naBack = await lap(naL.codes[0]);
ok(naBack.ram_gb === 0 && naBack.storage_gb === 0 && naBack.storage_type === null && naBack.shorthand === 'Dell i5 8th NA/NA', 'RAM and storage "Not available" survive a backup and restore', JSON.stringify([naBack.ram_gb, naBack.storage_gb, naBack.shorthand]));
ok((await rpc(U.admin, 'recently_deleted')).some(x => x.label === 'Supplier ' + delEsup.code + ', Empty Supplier'), 'Recently deleted survives a backup and restore');
ok(!(await rpc(U.admin, 'get_snapshot')).suppliers.some(x => x.id === delEsup.id), 'deleted items stay hidden after a restore');
ok(await rpcErr(U.admin, 'import_backup', { p_data: { suppliers: [], laptops: [] } }), 'old-app import refuses a database that has data');
// an old prototype backup
const proto = {
  settings: { shopName: 'First Choice Laptops', phone: '+91 99168 76350', addr: 'R.T Nagar', warranty: 6, oldDays: 60, cloud: '', preset: '' },
  suppliers: [{ id: 'S0', code: '01', name: 'Ali Traders', phone: '' }, { id: 'SX', code: '00', name: 'Customer exchange', phone: '' }],
  batches: [{ id: 'B0', supId: 'S0', batchNo: 1, month: 3, year: 2026, qty: 3, cost: 30000, model: 'Dell Latitude 5490 i5 8th', prefix: '01-01-03-26', date: '2026-03-05' },
            { id: 'BX', supId: 'SX', batchNo: 1, month: 4, year: 2026, qty: 1, cost: 5000, model: 'Exchanged laptops', prefix: '00-01-04-26', date: '2026-04-02' }],
  laptops: [
    { code: '01-01-03-26-001', batchId: 'B0', model: 'Dell Latitude 5490 i5 8th', serial: 'ABC1', expenses: [{ date: '2026-03-10', desc: 'SSD changed', amt: 1800 }],
      tests: { Display: 'ok', Battery: 'fail' }, sale: { date: '2026-04-02', name: 'Rahul', mobile: '9811111111', price: 20000, warranty: 6,
      payments: [{ date: '2026-04-02', amt: 5000, method: 'Exchange', ref: '00-01-04-26-001' }, { date: '2026-04-02', amt: 10000, method: 'UPI' }] } },
    { code: '01-01-03-26-002', batchId: 'B0', model: 'Dell Latitude 5490 i5 8th', serial: '', expenses: [],
      reserve: { date: '2026-04-05', name: 'Sana', mobile: '9822222222', price: 18000, payments: [{ date: '2026-04-05', amt: 2000, method: 'UPI' }] } },
    { code: '01-01-03-26-003', batchId: 'B0', model: 'Dell Latitude 5490 i5 8th', serial: '', expenses: [], sale: null,
      returns: [{ date: '2026-04-01', name: 'Ravi', mobile: '9833333333', price: 15000, payments: [{ date: '2026-04-01', amt: 15000, method: 'Cash' }], retDate: '2026-04-03', refund: 12000, method: 'Cash' }] },
    { code: '00-01-04-26-001', batchId: 'BX', model: 'HP 15 i3 7th', cost: 5000, note: 'exchanged by Rahul', added: '2026-04-02', expenses: [], sale: null }],
  supPay: [{ supId: 'S0', date: '2026-03-05', amt: 20000, method: 'Bank' }, { supId: 'SX', date: '2026-04-02', amt: 5000, method: 'Exchange' }],
  debts: [{ id: 'D1', name: 'Shop rent – March', type: 'Shop rent', amount: 18000, due: '2026-03-05', payments: [{ date: '2026-03-05', amt: 10000 }] }],
  prices: { 'Dell Latitude 5490 i5 8th': 19000 },
  refunds: [{ date: '2026-04-03', amt: 12000, method: 'Cash', note: 'Refund to Ravi for 01-01-03-26-003' }],
  log: [{ t: '2026-04-02T10:00:00Z', who: 'coadmin', what: 'Sold 01-01-03-26-001 to Rahul for ₹20,000' }]
};
const pr = await rpc(U.admin, 'restore_backup', { p_data: proto, p_confirm: 'RESTORE' });
ok(pr.laptops === 4 && pr.lots === 2, 'old-app backup: 2 lots and 4 laptops loaded', JSON.stringify(pr));
const P1 = await rpc(U.admin, 'get_laptop', { p_code: '01-01-03-26-001' });
ok(+P1.cost === 10000 && P1.sale.due === 5000 && P1.sale.payments.length === 2 && P1.brand === 'Dell' && P1.processor === 'i5' && P1.gen === 8,
   'codes, ₹10,000 cost, payments and balance kept; specs read from the model text', JSON.stringify({ c: P1.cost, d: P1.sale.due, b: P1.brand, p: P1.processor, g: P1.gen }));
eq(P1.sale.profit, 20000 - 10000 - 1800, 'old-app profit carries over (₹8,200)');
eq((await lap('01-01-03-26-002')).status, 'booked', 'booking with advance kept');
const P3 = await rpc(U.admin, 'get_laptop', { p_code: '01-01-03-26-003' });
ok(P3.status === 'in_stock' && P3.returns.length === 1, 'returned sale kept in history, laptop in stock');
eq(+(await rpc(U.admin, 'get_laptop', { p_code: '00-01-04-26-001' })).cost, 5000, 'exchange laptop keeps its ₹5,000 cost');
eq((await rpc(U.admin, 'get_snapshot')).suppliers.find(s => s.code === '01').due, 10000, 'supplier balance ₹10,000 (₹30,000 − ₹20,000)');
ok((await rpc(U.admin, 'money_day', { p_date: '2026-04-03' })).outs.some(x => +x.amt === 12000), 'old refund shows in Today\'s money for its date');
ok((await rpc(U.admin, 'activity_page', {})).some(a => a.actor_name === 'Co-admin (old app)'), 'old activity log kept');

console.log('\nExports: Excel, CSV, SQL');
{
  const { buildXlsx, buildCsvZip, buildSql } = await import('../../ui/exporters.js');
  const zipFile = (z, end) => { const i = z.FullPaths.findIndex(x => x.endsWith(end)); return i < 0 ? null : new TextDecoder().decode(z.FileIndex[i].content); };
  const { createRequire } = await import('node:module');
  const XLSX = createRequire(import.meta.url)('../../lib/xlsx.full.min.js');
  const ST2 = { ...U.staff, sess: '10000000-0000-0000-0000-0000000000cd' };
  await db.query('update public.profiles set active = true where id = $1', [ST2.id]);
  await db.query('insert into public.app_sessions (session_id, user_id) values ($1, $2) on conflict do nothing', [ST2.sess, ST2.id]);
  ok(/Ask the admin or co-admin/.test((await rpcErr(ST2, 'export_sheets', {}))?.message || ''), 'staff cannot export');
  ok(await rpcErr(U.coadmin, 'export_dump'), 'only the admin gets the SQL file');
  ok(await rpcErr(U.coadmin, 'export_backup'), 'only the admin gets the JSON backup');

  // Excel (admin)
  const ex = await rpc(U.admin, 'export_sheets', { p_format: 'xlsx' });
  const want = ['Lots', 'Laptops', 'Sales', 'Payments', 'Customers', 'Suppliers', 'Supplier payments', 'Lot expenses', 'Shop expenses',
    'Liabilities', 'Liability payments', 'Service partners', 'Service jobs', 'Accessories', 'Stock movements', 'Activity'];
  const file = await buildXlsx(ex.sheets, XLSX);
  const wb = XLSX.read(file, { type: 'array', cellNF: true, cellDates: false });
  eq(wb.SheetNames.join('|'), want.join('|'), 'Excel: one sheet per table, in order');
  let headersOk = true;
  for (const sh of ex.sheets) {
    const ws = wb.Sheets[sh.name], hdr = XLSX.utils.sheet_to_json(ws, { header: 1 })[0] || [];
    if (hdr.join('|') !== sh.cols.map(c => c.h).join('|')) { headersOk = false; console.log('   header mismatch', sh.name, hdr); }
  }
  ok(headersOk, 'Excel: every sheet has its column headers');
  const lapSh = ex.sheets.find(s => s.name === 'Laptops'), wsL = wb.Sheets.Laptops;
  const ci = h => lapSh.cols.findIndex(c => c.h === h), ref = (h, row) => XLSX.utils.encode_cell({ c: ci(h), r: row });
  const soldRow = lapSh.rows.findIndex(r => r[ci('Price')] != null) + 1;
  const pc = wsL[ref('Price', soldRow)], dc = wsL[ref('Sale date', soldRow)], cc = wsL[ref('Cost', soldRow)];
  ok(pc?.t === 'n' && cc?.t === 'n' && /₹/.test(pc.z || ''), 'Excel: ₹ amounts are numbers (with ₹ format)', JSON.stringify({ pc, cc }));
  ok(dc?.t === 'n' && /dd.*mm.*yyyy/.test(dc.z || ''), 'Excel: dates are real dates, shown DD-MM-YYYY', JSON.stringify(dc));
  const payRows = XLSX.utils.sheet_to_json(wb.Sheets.Payments, { header: 1 }), lastPay = payRows[payRows.length - 1];
  const paySum = ex.sheets.find(s => s.name === 'Payments').rows.reduce((t, r) => t + (+r[4] || 0), 0);
  ok(lastPay[0] === 'Total' && Math.abs(lastPay[4] - paySum) < 0.01, 'Excel: totals row on Payments', JSON.stringify(lastPay));
  const sheetXml = zipFile(XLSX.CFB.read(file, { type: 'array' }), 'xl/worksheets/sheet2.xml') || '';
  ok(/state="frozen"/.test(sheetXml) && /<col min="1" max="1" width=/.test(sheetXml) && /s="1"/.test(sheetXml), 'Excel: header row frozen and bold, column widths set');
  ok((await rpc(U.admin, 'activity_page', {})).some(a => a.message === 'Exported Excel (all time)' && a.actor_name === 'Ayan'), 'the export is in Activity (who, format, range)');

  // CSV zip
  const zipped = await buildCsvZip(ex.sheets, XLSX), cfb = XLSX.CFB.read(zipped, { type: 'array' });
  const csvFiles = cfb.FileIndex.filter(f => f.type === 2 && /\.csv$/.test(f.name));
  const lotsCsv = zipFile(cfb, csvFiles.find(f => /Lots/.test(f.name)).name) || '';
  ok(csvFiles.length === want.length && lotsCsv.replace('﻿', '').startsWith('Lot code,Supplier,Bought on'), 'CSV zip: one CSV per table with headers', csvFiles.length);

  // co-admin: no costs, profit, supplier money or debts
  const exC = await rpc(U.coadmin, 'export_sheets', {});
  const allCols = exC.sheets.flatMap(s => s.cols.map(c => s.name + ':' + c.h));
  ok(!allCols.some(c => /:(Cost|Full cost|Profit|Average cost|Unit cost|Bought|Owed|Charges|Charge)$/.test(c)) && !allCols.includes('Suppliers:Paid'),
     'co-admin export: no cost, profit or supplier money columns');
  ok(!exC.sheets.some(s => ['Supplier payments', 'Lot expenses', 'Shop expenses', 'Liabilities', 'Liability payments'].includes(s.name)), 'co-admin export: no supplier money, expenses or debts sheets');
  ok(!(exC.sheets.find(s => s.name === 'Activity').rows.some(r => /cost|Supplier .*paid/i.test(r[3]))), 'co-admin export: no admin-only activity lines');

  // date range: sales only from that range, masters in full
  const exR = await rpc(U.admin, 'export_sheets', { p_from: today, p_to: today });
  ok(exR.sheets.find(s => s.name === 'Sales').rows.every(r => r[1] === today) && exR.sheets.find(s => s.name === 'Laptops').rows.length === ex.sheets.find(s => s.name === 'Laptops').rows.length,
     'date range: sales from that range only; laptops always in full');
  const exD = await rpc(U.admin, 'export_sheets', { p_deleted: true });
  ok(exD.sheets.find(s => s.name === 'Laptops').cols.some(c => c.h === 'Deleted on') && !ex.sheets.find(s => s.name === 'Laptops').cols.some(c => c.h === 'Deleted on'), 'include deleted items: off by default, adds them when on');

  // SQL dump restores into an empty database after the setup file
  const naCode = (await as(U.admin, `update public.laptops set ram_gb = 0, storage_type = null, storage_gb = 0
    where id = (select id from public.laptops where deleted_at is null order by code limit 1) returning code`)).rows[0].code;
  const dump = await rpc(U.admin, 'export_dump');
  const sql = await buildSql(dump, { by: 'Ayan' });
  ok(/^-- First Choice Laptops/.test(sql) && /\nbegin;/.test(sql) && /\ncommit;/.test(sql) && /App version: fcl-v\d+/.test(sql) && !/password|pin_hash|service_role/i.test(sql), 'SQL: header (date, version, counts), BEGIN/COMMIT, no secrets');
  const db2 = new PGlite({ extensions: { pgcrypto } });
  await db2.exec(readFileSync(join(here, 'supabase_stub.sql'), 'utf8'));
  await db2.exec(readFileSync(join(migDir, '..', 'setup_all.sql'), 'utf8'));
  let loadErr = null; try { await db2.exec(sql); } catch (e) { loadErr = e.message; }
  ok(loadErr === null, 'SQL file loads into an empty database after setup_all.sql', loadErr);
  let match = true;
  for (const t of dump.tables) {
    const n = +(await db2.query(`select count(*) n from ${t.table}`)).rows[0].n;
    if (n !== t.rows.length) { match = false; console.log('   count mismatch', t.table, n, t.rows.length); }
  }
  ok(match, 'row counts match for every table (' + dump.tables.length + ' tables)');
  const srcLap = +(await one(`select count(*) n from public.laptops`)).n, dstLap = +(await db2.query(`select count(*) n from public.laptops`)).rows[0].n;
  const srcDue = (await one(`select coalesce(sum(price), 0) s from public.sales where status = 'active'`)).s, dstDue = (await db2.query(`select coalesce(sum(price), 0) s from public.sales where status = 'active'`)).rows[0].s;
  ok(srcLap === dstLap && String(srcDue) === String(dstDue), 'same laptops and sales totals after loading');
  const naDump = (await db2.query(`select ram_gb, storage_gb, storage_type, shorthand from public.laptops where code = $1`, [naCode])).rows[0];
  ok(naDump?.ram_gb === 0 && naDump.storage_gb === 0 && naDump.storage_type === null && /(^| )NA\/NA$/.test(naDump.shorthand), 'RAM and storage "Not available" survive the SQL file', JSON.stringify(naDump));
  ok(await db2.exec(sql).then(() => false, e => /already has laptops/.test(e.message)), 'the SQL file refuses a database that has data');
  await db2.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
