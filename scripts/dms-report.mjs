// รายงานเคสจาก API Data Center EM ตามชื่อดีลเลอร์/สาขา (รันด้วยมือผ่าน GitHub Actions)
// ผลลัพธ์ถูกเข้ารหัสด้วย public key ที่ส่งมาตอนสั่งรัน (repo เป็น public จึงห้ามมีข้อมูลลูกค้าใน log/ไฟล์แบบอ่านได้)
import crypto from 'node:crypto';
import fs from 'node:fs';

const BASE = 'https://api.emmotor.co.th';
const sa = JSON.parse(process.env.SA_KEY || '{}');
const Q = String(process.env.DEALER_Q || '').trim();
const PUB = Buffer.from(String(process.env.PUBKEY || ''), 'base64').toString('utf8');
if (!sa.private_key || !Q || !PUB.includes('PUBLIC KEY')) { console.error('ต้องมี SA_KEY, DEALER_Q, PUBKEY'); process.exit(1); }
const b64 = (x) => Buffer.from(x).toString('base64url');
async function idToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: sa.private_key_id }));
  const body = b64(JSON.stringify({ iss: sa.client_email, sub: sa.client_email, aud: sa.token_uri, iat: now, exp: now + 3600, target_audience: BASE }));
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key, 'base64url');
  const r = await fetch(sa.token_uri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + body + '.' + sig }) });
  if (!r.ok) throw new Error('token ' + r.status);
  return (await r.json()).id_token;
}
let TOKEN = await idToken();
async function api(path, params) {
  const u = new URL(BASE + path); Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));
  for (let a = 0; a < 5; a++) {
    const r = await fetch(u, { headers: { authorization: 'Bearer ' + TOKEN } });
    if (r.status === 401 && a === 0) { TOKEN = await idToken(); continue; }
    if (r.status >= 500) { await new Promise((s) => setTimeout(s, 2000 * (a + 1))); continue; }
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + path);
    return r.json();
  }
  throw new Error('fail ' + path);
}
async function all(ds, params) { const out = []; for (let p = 1; ; p++) { const b = await api('/v1/' + ds, { ...params, page: p, page_size: 1000 }); out.push(...(b.data || [])); if (!b.pagination?.has_next_page) return out; } }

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
let cids0;const cids = claims.map((c) => c.claim_id), hist = [], parts = [];
for (let i = 0; i < cids.length; i += 300) {
  const p = { claim_id: cids.slice(i, i + 300).join(',') };
  hist.push(...await all('service.claim_status_history', p));
  if (can('service.claim_parts')) parts.push(...await all('service.claim_parts', p));
}
const FROM = String(process.env.FROM || ''), TO = String(process.env.TO || '');
if (FROM) { const inR = (t) => { const d = String(t || '').slice(0, 10); return d >= FROM && (!TO || d <= TO) };
  const keep = new Set(hist.filter((h) => inR(h.changed_at)).map((h) => h.claim_id));
  claims.forEach((c) => inR(c.current_status_at) && keep.add(c.claim_id));
  claims = claims.filter((c) => keep.has(c.claim_id)); const ks = new Set(claims.map((c) => c.claim_id));
  hist.splice(0, hist.length, ...hist.filter((h) => ks.has(h.claim_id))); parts.splice(0, parts.length, ...parts.filter((h) => ks.has(h.claim_id))); }
const statuses = can('service.status_list') ? await all('service.status_list', {}) : [];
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
