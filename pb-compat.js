/* ตัวแปลงให้แอปใช้ PocketBase แทน Supabase โดยไม่ต้องแก้โค้ดแอป
   ทำงานเมื่อ config.js ตั้ง backend: 'pocketbase' และ pbUrl
   เลียนแบบเฉพาะส่วนของ supabase-js ที่แอปใช้: from().select/eq/like/in/or/order/range/limit/maybeSingle/upsert/delete,
   rpc('em_next_counter' | 'set_level'), auth.*, channel() (realtime ของ em_docs) */
(function () {
  const cfg = window.EM_CONFIG || {};
  if (cfg.backend !== 'pocketbase' || !/^https:\/\//.test(cfg.pbUrl || '')) return;
  const BASE = cfg.pbUrl.replace(/\/+$/, '');
  const KEY = 'em-pb-auth';
  const TABLE = { em_docs: 'em_docs', profiles: 'users', counters: 'counters' };

  let auth = null;
  try { auth = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { auth = null; }
  const saveAuth = (a) => { auth = a; try { a ? localStorage.setItem(KEY, JSON.stringify(a)) : localStorage.removeItem(KEY); } catch (e) {} };

  async function api(method, path, body) {
    const h = { 'Content-Type': 'application/json' };
    if (auth && auth.token) h.Authorization = auth.token;
    let r;
    try { r = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { return { error: { message: 'เชื่อมต่อฐานข้อมูลไม่ได้: ' + (e && e.message || e), status: 0 } }; }
    let j = null; try { j = r.status === 204 ? null : await r.json(); } catch (e) { j = null; }
    if (!r.ok) return { error: { message: (j && j.message) || ('HTTP ' + r.status), status: r.status, details: j && j.data } };
    return { data: j };
  }
  const qv = (v) => '"' + String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const enc = encodeURIComponent;

  function rowOut(table, rec) {
    if (table === 'profiles') return { id: rec.id, name: rec.name || '', email: rec.email || '', level: rec.level || 'none' };
    if (table === 'counters') return { key: rec.key, n: rec.n };
    return { path: rec.path, coll: rec.coll, data: rec.data };
  }
  function pick(row, cols) {
    if (!cols || cols === '*') return row;
    const o = {}; cols.split(',').map((c) => c.trim()).filter(Boolean).forEach((c) => { o[c] = row[c]; }); return o;
  }

  class Query {
    constructor(table) { this.table = table; this.coll = TABLE[table] || table; this.f = []; this.sort = ''; this.from = 0; this.to = null; this.lim = null; this.op = 'select'; this.one = false; this.cols = '*'; }
    select(cols) { if (this.op === 'select') this.cols = cols || '*'; return this; }
    eq(k, v) { this.f.push(k + '=' + qv(v)); return this; }
    neq(k, v) { this.f.push(k + '!=' + qv(v)); return this; }
    like(k, v) { this.f.push(k + '~' + qv(v)); return this; }
    ilike(k, v) { return this.like(k, v); }
    in(k, arr) { const a = (arr || []).map((v) => k + '=' + qv(v)); this.f.push(a.length ? '(' + a.join(' || ') + ')' : 'id="__none__"'); return this; }
    or(str) {
      const parts = String(str || '').split(',').map((p) => { const m = p.match(/^([a-z_]+)\.(eq|ilike|like)\.(.*)$/); if (!m) return null; const v = m[3].replace(/^%|%$/g, ''); return m[2] === 'eq' ? m[1] + '=' + qv(v) : m[1] + '~' + qv(v); }).filter(Boolean);
      if (parts.length) this.f.push('(' + parts.join(' || ') + ')'); return this;
    }
    order(k, o) { this.sort = (o && o.ascending === false ? '-' : '') + k; return this; }
    range(a, b) { this.from = a; this.to = b; return this; }
    limit(n) { this.lim = n; return this; }
    maybeSingle() { this.one = true; if (this.lim == null) this.lim = 1; return this; }
    single() { return this.maybeSingle(); }
    upsert(row) { this.op = 'upsert'; this.row = row; return this; }
    insert(row) { return this.upsert(row); }
    delete() { this.op = 'delete'; return this; }
    then(res, rej) { return this.exec().then(res, rej); }
    filter() { return this.f.length ? '&filter=' + enc(this.f.join(' && ')) : ''; }
    async list(start, end) {
      const n = end - start + 1;
      if (n > 0 && n <= 500 && start % n === 0) { // ขอเฉพาะช่วงที่ต้องการพอดี (เดิมโหลดทีละ 500 แถวแล้วตัดทิ้ง → โหลดเกิน ~12 เท่า)
        const r = await api('GET', `/api/collections/${this.coll}/records?page=${start / n + 1}&perPage=${n}&skipTotal=1${this.sort ? '&sort=' + enc(this.sort) : ''}${this.filter()}`);
        if (r.error) return r;
        return { data: (r.data && r.data.items) || [] };
      }
      const P = 500, out = [];
      for (let page = Math.floor(start / P) + 1; ; page++) {
        const r = await api('GET', `/api/collections/${this.coll}/records?page=${page}&perPage=${P}&skipTotal=1${this.sort ? '&sort=' + enc(this.sort) : ''}${this.filter()}`);
        if (r.error) return r;
        const items = (r.data && r.data.items) || [];
        const pageStart = (page - 1) * P;
        items.forEach((it, i) => { const idx = pageStart + i; if (idx >= start && idx <= end) out.push(it); });
        if (items.length < P || pageStart + P > end) break;
      }
      return { data: out };
    }
    async exec() {
      try {
        if (this.op === 'upsert') return await this.doUpsert();
        if (this.op === 'delete') return await this.doDelete();
        const start = this.from || 0;
        const end = this.to != null ? this.to : start + (this.lim != null ? this.lim : 1000) - 1;
        const last = this.lim != null ? Math.min(end, start + this.lim - 1) : end;
        const r = await this.list(start, last);
        if (r.error) return { data: null, error: r.error };
        const rows = r.data.map((x) => pick(rowOut(this.table, x), this.cols));
        return { data: this.one ? (rows[0] || null) : rows, error: null };
      } catch (e) { return { data: null, error: { message: String(e && e.message || e) } }; }
    }
    async doUpsert() {
      const rows = Array.isArray(this.row) ? this.row : [this.row];
      for (const row of rows) {
        const body = { path: row.path, coll: row.coll || String(row.path || '').split('/')[0], data: row.data };
        const f = await api('GET', `/api/collections/${this.coll}/records?perPage=1&skipTotal=1&fields=id&filter=${enc('path=' + qv(body.path))}`);
        if (f.error) return { data: null, error: f.error };
        const id = f.data.items[0] && f.data.items[0].id;
        let r = id ? await api('PATCH', `/api/collections/${this.coll}/records/${id}`, body) : await api('POST', `/api/collections/${this.coll}/records`, body);
        if (r.error && !id && r.error.status === 400) {
          const g = await api('GET', `/api/collections/${this.coll}/records?perPage=1&skipTotal=1&fields=id&filter=${enc('path=' + qv(body.path))}`);
          const id2 = g.data && g.data.items[0] && g.data.items[0].id;
          if (id2) r = await api('PATCH', `/api/collections/${this.coll}/records/${id2}`, body);
        }
        if (r.error) return { data: null, error: r.error };
      }
      return { data: null, error: null };
    }
    async doDelete() {
      if (!this.f.length) return { data: null, error: { message: 'delete without filter' } };
      const r = await this.list(0, 999);
      if (r.error) return { data: null, error: r.error };
      for (const it of r.data) { const d = await api('DELETE', `/api/collections/${this.coll}/records/${it.id}`); if (d.error) return { data: null, error: d.error }; }
      return { data: null, error: null };
    }
  }

  async function nextCounter(k) {
    for (let i = 0; i < 5; i++) {
      const f = await api('GET', `/api/collections/counters/records?perPage=1&skipTotal=1&filter=${enc('key=' + qv(k))}`);
      if (f.error) return { data: null, error: f.error };
      const rec = f.data.items[0];
      if (rec) { const u = await api('PATCH', `/api/collections/counters/records/${rec.id}`, { 'n+': 1 }); if (!u.error) return { data: u.data.n, error: null }; return { data: null, error: u.error }; }
      const c = await api('POST', '/api/collections/counters/records', { key: k, n: 1 });
      if (!c.error) return { data: 1, error: null };
    }
    return { data: null, error: { message: 'counter failed' } };
  }

  /* ---------- realtime (one shared SSE connection) ---------- */
  const rtSubs = new Set(); let es = null, clientId = null;
  async function rtSubscribe() {
    if (!clientId) return;
    await api('POST', '/api/realtime', { clientId, subscriptions: ['em_docs'] });
  }
  function rtStart() {
    if (es || typeof EventSource === 'undefined') return;
    es = new EventSource(BASE + '/api/realtime');
    let connects = 0;
    es.addEventListener('PB_CONNECT', (e) => { try { clientId = JSON.parse(e.data).clientId; } catch (x) { clientId = e.lastEventId; } rtSubscribe(); if (connects++) window.dispatchEvent(new Event('em-rt-reconnect')); });
    es.addEventListener('em_docs', (e) => {
      let m = null; try { m = JSON.parse(e.data); } catch (x) { return; }
      const rec = (m && m.record) || {};
      const p = { eventType: (m.action || '').toUpperCase(), new: m.action === 'delete' ? {} : { path: rec.path, data: rec.data }, old: { path: rec.path } }; // ส่งข้อมูลมาด้วย ไม่ต้องโหลดซ้ำ
      rtSubs.forEach((cb) => { try { cb(p); } catch (x) {} });
    });
    es.onerror = () => { /* EventSource reconnects by itself; PB_CONNECT fires again */ };
  }
  function channel() {
    const mine = [];
    const ch = {
      on(type, _f, cb) { if (type === 'postgres_changes' && cb) mine.push(cb); return ch; },
      subscribe() { mine.forEach((cb) => rtSubs.add(cb)); if (mine.length) rtStart(); return ch; },
      send() { return Promise.resolve('ok'); },
      unsubscribe() { mine.forEach((cb) => rtSubs.delete(cb)); return Promise.resolve('ok'); }
    };
    return ch;
  }

  /* ---------- auth ---------- */
  const sessOf = () => (auth && auth.record ? { access_token: auth.token, user: { id: auth.record.id, email: auth.record.email } } : null);
  const authApi = {
    async getSession() {
      if (!auth || !auth.token) return { data: { session: null }, error: null };
      const r = await api('POST', '/api/collections/users/auth-refresh');
      if (r.error) { if (r.error.status === 401 || r.error.status === 403 || r.error.status === 404) saveAuth(null); return { data: { session: r.error.status ? null : sessOf() }, error: null }; }
      saveAuth({ token: r.data.token, record: r.data.record });
      if (rtSubs.size) rtSubscribe();
      return { data: { session: sessOf() }, error: null };
    },
    async signInWithPassword({ email, password }) {
      const r = await api('POST', '/api/collections/users/auth-with-password', { identity: email, password });
      if (r.error) return { data: { session: null }, error: { message: r.error.status === 400 ? 'Invalid login credentials' : r.error.message } };
      saveAuth({ token: r.data.token, record: r.data.record });
      return { data: { session: sessOf() }, error: null };
    },
    async signUp({ email, password, options }) {
      const name = (options && options.data && options.data.name) || '';
      const c = await api('POST', '/api/collections/users/records', { email, password, passwordConfirm: password, name, level: 'none', emailVisibility: true });
      if (c.error) {
        const d = c.error.details || {};
        const msg = d.email ? 'อีเมลนี้ใช้ไม่ได้หรือมีบัญชีอยู่แล้ว' : d.password ? 'รหัสผ่านไม่ผ่านเงื่อนไข' : c.error.message;
        return { data: { session: null }, error: { message: msg } };
      }
      return authApi.signInWithPassword({ email, password });
    },
    async signOut() { saveAuth(null); return { error: null }; },
    async updateUser({ password }) {
      if (!auth || !auth.record) return { error: { message: 'ยังไม่ได้เข้าสู่ระบบ' } };
      const old = window.prompt('ยืนยันรหัสผ่านเดิมก่อนตั้งรหัสใหม่');
      if (!old) return { error: { message: 'ต้องใส่รหัสผ่านเดิม' } };
      const r = await api('PATCH', `/api/collections/users/records/${auth.record.id}`, { password, passwordConfirm: password, oldPassword: old });
      if (r.error) return { error: { message: r.error.status === 400 ? 'รหัสผ่านเดิมไม่ถูกต้อง' : r.error.message } };
      const email = auth.record.email; await authApi.signInWithPassword({ email, password });
      return { error: null };
    },
    async resetPasswordForEmail(email) {
      const r = await api('POST', '/api/collections/users/request-password-reset', { email });
      return { data: null, error: r.error ? { message: r.error.message } : null };
    }
  };

  async function rpc(name, args) {
    if (name === 'em_next_counter') return nextCounter(args.k);
    if (name === 'set_level') { const r = await api('PATCH', `/api/collections/users/records/${args.uid}`, { level: args.lvl }); return { data: null, error: r.error || null }; }
    return { data: null, error: { message: 'rpc ' + name + ' not available' } };
  }

  const client = { from: (t) => new Query(t), rpc, auth: authApi, channel, removeChannel() { return Promise.resolve('ok'); } };
  window.supabase = { createClient: () => client, __pocketbase: true };
})();
