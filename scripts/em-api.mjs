// ตัวเรียก API Data Center EM ที่ใช้ร่วมกัน (dms-sync.mjs, dms-report.mjs)
// - ยืนยันตัวตนด้วย service account (SA_KEY) แบบเดิม ไม่เปลี่ยนที่อยู่ API
// - ถ้า API ตอบ 429 (เกินโควต้า) → โยน QuotaError ทันที ไม่ลองซ้ำ ให้สคริปต์หยุดรอบนั้น
// - รวมเลขเคลมเป็นคำขอเดียว (คั่นด้วย ,) — ตามคู่มือส่งได้ทีละไม่เกิน 500 ค่า
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const BASE = 'https://api.emmotor.co.th';
export const CLAIM_ID_MAX = 500;
const b64 = (x) => Buffer.from(x).toString('base64url');

export class QuotaError extends Error {
  constructor(path, body) { super('HTTP 429 เกินโควต้า API ที่ ' + path + (body ? ' — ' + body : '')); this.name = 'QuotaError'; this.path = path; }
}

export function makeClient(sa) {
  let TOKEN = null, calls = 0;
  async function idToken() {
    const now = Math.floor(Date.now() / 1000);
    const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: sa.private_key_id }));
    const body = b64(JSON.stringify({ iss: sa.client_email, sub: sa.client_email, aud: sa.token_uri, iat: now, exp: now + 3600, target_audience: BASE }));
    const sig = crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key, 'base64url');
    const r = await fetch(sa.token_uri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + body + '.' + sig }) });
    if (!r.ok) throw new Error('ขอ token ไม่ได้ (' + r.status + ') ' + (await r.text()).slice(0, 200));
    return (await r.json()).id_token;
  }
  async function api(path, params) {
    if (!TOKEN) TOKEN = await idToken();
    const u = new URL(BASE + path); Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));
    for (let a = 0; a < 5; a++) {
      calls++;
      const r = await fetch(u, { headers: { authorization: 'Bearer ' + TOKEN } });
      if (r.status === 429) throw new QuotaError(path, (await r.text().catch(() => '')).slice(0, 200));
      if (r.status === 401 && a === 0) { TOKEN = await idToken(); continue; }
      if (r.status >= 500) { await new Promise((s) => setTimeout(s, 2000 * (a + 1))); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + path + ' ' + (await r.text()).slice(0, 200));
      return r.json();
    }
    throw new Error('เรียก ' + path + ' ไม่สำเร็จ');
  }
  async function all(ds, params) {
    const out = []; for (let p = 1; ; p++) {
      const b = await api('/v1/' + ds, { ...params, page: p, page_size: 1000 });
      out.push(...(b.data || [])); if (!b.pagination || !b.pagination.has_next_page) return out;
    }
  }
  // ดึงตามเลขเคลม: รวมเป็นคำขอเดียว (เกิน 500 เลขค่อยแบ่ง)
  async function byClaims(ds, ids, extra) {
    const u = [...new Set(ids.map(String))], out = [];
    for (let i = 0; i < u.length; i += CLAIM_ID_MAX) out.push(...await all(ds, { ...(extra || {}), claim_id: u.slice(i, i + CLAIM_ID_MAX).join(',') }));
    return out;
  }
  return { api, all, byClaims, calls: () => calls };
}

// ---- ที่เก็บสถานะระหว่างรอบ (ไฟล์ใน GitHub Actions cache) — เข้ารหัส AES-256-GCM เพราะ repo เป็น public
const keyOf = (secret) => crypto.createHash('sha256').update('em-dms-state:' + secret).digest();
export function loadState(file, secret) {
  try {
    const buf = fs.readFileSync(file);
    if (!secret) return JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
    const d = crypto.createDecipheriv('aes-256-gcm', keyOf(secret), buf.subarray(0, 12)); d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(28)), d.final()])).toString('utf8'));
  } catch { return null; }
}
export function saveState(file, secret, obj) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const z = zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'));
  if (!secret) { fs.writeFileSync(file, z); return; }
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const enc = Buffer.concat([c.update(z), c.final()]);
  fs.writeFileSync(file, Buffer.concat([iv, c.getAuthTag(), enc]));
}

export const bkkDay = (t = Date.now()) => new Date(new Date(t).getTime() + 7 * 3600e3).toISOString().slice(0, 10);
export const bkkHour = (t = Date.now()) => new Date(new Date(t).getTime() + 7 * 3600e3).getUTCHours();

// service.status_list: ดึงวันละครั้ง เก็บพร้อมวันที่ ถ้าดึงใหม่ไม่ได้ใช้ของเดิม (429 ยังหยุดรอบตามปกติ)
export async function statusListDaily(client, file, secret) {
  const old = loadState(file, secret);
  const today = bkkDay();
  if (old && old.day === today && Array.isArray(old.rows)) { console.log('status_list: ใช้ของที่เก็บไว้ (ดึงเมื่อ ' + old.day + ')'); return { rows: old.rows, refreshed: false }; }
  try {
    const rows = await client.all('service.status_list', {});
    saveState(file, secret, { day: today, rows });
    console.log('status_list: ดึงใหม่ ' + rows.length + ' รายการ');
    return { rows, refreshed: true };
  } catch (e) {
    if (e instanceof QuotaError) throw e;
    if (old && Array.isArray(old.rows)) { console.log('::warning::ดึง status_list ใหม่ไม่ได้ ใช้ของเดิม (' + old.day + '): ' + e.message); return { rows: old.rows, refreshed: false }; }
    throw e;
  }
}
