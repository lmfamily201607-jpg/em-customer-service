// รายงานเคสจาก API Data Center EM ตามชื่อดีลเลอร์/สาขา (รันด้วยมือผ่าน GitHub Actions)
// ผลลัพธ์ถูกเข้ารหัสด้วย public key ที่ส่งมาตอนสั่งรัน (repo เป็น public จึงห้ามมีข้อมูลลูกค้าใน log/ไฟล์แบบอ่านได้)
import crypto from 'node:crypto';
import fs from 'node:fs';

import { makeClient, QuotaError, statusListDaily } from './em-api.mjs';
const sa = JSON.parse(process.env.SA_KEY || '{}');
const Q = String(process.env.DEALER_Q || '').trim();
const PUB = Buffer.from(String(process.env.PUBKEY || ''), 'base64').toString('utf8');
if (!sa.private_key || !Q || !PUB.includes('PUBLIC KEY')) { console.error('ต้องมี SA_KEY, DEALER_Q, PUBKEY'); process.exit(1); }
const C = makeClient(sa), api = C.api, all = C.all;
// API ตอบ 429 (เกินโควต้า) → หยุดทันที ไม่วนเรียกซ้ำ แล้วเขียนคำเตือนให้เห็นในหน้า Actions
process.on('uncaughtException', (e) => {
  if (e instanceof QuotaError) {
    console.log('::warning title=DMS report: เกินโควต้า API::API Data Center EM ตอบ 429 — หยุดรอบนี้ ลองสั่งใหม่หลังเที่ยงคืน (' + e.path + ')');
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### ⚠ API Data Center EM ตอบ 429 (เกินโควต้า) — หยุดรอบนี้\n');
    process.exit(0);
  }
  console.error(e); process.exit(1);
});

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const q = norm(Q);
const me = await api('/v1/me');
const can = (n) => (me.datasets || []).some((d) => d.name === n);
const branches = can('service.dealer_branches') ? (await all('service.dealer_branches', {})).filter((b) => [b.branch_name, b.dealer_name, b.branch_code, b.dealer_code].some((x) => norm(x).includes(q))) : [];
let claims;
if (branches.length) {
  claims = [];
  const ids = branches.map((b) => b.dealer_branch_id);
  for (let i = 0; i < ids.length; i += 200) claims.push(...await all('service.claims', { dealer_branch_id: ids.slice(i, i + 200).join(',') }));
} else claims = (await all('service.claims', {})).filter((c) => [c.branch_name, c.dealer_name, c.dealer_code].some((x) => norm(x).includes(q)));
const cids = claims.map((c) => c.claim_id), hist = [], parts = [];
// รวมเลขเคลมเป็นคำขอเดียว (เกิน 500 เลขค่อยแบ่ง)
hist.push(...await C.byClaims('service.claim_status_history', cids));
if (can('service.claim_parts')) parts.push(...await C.byClaims('service.claim_parts', cids));
const FROM = String(process.env.FROM || ''), TO = String(process.env.TO || '');
if (FROM) { const inR = (t) => { const d = String(t || '').slice(0, 10); return d >= FROM && (!TO || d <= TO) };
  const keep = new Set(hist.filter((h) => inR(h.changed_at)).map((h) => h.claim_id));
  claims.forEach((c) => inR(c.current_status_at) && keep.add(c.claim_id));
  claims = claims.filter((c) => keep.has(c.claim_id)); const ks = new Set(claims.map((c) => c.claim_id));
  hist.splice(0, hist.length, ...hist.filter((h) => ks.has(h.claim_id))); parts.splice(0, parts.length, ...parts.filter((h) => ks.has(h.claim_id))); }
// status_list ดึงวันละครั้ง (เก็บใน GitHub Actions cache พร้อมวันที่) ดึงใหม่ไม่ได้ใช้ของเดิม
const SL = can('service.status_list') ? await statusListDaily(C, process.env.STATUS_FILE || '.dms-status/status.bin', '') : { rows: [], refreshed: false };
const statuses = SL.rows;
if (SL.refreshed && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'status_saved=1\n');
const slim = (o, drop) => Object.fromEntries(Object.entries(o).filter(([k]) => !drop.test(k)));
const out = JSON.stringify({ q: Q, at: new Date().toISOString(), branches: [...new Set(claims.map((c) => c.dealer_branch_id))].length, claims: claims.map((c) => slim(c, /line_id|_synced_at/)), hist: hist.map((h) => slim(h, /quotation_file_url|_synced_at|user_id/)), parts, statuses });
const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
const c = crypto.createCipheriv('aes-256-gcm', key, iv); const enc = Buffer.concat([c.update(out, 'utf8'), c.final()]);
const wrapped = crypto.publicEncrypt({ key: PUB, oaepHash: 'sha256' }, key);
const blob = JSON.stringify({ k: wrapped.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), d: enc.toString('base64') });
fs.writeFileSync('report.enc.json', blob);
console.log('สถานะทั้งหมดในระบบ:', JSON.stringify(statuses.map((x) => x.status_name || x.name || x.status || x)));
for (let i = 0; i < blob.length; i += 6000) console.log('ENC|' + String(i / 6000).padStart(4, '0') + '|' + blob.slice(i, i + 6000));
console.log('สาขาที่ตรง:', branches.length, '· เคส:', claims.length, '· ประวัติสถานะ:', hist.length, '(ผลถูกเข้ารหัสแล้ว)');
