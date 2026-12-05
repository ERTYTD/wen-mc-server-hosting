/**
 * WEN MC 服务器控制面（独立后端）
 *
 * 职责：玩家购买服务器 / 服务器配置 / 服务器公开列表。
 * 游戏后端（wen-mc-mp-server）只管房间与存档，通过 /api/srv/registry 拉取这里的服务器清单。
 *
 * 环境变量：
 *   PORT              监听端口（平台自动注入）
 *   DATA_DIR          数据目录（默认 /data，可挂持久卷）
 *   MAIN_API_URL      账号后端地址（默认线上 wen-mc-mp-server）
 *   INTERNAL_KEY      内部密钥（游戏后端拉 registry 用，默认 WEN-INTERNAL-2026）
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || '/data';
const DATA_FILE = path.join(DATA_DIR, 'hosting.json');
const MAIN_API_URL = (process.env.MAIN_API_URL || 'https://wen-mc-mp-server-production.up.railway.app').replace(/\/+$/, '');
const INTERNAL_KEY = process.env.INTERNAL_KEY || 'WEN-INTERNAL-2026';

const PLANS = {
  beginner: { id: 'beginner', name: '初级服务器', price: 20,  days: 30,   max: 30 },
  medium:   { id: 'medium',   name: '中级服务器', price: 50,  days: 365,  max: 60 },
  super:    { id: 'super',    name: '超级服务器', price: 100, days: 3650, max: 100 }
};

// ===== 持久化：文件（可挂卷），失败退内存 =====
const DB = { mode: 'file', data: { servers: {}, index: [] }, timer: null };
function loadDB() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (j && j.servers) DB.data = { servers: j.servers, index: j.index || [] };
    }
    DB.mode = 'file';
  } catch (e) { console.error('文件存储不可用，改用内存：', e && e.message); DB.mode = 'memory'; }
}
function flush() {
  if (DB.mode !== 'file') return;
  if (DB.timer) clearTimeout(DB.timer);
  DB.timer = setTimeout(() => {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify(DB.data)); } catch (e) { console.error('写盘失败', e && e.message); }
  }, 1500);
}
function getRec(code) { return DB.data.servers[code] || null; }
function putRec(rec) {
  DB.data.servers[rec.code] = rec;
  if (!DB.data.index.includes(rec.code)) DB.data.index.push(rec.code);
  flush();
}

// ===== 工具 =====
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > (limit || 4e6)) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve({}); } });
  });
}
function newCode() { return 'S' + crypto.randomBytes(4).toString('hex').toUpperCase(); }
function newToken(code) { return 'WEN-' + code + '-' + crypto.randomBytes(5).toString('hex'); }

function publicSrv(rec, withToken) {
  const out = {
    code: rec.code, name: rec.name, owner: rec.owner, ownerName: rec.ownerName || '',
    plan: rec.plan, planName: (PLANS[rec.plan] || {}).name || rec.plan,
    max: rec.max, mode: rec.mode || 'survival', difficulty: rec.difficulty || 'normal',
    desc: rec.desc || '', created: rec.created, expires: rec.expires,
    expired: Date.now() > (rec.expires || 0)
  };
  if (withToken) out.token = rec.token;
  return out;
}

// 账号校验：交给账号后端（主后端）验证 uuid + api
const ACC_CACHE = new Map();
async function verifyAccount(uuid, api) {
  if (!uuid || !api) return null;
  const ck = uuid + '|' + api;
  const hit = ACC_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 60000) return hit.acc;
  try {
    const r = await fetch(MAIN_API_URL + '/api/acc/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid, api })
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !j.ok || !j.account) return null;
    ACC_CACHE.set(ck, { at: Date.now(), acc: j.account });
    return j.account;
  } catch (e) { return null; }
}

const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '');

  if (p === '/health') {
    return json(res, 200, {
      ok: true, store: DB.mode, main: MAIN_API_URL,
      servers: Object.keys(DB.data.servers).length
    });
  }

  // 游戏后端拉取服务器清单（含凭证）
  if (p === '/api/srv/registry' && req.method === 'GET') {
    if (url.searchParams.get('key') !== INTERNAL_KEY) return json(res, 403, { ok: false, error: '内部密钥错误' });
    const servers = Object.values(DB.data.servers).map(r => Object.assign(publicSrv(r, true), {
      token: r.token
    }));
    return json(res, 200, { ok: true, servers });
  }

  // 购买新服务器
  if (p === '/api/srv/create' && req.method === 'POST') {
    const body = await readBody(req);
    const acc = await verifyAccount(String(body.uuid || ''), String(body.api || ''));
    if (!acc) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const plan = PLANS[String(body.plan || '')];
    if (!plan) return json(res, 400, { ok: false, error: '套餐不存在' });
    const mineCount = Object.values(DB.data.servers).filter(r => r.owner === acc.uuid).length;
    if (mineCount >= 5) return json(res, 400, { ok: false, error: '每个账号最多开 5 台服务器' });
    let code = newCode();
    while (getRec(code)) code = newCode();
    const now = Date.now();
    const rec = {
      code,
      name: String(body.name || '').trim().slice(0, 24) || (plan.name + ' · ' + (acc.username || '玩家')),
      owner: acc.uuid, ownerName: acc.username || '',
      plan: plan.id, max: plan.max, mode: 'survival', difficulty: 'normal', desc: '',
      token: newToken(code), created: now, expires: now + plan.days * 86400000
    };
    putRec(rec);
    console.log('[服务器] ' + (acc.username || acc.uuid) + ' 开通 ' + rec.name + '（' + code + '）');
    return json(res, 200, { ok: true, server: publicSrv(rec, true), plan });
  }

  // 我的服务器
  if (p === '/api/srv/mine' && req.method === 'GET') {
    const acc = await verifyAccount(url.searchParams.get('uuid') || '', url.searchParams.get('api') || '');
    if (!acc) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const servers = Object.values(DB.data.servers).filter(r => r.owner === acc.uuid).map(r => publicSrv(r, true));
    return json(res, 200, { ok: true, servers });
  }

  // 修改配置
  if (p === '/api/srv/config' && req.method === 'PUT') {
    const body = await readBody(req);
    const acc = await verifyAccount(String(body.uuid || ''), String(body.api || ''));
    if (!acc) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const rec = getRec(String(body.code || ''));
    if (!rec) return json(res, 404, { ok: false, error: '服务器不存在' });
    if (rec.owner !== acc.uuid) return json(res, 403, { ok: false, error: '这不是你的服务器' });
    if (body.name != null) {
      const name = String(body.name).trim().slice(0, 24);
      if (name.length < 2) return json(res, 400, { ok: false, error: '服务器名称至少 2 个字符' });
      rec.name = name;
    }
    if (body.desc != null) rec.desc = String(body.desc).trim().slice(0, 60);
    if (body.max != null) {
      const max = Math.floor(Number(body.max));
      if (!Number.isFinite(max) || max < 5 || max > 100) return json(res, 400, { ok: false, error: '人数上限需要 5-100' });
      rec.max = max;
    }
    if (body.mode != null) {
      if (!['survival', 'creative', 'adventure', 'spectator'].includes(body.mode)) return json(res, 400, { ok: false, error: '游戏模式不合法' });
      rec.mode = body.mode;
    }
    if (body.difficulty != null) {
      if (!['peaceful', 'easy', 'normal', 'hard'].includes(body.difficulty)) return json(res, 400, { ok: false, error: '难度不合法' });
      rec.difficulty = body.difficulty;
    }
    putRec(rec);
    return json(res, 200, { ok: true, server: publicSrv(rec, true) });
  }

  // 公开列表
  if (p === '/api/srv/list' && req.method === 'GET') {
    const servers = Object.values(DB.data.servers)
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .map(r => publicSrv(r, false));
    return json(res, 200, { ok: true, servers });
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('WEN MC server hosting backend');
});

loadDB();
server.listen(PORT, '0.0.0.0', () => {
  console.log('WEN MC hosting backend on ' + PORT + '，账号后端 ' + MAIN_API_URL);
});
process.on('SIGTERM', () => { try { if (DB.mode === 'file') fs.writeFileSync(DATA_FILE, JSON.stringify(DB.data)); } catch (e) {} process.exit(0); });
