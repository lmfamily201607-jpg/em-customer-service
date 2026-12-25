// ดึงเคสจาก API Data Center EM แล้วส่งเข้าแอพ (Supabase em_docs: audit/_dmsfeed/*) — GitHub Actions ตรวจทุกชั่วโมง แต่เรียก API จริงเมื่อครบ 18 ชม. จากรอบที่สำเร็จล่าสุด (MIN_HOURS)
// ต้องมี secret: SA_KEY (JSON key ของ service account), APP_PUSH_SECRET (รหัสเดียวกับใน dms-feed-setup.sql)
//
// ประหยัดโควต้า API:
// - ปกติดึงเฉพาะที่เปลี่ยน (updated_since) แล้วรวมกับข้อมูลที่เก็บไว้จากรอบก่อน (.dms-state/state.bin ใน GitHub Actions cache, เข้ารหัสแล้ว)
// - ดึงตามเลขเคลมเฉพาะเคลมที่เปลี่ยนในรอบนั้น และรวมเป็นคำขอเดียว (คั่นด้วย ,)
// - ดึงครบใหม่ทุก 7 วัน เพื่อเก็บตกรายการที่ถูกลบที่ต้นทาง
// - ถ้า API ตอบ 429 → หยุดรอบนั้นทันที ไม่บันทึกสถานะ แล้วรอรอบถัดไป + เขียนคำเตือนที่ audit/_dmsfeed/warn
// รูปแบบข้อมูลที่ส่งเข้าแอพ (c/, meta, x/, xmeta, s/, smeta, new) เหมือนเดิมทุกฟิลด์
import fs from 'node:fs';
import { makeClient, QuotaError, loadState, saveState, bkkDay } from './em-api.mjs';

const need = (k) => { const v = process.env[k]; if (!v) { console.error('ยังไม่ได้ตั้ง secret: ' + k); process.exit(1); } return v; };
const sa = JSON.parse(need('SA_KEY'));
const PUSH = need('APP_PUSH_SECRET');
const STATE_FILE = process.env.STATE_FILE || '.dms-state/state.bin';
const cfg = fs.readFileSync(new URL('../config.js', import.meta.url), 'utf8');
const SB_URL = /supabaseUrl:\s*"([^"]+)"/.exec(cfg)[1];
const SB_KEY = /supabaseAnonKey:\s*"([^"]+)"/.exec(cfg)[1];
const V = 1;
const MIN_HOURS = Number(process.env.MIN_HOURS || 18), FULL_DAYS = 7;

// แอปใช้ PocketBase (config.js backend) — ส่งเข้า PocketBase ด้วยบัญชีบอท (secret PB_EMAIL/PB_PASSWORD, ระดับ interact)
// ถ้ายังไม่ได้ตั้ง secret ของ PocketBase จะส่งเข้า Supabase แบบเดิมอย่างเดียว
const PB_URL = (process.env.PB_URL || (/pbUrl:\s*"([^"]+)"/.exec(cfg) || [])[1] || '').replace(/\/$/, '');
const PB_ON = !!(PB_URL && process.env.PB_EMAIL && process.env.PB_PASSWORD);
let pbTok = '';
async function pbApi(method, path, body) {
  if (!pbTok) {
    const a = await fetch(PB_URL + '/api/collections/users/auth-with-password', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identity: process.env.PB_EMAIL, password: process.env.PB_PASSWORD }) });
    if (!a.ok) throw new Error('เข้าสู่ระบบ PocketBase ไม่สำเร็จ (' + a.status + ')');
    pbTok = (await a.json()).token;
  }
  const r = await fetch(PB_URL + path, { method, headers: { 'content-type': 'application/json', authorization: pbTok }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error('PocketBase ' + method + ' ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}
async function pbPush(path, data) {
  const q = encodeURIComponent("path='" + path.replace(/'/g, "\\'") + "'");
  const f = await pbApi('GET', '/api/collections/em_docs/records?perPage=1&skipTotal=1&fields=id&filter=' + q);
  const id = f.items && f.items[0] && f.items[0].id, body = { path, coll: 'audit', data };
  if (id) await pbApi('PATCH', '/api/collections/em_docs/records/' + id, body); else await pbApi('POST', '/api/collections/em_docs/records', body);
}
let sbOk = true;
async function push(path, data) {
  if (PB_ON) await pbPush(path, data);
  if (!sbOk) return;
  try {
    const r = await fetch(SB_URL + '/rest/v1/rpc/push_dms_feed', { method: 'POST',
      headers: { apikey: SB_KEY, authorization: 'Bearer ' + SB_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ p_secret: PUSH, p_path: path, p_data: data }) });
    if (!r.ok) throw new Error('ส่งเข้า Supabase ไม่สำเร็จ (' + r.status + ') ' + (await r.text()).slice(0, 200));
  } catch (e) { if (!PB_ON) throw e; sbOk = false; console.log('ข้าม Supabase:', e.message); }
}
const nowBkk = () => new Date().toLocaleString('sv', { timeZone: 'Asia/Bangkok' }).replace(' ', 'T').slice(0, 16);
const setOutput = (k, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, k + '=' + v + '\n');

const rx = /รอคืนค่า(บริการ|แรง)เคลม/;
const day = (x) => String(x || '').slice(0, 10);
const bkk = (x) => new Date(new Date(x).getTime() + 7 * 3600e3).toISOString().slice(0, 16);
// เก็บเฉพาะคอลัมน์ที่ใช้สร้าง feed (ลดขนาดที่เก็บ ไม่เก็บข้อมูลลูกค้าเกินจำเป็น)
const KEEP = ['claim_id', 'type', 'current_status', 'current_status_at', 'updated_at', 'created_at', 'claim_type', 'branch_name', 'dealer_name', 'dealer_code',
  'branch_province', 'vin_no', 'chassis_number', 'motor_number', 'battery_number', 'model', 'vehicle_model', 'problem_category', 'problem_subcategory', '_synced_at',
  // สำหรับค้นหาประวัติลูกค้าในแอป (เก็บในฐานข้อมูลของแอปที่ต้องเข้าสู่ระบบเท่านั้น)
  'enduser_name', 'enduser_phone', 'enduser_line_id', 'mileage'];
const slim = (c) => Object.fromEntries(KEEP.filter((k) => c[k] !== undefined).map((k) => [k, c[k]]));
const maxSync = (rows, prev) => rows.reduce((m, r) => (r._synced_at && (!m || Date.parse(r._synced_at) > Date.parse(m)) ? r._synced_at : m), prev || null);
const mapPart = (p) => ({ s: String(p.good_code || ''), n: String(p.good_name || ''), q: Number(p.qty) || 1, p: Number(p.price) || 0 });
const mapMedia = (m) => ({ t: String(m.media_type || ''), u: String(m.url) });
const mapCm = (m) => ({ a: String(m.author_name || ''), r: String(m.author_role || ''), c: String(m.content || '').slice(0, 600), f: m.file_url ? String(m.file_url) : '', t: String(m.created_at || '') });
const mapHist = (h) => ({ s: String(h.status || ''), t: String(h.changed_at || '') });

async function main() {
  const C = makeClient(sa);
  const today = bkkDay();
  let st = loadState(STATE_FILE, PUSH);
  if (st && st.v !== V) st = null;
  // รอบที่สำเร็จล่าสุด / ดึงครบล่าสุด (ข้อมูลเก่าที่ยังไม่มีค่านี้ ประมาณจากเวลาที่ดึงล่าสุด)
  const lastOk = st && (st.lastOk || Date.parse(st.since && st.since.claims) || 0);
  const fullAt = st && (st.fullAt || Date.parse((st.fullDay || '1970-01-01') + 'T03:00:00+07:00'));
  if (st && process.env.FORCE !== '1' && Date.now() - lastOk < MIN_HOURS * 3600e3) {
    console.log('ข้ามรอบนี้ (ไม่เรียก API): ดึงล่าสุดเมื่อ ' + bkk(lastOk).replace('T', ' ') + ' ยังไม่ครบ ' + MIN_HOURS + ' ชม.'); return;
  }
  const full = !st || !(st.since && st.since.claims) || process.env.FULL === '1' || Date.now() - fullAt >= FULL_DAYS * 864e5;
  console.log(full ? 'รอบนี้: ดึงครบ' + (st ? ' (รอบประจำวัน)' : ' (ยังไม่มีข้อมูลเก็บไว้)') : 'รอบนี้: ดึงเฉพาะที่เปลี่ยนตั้งแต่ ' + st.since.claims);
  if (full) st = { v: V, fullAt: Date.now(), since: {}, me: st && st.me, meDay: st && st.meDay, claims: [], hist: {}, parts: {}, media: {}, cms: {} };

  // /v1/me ใช้ดูสิทธิ์ตาราง — สิทธิ์แทบไม่เปลี่ยน ดึงวันละครั้ง
  if (!st.me || st.meDay !== today) {
    const me = await C.api('/v1/me');
    st.me = { department: me.department, datasets: (me.datasets || []).map((d) => d.name) }; st.meDay = today;
  }
  console.log('แผนก:', st.me.department);
  const canMedia = st.me.datasets.includes('service.claim_media');
  const canCm = st.me.datasets.includes('service.claim_comments');

  // ---- 1) รายการเคลม: ครบ หรือเฉพาะที่เปลี่ยน แล้วรวมกับของเดิม (ลำดับเดิม เคสใหม่ต่อท้าย)
  const got = await C.all('service.claims', full ? {} : { updated_since: st.since.claims });
  const map = new Map(st.claims.map((c) => [String(c.claim_id), c]));
  got.forEach((c) => map.set(String(c.claim_id), slim(c)));
  st.claims = [...map.values()];
  st.since.claims = maxSync(got, st.since.claims);
  const changed = new Set(full ? [] : got.map((c) => String(c.claim_id)));

  // ---- 2) ตารางลูกที่เปลี่ยน: 1 คำขอต่อตาราง (updated_since) เพื่อรู้ว่าเคลมไหนมีประวัติ/อะไหล่/รูป/คอมเมนต์เปลี่ยน
  const childDs = { hist: 'service.claim_status_history', parts: 'service.claim_parts' };
  if (canMedia) childDs.media = 'service.claim_media';
  if (canCm) childDs.cms = 'service.claim_comments';
  if (!full) for (const [k, ds] of Object.entries(childDs)) {
    const rows = await C.all(ds, { updated_since: st.since[k] || st.since.claims });
    rows.forEach((r) => changed.add(String(r.claim_id)));
    st.since[k] = maxSync(rows, st.since[k] || st.since.claims);
  }
  console.log('เคลมที่เปลี่ยนรอบนี้:', full ? 'ทั้งหมด' : changed.size);

  // ดึงตามเลขเคลมเฉพาะที่ต้องใช้และ (เปลี่ยนในรอบนี้ หรือยังไม่เคยเก็บ) — รวมเป็นคำขอเดียว
  const refresh = async (k, ids, mapFn, filt) => {
    const want = ids.filter((id) => full || changed.has(id) || !st[k][id]);
    if (want.length) {
      const rows = await C.byClaims(childDs[k], want);
      want.forEach((id) => (st[k][id] = []));
      rows.forEach((r) => (!filt || filt(r)) && st[k][String(r.claim_id)].push(mapFn(r)));
      if (full || !st.since[k]) st.since[k] = maxSync(rows, st.since[k] || st.since.claims);
    }
    const keep = new Set(ids); Object.keys(st[k]).forEach((id) => keep.has(id) || delete st[k][id]);
  };

  const all = st.claims;
  const claims = all.filter((c) => rx.test(String(c.current_status || '')));
  const cut120 = new Date(Date.now() - 120 * 864e5).toISOString();
  const cand = all.filter((c) => c.type === 'claim' && !rx.test(String(c.current_status || '')) && String(c.current_status_at || c.updated_at || '') >= cut120);
  const since7 = bkk(Date.now() - 7 * 864e5).slice(0, 10);
  const fresh = all.filter((c) => c.created_at && bkk(c.created_at).slice(0, 10) >= since7);
  const id = (c) => String(c.claim_id);

  await refresh('hist', [...new Set([...claims, ...cand, ...fresh].map(id))], mapHist);
  const xs = cand.filter((c) => (st.hist[id(c)] || []).some((h) => rx.test(h.s)));
  await refresh('parts', [...new Set([...claims, ...xs].map(id))], mapPart);
  if (canMedia) await refresh('media', claims.map(id), mapMedia, (m) => m.url); else st.media = {};
  if (canCm) await refresh('cms', claims.map(id), mapCm); else st.cms = {};
  console.log('เรียก API รอบนี้:', C.calls(), 'ครั้ง');

  // ---- 3) ส่งเข้าแอพ (รูปแบบเดิม)
  console.log('เคสสถานะ 10 / รอคืนค่า:', claims.length, '· รูป DMS:', canMedia ? 'มีสิทธิ์' : 'ไม่มีสิทธิ์ service.claim_media');
  const cases = claims.map((c) => ({
    tk: String(c.claim_id), st: String(c.current_status || ''), ty: c.type === 'claim' ? 'เคลม' : 'สั่งอะไหล่',
    ctype: String(c.claim_type || ''), br: String(c.branch_name || c.dealer_name || ''),
    dn: String(c.dealer_name || ''), dc: String(c.dealer_code || ''), bp: String(c.branch_province || ''),
    v: String(c.vin_no || c.chassis_number || ''), mo: String(c.motor_number || ''), ba: String(c.battery_number || ''),
    m: String(c.model || c.vehicle_model || ''), c: String(c.problem_category || ''), p: String(c.problem_subcategory || ''),
    d: day(c.created_at), parts: st.parts[id(c)] || [], hist: st.hist[id(c)] || [], md: st.media[id(c)] || [], cm: [...(st.cms[id(c)] || [])].sort((x, y) => x.t.localeCompare(y.t)),
  }));
  const SIZE = 100, chunks = Math.ceil(cases.length / SIZE);
  for (let i = 0; i < chunks; i++) await push('audit/_dmsfeed/c/' + String(i).padStart(3, '0'), { cases: cases.slice(i * SIZE, (i + 1) * SIZE) });
  await push('audit/_dmsfeed/meta', { at: nowBkk(), count: cases.length, chunks });
  console.log('ส่งเข้าแอพแล้ว', cases.length, 'เคส', chunks, 'ก้อน');

  // เคสที่ "เคย" อยู่สถานะรอคืนค่าบริการ/ค่าแรงเคลม แล้วเปลี่ยนไปแล้ว ใน 120 วันล่าสุด → audit/_dmsfeed/x/
  const xcases = xs.map((c) => ({
    tk: String(c.claim_id), st: String(c.current_status || ''), ty: 'เคลม', ctype: String(c.claim_type || ''),
    br: String(c.branch_name || c.dealer_name || ''), dn: String(c.dealer_name || ''), dc: String(c.dealer_code || ''), bp: String(c.branch_province || ''),
    v: String(c.vin_no || c.chassis_number || ''), mo: String(c.motor_number || ''), ba: String(c.battery_number || ''),
    m: String(c.model || c.vehicle_model || ''), c: String(c.problem_category || ''), p: String(c.problem_subcategory || ''),
    d: day(c.created_at), parts: st.parts[id(c)] || [], hist: [...(st.hist[id(c)] || [])].sort((a, b) => a.t.localeCompare(b.t)),
  }));
  const XS = 150, xn = Math.ceil(xcases.length / XS);
  for (let i = 0; i < xn; i++) await push('audit/_dmsfeed/x/' + String(i).padStart(3, '0'), { cases: xcases.slice(i * XS, (i + 1) * XS) });
  await push('audit/_dmsfeed/xmeta', { at: nowBkk(), count: xcases.length, chunks: xn });
  console.log('เคสที่ผ่านสถานะรอคืนค่าแล้ว (120 วัน):', xcases.length, 'จาก', cand.length, 'เคส');

  // ดัชนีสถานะทุกเคส 365 วันล่าสุด → audit/_dmsfeed/s/ (ไม่มีข้อมูลลูกค้า)
  {
    const cut = new Date(Date.now() - 365 * 864e5).toISOString();
    const T = { claim: 'c', repair: 'r', order: 'o' };
    const idx = all.filter((c) => String(c.created_at || '') >= cut || String(c.current_status_at || '') >= cut)
      .map((c) => [String(c.claim_id), T[c.type] || 'x', String(c.current_status || ''), day(c.current_status_at), day(c.created_at)]);
    const IS = 4000, inn = Math.ceil(idx.length / IS);
    for (let i = 0; i < inn; i++) await push('audit/_dmsfeed/s/' + String(i).padStart(3, '0'), { rows: idx.slice(i * IS, (i + 1) * IS) });
    await push('audit/_dmsfeed/smeta', { at: nowBkk(), count: idx.length, chunks: inn });
    console.log('ดัชนีสถานะเคส 365 วัน:', idx.length, 'เคส', inn, 'ก้อน');
  }

  // ดัชนีค้นหาประวัติลูกค้า (ทุกเคส) → audit/_dmsfeed/h/ — ส่งเฉพาะเมื่อส่งเข้า PocketBase ได้ (มีข้อมูลลูกค้า ไม่ส่งไป Supabase)
  if (PB_ON) {
    const T = { claim: 'c', repair: 'r', order: 'o' };
    const hx = all.map((c) => [String(c.claim_id), T[c.type] || 'x', String(c.current_status || ''), day(c.current_status_at), day(c.created_at),
      String(c.vin_no || c.chassis_number || ''), String(c.enduser_phone || ''), String(c.enduser_name || ''), String(c.enduser_line_id || ''),
      String(c.branch_name || c.dealer_name || ''), String(c.vehicle_model || c.model || ''), String(c.problem_category || ''), String(c.problem_subcategory || ''), String(c.mileage || '')]);
    const HS = 3000, hn = Math.ceil(hx.length / HS);
    for (let i = 0; i < hn; i++) await pbPush('audit/_dmsfeed/h/' + String(i).padStart(3, '0'), { rows: hx.slice(i * HS, (i + 1) * HS) });
    await pbPush('audit/_dmsfeed/hmeta', { at: nowBkk(), count: hx.length, chunks: hn, cols: ['tk', 'type', 'status', 'statusDay', 'createdDay', 'vin', 'phone', 'name', 'line', 'branch', 'model', 'cat', 'sub', 'mileage'] });
    console.log('ดัชนีค้นหาประวัติลูกค้า:', hx.length, 'เคส', hn, 'ก้อน');
  } else console.log('ยังไม่ได้ตั้ง PB_EMAIL/PB_PASSWORD — ข้ามการส่งเข้า PocketBase (แอปจะยังเห็นข้อมูล DMS เก่า)');

  // เคสที่เปิดใหม่ 7 วันล่าสุด → audit/_dmsfeed/new (แจ้งเตือน 17:00)
  const rows = fresh.map((c) => ({
    tk: String(c.claim_id), ty: c.type === 'claim' ? 'เคลม' : c.type === 'repair' ? 'ซ่อม' : 'สั่งอะไหล่',
    br: String(c.branch_name || c.dealer_name || ''), d: bkk(c.created_at), st: String(c.current_status || ''),
    sa: c.current_status_at ? bkk(c.current_status_at) : '', n: (st.hist[id(c)] || []).length,
  })).sort((a, b) => b.d.localeCompare(a.d));
  await push('audit/_dmsfeed/new', { at: bkk(Date.now()), since: since7, rows });
  console.log('เคสเปิดใหม่ 7 วัน:', rows.length, '· ยังไม่เปลี่ยนสถานะ:', rows.filter((r) => r.n <= 1).length);

  await push('audit/_dmsfeed/warn', { active: false, okAt: nowBkk(), calls: C.calls(), full });
  st.lastOk = Date.now(); st.fullAt = st.fullAt || fullAt;
  saveState(STATE_FILE, PUSH, st);
  setOutput('saved', '1');
}

try {
  await main();
} catch (e) {
  if (!(e instanceof QuotaError)) throw e;
  // เกินโควต้า: หยุดรอบนี้ ไม่บันทึกสถานะ (รอบหน้าดึงต่อจากจุดเดิม) ไม่ถือว่าล้มเหลว
  const msg = 'API Data Center EM ตอบ 429 (เกินโควต้ารายวัน) — หยุดรอบนี้ รอรอบถัดไป (ตรวจใหม่ทุกชั่วโมง)';
  console.log('::warning title=DMS sync: เกินโควต้า API::' + msg + ' (' + e.path + ')');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### ⚠ ' + msg + '\n\nเวลา ' + nowBkk() + ' · ' + e.path + '\n');
  await push('audit/_dmsfeed/warn', { active: true, at: nowBkk(), msg, path: e.path }).catch((x) => console.log('เขียนคำเตือนเข้าแอพไม่ได้:', x.message));
}
