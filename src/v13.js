/**
 * Profesyonel IPTV Yönetim Paneli — Cloudflare Workers + D1 (v13.6)
 * Tam Özellikli: Canlı Kanallar, VOD, M3U/M3U8, Xtream Codes, Stalker/MAG (MAC),
 * Stremio Addon & Manifest Import (Anthology uyumlu), EPG (XMLTV),
 * Kategori Yönetimi, DNS/IP Testi, Otomatik Senkron, Sağlık Taraması, Raporlar
 * + Kategori, Canlı Kanal ve VOD Sıralama (sort_order) Desteği.
 */

const DEFAULT_ADMIN_USER = "admin";
const DEFAULT_ADMIN_PASS = "admin123";
const SESSION_TTL_SEC = 60 * 60 * 24 * 7;

// =========================================================
// 1. VERİTABANI ŞEMASI (Otomatik Kurulum & Migrasyon)
// =========================================================
let schemaReady = false;

async function ensureSchema(db) {
  if (schemaReady) return;
  const stmts = [
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      sort_order INTEGER DEFAULT 0,
      default_dns TEXT DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      stream_url TEXT NOT NULL,
      backup_url TEXT DEFAULT '',
      logo TEXT DEFAULT '',
      group_name TEXT DEFAULT 'Genel',
      epg_id TEXT DEFAULT '',
      custom_headers TEXT DEFAULT '',
      is_active INTEGER DEFAULT 1,
      fail_count INTEGER DEFAULT 0,
      last_status INTEGER DEFAULT 0,
      last_checked TEXT DEFAULT '',
      views INTEGER DEFAULT 0,
      is_vod INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      mac_address TEXT DEFAULT '',
      portal_mode TEXT DEFAULT 'both',
      max_connections INTEGER DEFAULT 1,
      expires_at TEXT DEFAULT '',
      is_active INTEGER DEFAULT 1,
      allowed_groups TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sync_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      last_sync TEXT DEFAULT '',
      last_count INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS epg_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      last_sync TEXT DEFAULT '',
      is_active INTEGER DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS dns_hosts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host TEXT UNIQUE NOT NULL,
      label TEXT DEFAULT '',
      last_status TEXT DEFAULT '',
      last_latency_ms INTEGER DEFAULT 0,
      last_checked TEXT DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT DEFAULT 'INFO',
      module TEXT DEFAULT 'SYSTEM',
      message TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS custom_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      allowed_groups TEXT DEFAULT '',
      channel_ids TEXT DEFAULT '',
      include_vod INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`
  ];

  await db.batch(stmts.map((s) => db.prepare(s)));

  // Mevcut kurulumlarda sort_order kolonu yoksa otomatik ekle
  try {
    await db.prepare(`ALTER TABLE channels ADD COLUMN sort_order INTEGER DEFAULT 0`).run();
  } catch {}
  try {
    await db.prepare(`ALTER TABLE categories ADD COLUMN sort_order INTEGER DEFAULT 0`).run();
  } catch {}

  const defaults = [
    ["admin_user", DEFAULT_ADMIN_USER],
    ["admin_pass", DEFAULT_ADMIN_PASS],
    ["global_user_agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"],
    ["global_referer", ""],
    ["server_label", "popescu"],
    ["stalker_portal_enabled", "1"],
    ["xtream_enabled", "1"],
    ["direct_mode_default", "0"],
    ["stream_buffer_delay_sec", "55"]
  ];
  await db.batch(
    defaults.map(([k, v]) =>
      db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`).bind(k, v)
    )
  );
  schemaReady = true;
}

// =========================================================
// 2. YARDIMCI FONKSİYONLAR
// =========================================================
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      ...extra
    }
  });
}

function getCookie(req, name) {
  const cookie = req.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function randomToken(len = 24) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  const aa = String(a || "");
  const bb = String(b || "");
  if (aa.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa.charCodeAt(i) ^ bb.charCodeAt(i);
  return diff === 0;
}

function normalizeMac(mac) {
  return String(mac || "").trim().toUpperCase().replace(/[^0-9A-F:]/g, "");
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cleanChannelName(name) {
  return String(name || "")
    .replace(/\b(TR|HD|FHD|UHD|4K|SD|HEVC|H265|VIP|RAW)\b\s*[:|-]?/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function getSettingsMap(db) {
  const { results } = await db.prepare(`SELECT key, value FROM settings`).all();
  const map = {};
  for (const r of results || []) map[r.key] = r.value;
  return map;
}

async function getCategoryOrderMap(db) {
  const { results } = await db.prepare(`SELECT name, sort_order FROM categories`).all();
  const map = {};
  for (const r of results || []) {
    map[String(r.name || "Genel").trim().toLowerCase()] = Number(r.sort_order || 0);
  }
  return map;
}

function sortCategoriesByOrder(names, catOrderMap) {
  return [...names].sort((a, b) => {
    const oa = catOrderMap[String(a || "Genel").trim().toLowerCase()] ?? 0;
    const ob = catOrderMap[String(b || "Genel").trim().toLowerCase()] ?? 0;
    if (oa !== ob) return oa - ob;
    return String(a || "").localeCompare(String(b || ""), "tr");
  });
}

async function addLog(db, level, module, message) {
  try {
    await db
      .prepare(`INSERT INTO logs (level, module, message) VALUES (?, ?, ?)`)
      .bind(level, module, String(message).slice(0, 500))
      .run();
  } catch {}
}

async function kvGet(kv, key) {
  if (!kv) return null;
  try { return await kv.get(key); } catch { return null; }
}
async function kvPut(kv, key, val, ttlSec = 600) {
  if (!kv) return;
  try { await kv.put(key, typeof val === "string" ? val : JSON.stringify(val), { expirationTtl: ttlSec }); } catch {}
}
async function kvBumpVersion(kv) {
  if (!kv) return;
  try { await kv.put("cache_ver", String(Date.now())); } catch {}
}
async function kvGetVersion(kv) {
  if (!kv) return "0";
  try { return (await kv.get("cache_ver")) || "0"; } catch { return "0"; }
}

function parseBulkChannels(rawText, format = "auto") {
  const text = String(rawText || "").trim();
  const items = [];
  const skipped = [];
  if (!text) return { items, skipped };

  let detected = format;
  if (detected === "auto") {
    if (text.startsWith("[") || text.startsWith("{")) detected = "json";
    else if (text.includes("|")) detected = "pipe";
    else if (text.includes(",")) detected = "csv";
    else detected = "lines";
  }

  if (detected === "json") {
    try {
      const parsed = JSON.parse(text);
      const arr = Array.isArray(parsed) ? parsed : (parsed.channels || parsed.items || parsed.metas || []);
      arr.forEach((row, i) => {
        const stream_url = String(row.stream_url || row.url || row.cmd || "").replace(/^ffmpeg\s+/i, "").trim();
        if (!/^https?:\/\//i.test(stream_url)) {
          skipped.push({ line: i + 1, reason: "Geçersiz URL", raw: JSON.stringify(row).slice(0, 120) });
          return;
        }
        items.push({
          name: String(row.name || row.title || `Kanal ${i + 1}`).trim(),
          group_name: String(row.group_name || row.group || row.category || "Genel").trim(),
          stream_url,
          backup_url: String(row.backup_url || "").trim(),
          logo: String(row.logo || row.stream_icon || row.poster || "").trim(),
          epg_id: String(row.epg_id || row.tvg_id || "").trim(),
          is_vod: row.is_vod ? 1 : 0,
          sort_order: Number(row.sort_order || 0)
        });
      });
      return { items, skipped };
    } catch (e) {
      return { items: [], skipped: [{ line: 1, reason: "JSON parse hatası: " + e.message, raw: text.slice(0, 120) }] };
    }
  }

  const lines = text.split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) return;
    if (idx === 0 && detected === "csv" && /^name\s*,/i.test(line)) return;

    let name = "", group_name = "Genel", stream_url = "";
    if (line.includes("|")) {
      const parts = line.split("|").map((p) => p.trim());
      if (parts.length >= 3) [name, group_name, stream_url] = parts;
      else if (parts.length === 2) [name, stream_url] = parts;
    } else if (detected === "csv" && line.includes(",")) {
      const parts = line.split(",").map((p) => p.trim().replace(/^"|"$/g, ""));
      if (parts.length >= 3) [name, group_name, stream_url] = parts;
      else if (parts.length === 2) [name, stream_url] = parts;
    } else if (/^https?:\/\//i.test(line)) {
      stream_url = line;
      name = decodeURIComponent(line.split("/").pop() || `Kanal ${idx + 1}`);
    }

    if (!/^https?:\/\//i.test(stream_url)) {
      skipped.push({ line: idx + 1, reason: "Geçersiz veya eksik URL", raw: line.slice(0, 120) });
      return;
    }
    items.push({
      name: name || `Kanal ${idx + 1}`,
      group_name: group_name || "Genel",
      stream_url,
      backup_url: "",
      logo: "",
      epg_id: "",
      is_vod: 0,
      sort_order: 0
    });
  });

  return { items, skipped };
}

function parseM3U(text) {
  const lines = String(text || "").split(/\r?\n/);
  const items = [];
  let current = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const name = (line.split(",").pop() || "Kanal").trim();
      const logo = (line.match(/tvg-logo="([^"]*)"/i) || [])[1] || "";
      const group = (line.match(/group-title="([^"]*)"/i) || [])[1] || "Genel";
      const epgId = (line.match(/tvg-id="([^"]*)"/i) || [])[1] || "";
      current = { name, logo, group_name: group, epg_id: epgId };
    } else if (!line.startsWith("#") && /^https?:\/\//i.test(line)) {
      if (current) {
        items.push({ ...current, stream_url: line });
        current = null;
      } else {
        items.push({
          name: line.split("/").pop() || "Kanal",
          stream_url: line,
          logo: "",
          group_name: "Genel",
          epg_id: ""
        });
      }
    }
  }
  return items;
}

function extractStreamUrlFromStremioObj(obj) {
  if (!obj) return "";
  if (typeof obj === "string") {
    return /^https?:\/\//i.test(obj.trim()) ? obj.trim() : "";
  }
  const direct = obj.url || obj.stream_url || obj.externalUrl || "";
  if (typeof direct === "string" && /^https?:\/\//i.test(direct.trim())) {
    return direct.trim();
  }
  if (Array.isArray(obj.streams)) {
    for (const s of obj.streams) {
      const u = extractStreamUrlFromStremioObj(s);
      if (u) return u;
    }
  }
  if (obj.ytId) {
    return `https://www.youtube.com/watch?v=${String(obj.ytId).trim()}`;
  }
  return "";
}

function cleanCatalogTitle(name, fallback) {
  const cleaned = String(name || fallback || "Stremio TV")
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "Stremio TV";
}

async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", "Accept": "application/json,*/*" },
      redirect: "follow",
      signal: ctrl.signal
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function checkAdminAuth(req, db) {
  const token =
    getCookie(req, "iptv_session") ||
    (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const now = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare(`SELECT token, username, expires_at FROM sessions WHERE token = ? AND expires_at > ?`)
    .bind(token, now)
    .first();
  return row || null;
}

function parseCsvList(str) {
  return String(str || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function channelAllowedForFilter(ch, allowedGroups, channelIds) {
  if (channelIds && channelIds.length) {
    if (!channelIds.includes(String(ch.id))) return false;
  }
  if (allowedGroups && allowedGroups.length) {
    const g = String(ch.group_name || "Genel").trim().toLowerCase();
    const ok = allowedGroups.some((ag) => ag.toLowerCase() === g);
    if (!ok) return false;
  }
  return true;
}

function filterChannelsList(rows, allowedGroupsStr, channelIdsStr = "") {
  const ag = parseCsvList(allowedGroupsStr);
  const cids = parseCsvList(channelIdsStr);
  if (!ag.length && !cids.length) return rows || [];
  return (rows || []).filter((ch) => channelAllowedForFilter(ch, ag, cids));
}

async function verifyStreamUser(db, username, password) {
  if (!username || !password) return null;
  const user = await db
    .prepare(`SELECT * FROM users WHERE username = ? AND is_active = 1`)
    .bind(username)
    .first();
  if (!user) return null;
  if (!timingSafeEqual(user.password, password)) return null;
  if (user.expires_at && new Date(user.expires_at).getTime() < Date.now()) return null;
  return user;
}

// =========================================================
// 3. PROXY, 302 DIRECT & HLS 50-60 SN TAMPONLU ÖNBELLEK MOTORU
// =========================================================
function resolveStreamUrl(baseUrl, rel) {
  try {
    return new URL(rel, baseUrl).href;
  } catch {
    return rel;
  }
}

function encodeB64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeB64Url(b64) {
  const norm = String(b64 || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function applyHlsDelayAndRewrite(m3u8Text, baseUrl, workerOrigin, delaySec) {
  const lines = String(m3u8Text || "").split(/\r?\n/);
  const out = [];
  const segments = [];
  let pendingTags = [];
  let mediaSeq = 0;
  let targetDuration = 6;
  let isMaster = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSeq = parseInt(line.split(":")[1] || "0", 10) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      targetDuration = parseFloat(line.split(":")[1] || "6") || 6;
      out.push(line);
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const durMatch = line.match(/#EXTINF:([0-9.]+)/);
      const dur = durMatch ? parseFloat(durMatch[1]) || targetDuration : targetDuration;
      pendingTags.push({ line, dur });
      continue;
    }
    if (line.startsWith("#")) {
      if (isMaster || segments.length === 0) out.push(line);
      else pendingTags.push({ line, dur: 0 });
      continue;
    }
    // URL satırı
    const absUrl = resolveStreamUrl(baseUrl, line);
    if (isMaster) {
      out.push(`${workerOrigin}/proxy/seg?u=${encodeURIComponent(encodeB64Url(absUrl))}&hls=1`);
      isMaster = false;
    } else {
      const dur = pendingTags.reduce((s, t) => s + t.dur, 0) || targetDuration;
      segments.push({ tags: pendingTags.map((t) => t.line), url: absUrl, dur });
      pendingTags = [];
    }
  }

  // Master playlist ise segment gecikmesi uygulamadan direkt döndür
  if (segments.length === 0) {
    return lines
      .map((raw) => {
        const l = raw.trim();
        if (!l || l.startsWith("#")) return l;
        const absUrl = resolveStreamUrl(baseUrl, l);
        return `${workerOrigin}/proxy/seg?u=${encodeURIComponent(encodeB64Url(absUrl))}&hls=1`;
      })
      .join("\n");
  }

  // 50-60 sn geriden gelecek şekilde son segmentleri kırp (en az 3 segment bırak)
  let totalDur = segments.reduce((s, seg) => s + seg.dur, 0);
  let trimmedCount = 0;
  let kept = segments;

  if (delaySec > 0 && segments.length > 4) {
    let dropDur = 0;
    let cutEnd = segments.length;
    for (let i = segments.length - 1; i >= 3; i--) {
      if (dropDur >= delaySec) break;
      dropDur += segments[i].dur;
      cutEnd = i;
    }
    if (cutEnd >= 3) {
      kept = segments.slice(0, cutEnd);
    }
  }

  out.push(`#EXT-X-MEDIA-SEQUENCE:${mediaSeq + trimmedCount}`);
  for (const seg of kept) {
    for (const tag of seg.tags) out.push(tag);
    out.push(`${workerOrigin}/proxy/seg?u=${encodeURIComponent(encodeB64Url(seg.url))}`);
  }
  return out.join("\n");
}

async function handleBufferedSegmentProxy(req, url, origin) {
  const b64 = url.searchParams.get("u") || "";
  const isHls = url.searchParams.get("hls") === "1";
  if (!b64) return new Response("Missing u", { status: 400 });

  let targetUrl = "";
  try {
    targetUrl = decodeB64Url(b64);
  } catch {
    return new Response("Invalid URL token", { status: 400 });
  }
  if (!/^https?:\/\//i.test(targetUrl)) return new Response("Invalid target", { status: 400 });

  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached) {
    const h = new Headers(cached.headers);
    h.set("X-Edge-Cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers: h });
  }

  const upstream = await fetch(targetUrl, {
    headers: {
      "User-Agent": req.headers.get("User-Agent") || "Mozilla/5.0",
      "Accept": "*/*"
    },
    redirect: "follow"
  });
  if (!upstream.ok) return new Response("Upstream error", { status: upstream.status });

  const ctype = upstream.headers.get("content-type") || "";
  if (isHls || targetUrl.toLowerCase().includes(".m3u8") || ctype.includes("mpegurl")) {
    const txt = await upstream.text();
    const rewritten = applyHlsDelayAndRewrite(txt, upstream.url || targetUrl, origin, 55);
    const resp = new Response(rewritten, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "public, max-age=55, s-maxage=55, stale-while-revalidate=15",
        "Access-Control-Allow-Origin": "*",
        "X-Edge-Cache": "MISS",
        "X-Buffer-Delay": "55s"
      }
    });
    await cache.put(cacheKey, resp.clone());
    return resp;
  }

  // Video segmenti (.ts / .m4s / .mp4) — 2 saat Edge önbellek
  const headers = new Headers();
  headers.set("Content-Type", ctype || "video/mp2t");
  headers.set("Cache-Control", "public, max-age=7200, s-maxage=7200, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Edge-Cache", "MISS");
  const resp = new Response(upstream.body, { status: 200, headers });
  await cache.put(cacheKey, resp.clone());
  return resp;
}

async function proxyStream(req, db, channel, settings = {}, origin = "") {
  try {
    await db.prepare(`UPDATE channels SET views = views + 1 WHERE id = ?`).bind(channel.id).run();
  } catch {}
  let targetUrl = channel.stream_url;
  if (channel.backup_url && /^https?:\/\//i.test(channel.backup_url)) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1400);
      const probe = await fetch(channel.stream_url, { method: "HEAD", redirect: "follow", signal: ctrl.signal });
      clearTimeout(t);
      if (probe.status >= 500 || probe.status === 404 || probe.status === 410) {
        targetUrl = channel.backup_url;
      }
    } catch {
      targetUrl = channel.backup_url;
    }
  }

  const delaySec = Math.max(0, Math.min(180, Number(settings.stream_buffer_delay_sec || 0)));
  const isM3u8 = targetUrl.toLowerCase().includes(".m3u8");

  // Tamponlu önbellek aktifse ve yayın HLS (.m3u8) ise 50-60 sn gecikmeli & Edge önbellekli sun
  if (delaySec > 0 && isM3u8 && origin) {
    const cache = caches.default;
    const cacheKey = new Request(`${origin}/__buf_m3u8/${channel.id}?d=${delaySec}`, { method: "GET" });
    const cached = await cache.match(cacheKey);
    if (cached) {
      const h = new Headers(cached.headers);
      h.set("X-Edge-Cache", "HIT");
      return new Response(cached.body, { status: 200, headers: h });
    }
    try {
      const r = await fetch(targetUrl, {
        headers: {
          "User-Agent": settings.global_user_agent || "Mozilla/5.0",
          ...(settings.global_referer ? { "Referer": settings.global_referer } : {})
        },
        redirect: "follow"
      });
      if (r.ok) {
        const text = await r.text();
        const rewritten = applyHlsDelayAndRewrite(text, r.url || targetUrl, origin, delaySec);
        const resp = new Response(rewritten, {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": `public, max-age=${Math.min(delaySec, 60)}, s-maxage=${Math.min(delaySec, 60)}, stale-while-revalidate=15`,
            "Access-Control-Allow-Origin": "*",
            "X-Edge-Cache": "MISS",
            "X-Buffer-Delay": `${delaySec}s`
          }
        });
        await cache.put(cacheKey, resp.clone());
        return resp;
      }
    } catch {}
  }

  return Response.redirect(targetUrl, 302);
}

// =========================================================
// 4. WORKER FETCH HANDLER
// =========================================================
export default {
  async fetch(req, env) {
    const db = env.DB;
    const kv = env.KV || null;
    if (!db) {
      return new Response("D1 veritabanı (env.DB) bağlı değil! wrangler.toml dosyasını kontrol edin.", { status: 500 });
    }
    await ensureSchema(db);

    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization"
        }
      });
    }

    // -------------------------------------------------------
    // A. GİRİŞ & ÇIKIŞ
    // -------------------------------------------------------
    if (path === "/api/login" && method === "POST") {
      const body = await req.json().catch(() => ({}));
      const settings = await getSettingsMap(db);
      if (
        timingSafeEqual(body.username, settings.admin_user || DEFAULT_ADMIN_USER) &&
        timingSafeEqual(body.password, settings.admin_pass || DEFAULT_ADMIN_PASS)
      ) {
        const token = randomToken(24);
        const expires = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
        await db.prepare(`INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)`)
          .bind(token, body.username, expires).run();
        await addLog(db, "INFO", "AUTH", `Admin girişi: ${body.username}`);
        return json({ ok: true, token }, 200, {
          "Set-Cookie": `iptv_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`
        });
      }
      return json({ ok: false, error: "Kullanıcı adı veya parola hatalı" }, 401);
    }

    if (path === "/api/logout" && method === "POST") {
      const token = getCookie(req, "iptv_session");
      if (token) await db.prepare(`DELETE FROM sessions WHERE token = ?`).bind(token).run();
      return json({ ok: true }, 200, {
        "Set-Cookie": `iptv_session=; Path=/; HttpOnly; Max-Age=0`
      });
    }

    // -------------------------------------------------------
    // B. CANLI YAYIN PROXY & TAMPONLU HLS SEGMENT ÖNBELLEĞİ
    // -------------------------------------------------------
    if (path === "/proxy/seg") {
      return handleBufferedSegmentProxy(req, url, url.origin);
    }

    const streamMatch = path.match(/^\/(?:stream|live)(?:\/[^/]+\/[^/]+)?\/(\d+)(?:\.\w+)?$/);
    if (streamMatch) {
      const id = Number(streamMatch[1]);
      const channel = await db.prepare(`SELECT * FROM channels WHERE id = ? AND is_active = 1`).bind(id).first();
      if (!channel) return new Response("Kanal bulunamadı", { status: 404 });
      const settings = await getSettingsMap(db);
      return proxyStream(req, db, channel, settings, url.origin);
    }

    // -------------------------------------------------------
    // C. STREMIO ADDON UÇ NOKTALARI
    // -------------------------------------------------------
    if (path === "/stremio/manifest.json") {
      return json({
        id: "org.popescu.iptv",
        version: "1.3.6",
        name: "popescu IPTV",
        description: "popescu Cloudflare Workers + D1 Canlı TV & VOD Eklentisi",
        resources: ["catalog", "stream"],
        types: ["tv"],
        idPrefixes: ["popescu:"],
        catalogs: [
          {
            type: "tv",
            id: "popescu_live",
            name: "popescu Canlı TV",
            extra: [{ name: "search", isRequired: false }]
          }
        ]
      });
    }

    if (path.startsWith("/stremio/catalog/tv/popescu_live")) {
      const { results } = await db
        .prepare(`
          SELECT c.id, c.name, c.logo, c.group_name
          FROM channels c
          LEFT JOIN categories cat ON cat.name = c.group_name
          WHERE c.is_active = 1 AND c.is_vod = 0
          ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC, COALESCE(c.sort_order, 0) ASC, c.name ASC
          LIMIT 1000
        `)
        .all();
      const metas = (results || []).map((c) => ({
        id: `popescu:${c.id}`,
        type: "tv",
        name: c.name,
        poster: c.logo || undefined,
        description: `Kategori: ${c.group_name || "Genel"}`
      }));
      return json({ metas });
    }

    const stStreamMatch = path.match(/^\/stremio\/stream\/tv\/popescu%3A(\d+)\.json$/) || path.match(/^\/stremio\/stream\/tv\/popescu:(\d+)\.json$/);
    if (stStreamMatch) {
      const id = Number(stStreamMatch[1]);
      const ch = await db.prepare(`SELECT id, name, stream_url FROM channels WHERE id = ? AND is_active = 1`).bind(id).first();
      if (!ch) return json({ streams: [] });
      return json({
        streams: [
          { name: "popescu Proxy", title: ch.name, url: `${url.origin}/stream/${ch.id}` },
          { name: "popescu Direct", title: `${ch.name} (Doğrudan)`, url: ch.stream_url }
        ]
      });
    }

    // -------------------------------------------------------
    // D. EPG (XMLTV) ÇIKTISI (Xtream Auth + Harici XMLTV Birleştirme)
    // -------------------------------------------------------
    if (path === "/xmltv.php" || path === "/epg.xml") {
      const user = url.searchParams.get("username") || "";
      const pass = url.searchParams.get("password") || "";
      if (path === "/xmltv.php" && (user || pass)) {
        const valid = await verifyStreamUser(db, user, pass);
        if (!valid) return new Response("Unauthorized", { status: 401 });
      }

      const { results: chans } = await db
        .prepare(`SELECT id, name, logo, epg_id FROM channels WHERE is_active = 1 AND is_vod = 0 ORDER BY COALESCE(sort_order, 0) ASC, name ASC LIMIT 2000`)
        .all();

      const validEpgIds = new Set(
        (chans || []).map((c) => String(c.epg_id || "").trim()).filter(Boolean)
      );

      const { results: epgSources } = await db
        .prepare(`SELECT url FROM epg_sources WHERE is_active = 1 ORDER BY id DESC`)
        .all();

      const cver = await kvGetVersion(kv);
      const progCacheKey = `epg_progs:${cver}:${(epgSources || []).map((s) => s.url).join("|")}`;
      let mergedProgrammes = await kvGet(kv, progCacheKey);

      if (!mergedProgrammes) {
        const progChunks = [];
        const MAX_PROGRAMMES = 5000;
        for (const src of epgSources || []) {
          if (progChunks.length >= MAX_PROGRAMMES) break;
          const srcUrl = String(src.url || "").trim();
          if (!/^https?:\/\//i.test(srcUrl)) continue;
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 8000);
            const r = await fetch(srcUrl, {
              headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/xml,text/xml,*/*" },
              redirect: "follow",
              signal: ctrl.signal
            });
            clearTimeout(timer);
            if (!r.ok) continue;
            const xml = await r.text();
            const matches = xml.match(/<programme\b[\s\S]*?<\/programme>/gi) || [];
            for (const p of matches) {
              if (progChunks.length >= MAX_PROGRAMMES) break;
              const chAttr = (p.match(/\bchannel=["']([^"']+)["']/i) || [])[1] || "";
              if (!validEpgIds.size || validEpgIds.has(chAttr.trim())) {
                progChunks.push(p);
              }
            }
          } catch {}
        }
        mergedProgrammes = progChunks.join("\n");
        if (mergedProgrammes) {
          await kvPut(kv, progCacheKey, mergedProgrammes, 3600);
        }
      }

      const lines = [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<tv generator-info-name="popescu-iptv-v13.6">`
      ];
      for (const ch of chans || []) {
        const cid = escapeXml(ch.epg_id || `popescu.${ch.id}`);
        lines.push(`  <channel id="${cid}">`);
        lines.push(`    <display-name>${escapeXml(ch.name)}</display-name>`);
        if (ch.logo) lines.push(`    <icon src="${escapeXml(ch.logo)}" />`);
        lines.push(`  </channel>`);
      }
      if (mergedProgrammes) lines.push(mergedProgrammes);
      lines.push(`</tv>`);

      return new Response(lines.join("\n"), {
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    // -------------------------------------------------------
    // E. M3U / M3U8 ÇIKTISI (Kategori ve Kanal Sırasına Göre)
    // -------------------------------------------------------
    const customM3uMatch = path.match(/^\/list\/([^/]+)\.m3u8?$/);
    if (path === "/playlist.m3u" || path === "/get.php" || customM3uMatch) {
      const user = url.searchParams.get("username");
      const pass = url.searchParams.get("password");
      const direct = url.searchParams.get("direct") === "1";
      const listSlug = customM3uMatch ? customM3uMatch[1] : (url.searchParams.get("list") || "");

      let allowedGroupsStr = "";
      let channelIdsStr = "";
      let includeVod = 1;
      let fileName = "playlist.m3u";

      if (user || pass) {
        const valid = await verifyStreamUser(db, user, pass);
        if (!valid) return new Response("Unauthorized", { status: 401 });
        allowedGroupsStr = valid.allowed_groups || "";
      }

      if (listSlug) {
        const cl = await db.prepare(`SELECT * FROM custom_lists WHERE slug = ?`).bind(listSlug).first();
        if (!cl) return new Response("Özel liste bulunamadı", { status: 404 });
        allowedGroupsStr = cl.allowed_groups || allowedGroupsStr;
        channelIdsStr = cl.channel_ids || "";
        includeVod = Number(cl.include_vod) === 0 ? 0 : 1;
        fileName = `${cl.slug}.m3u`;
      }

      const cver = await kvGetVersion(kv);
      const cacheKey = `m3u:${cver}:${listSlug || "all"}:${direct ? "d" : "p"}:${includeVod}:${allowedGroupsStr}`;
      const cachedM3u = await kvGet(kv, cacheKey);
      if (cachedM3u) {
        return new Response(cachedM3u, {
          headers: {
            "Content-Type": "audio/x-mpegurl; charset=utf-8",
            "Content-Disposition": `attachment; filename="${fileName}"`,
            "Access-Control-Allow-Origin": "*",
            "X-Cache": "HIT-KV"
          }
        });
      }

      const { results } = await db
        .prepare(`
          SELECT c.*, COALESCE(cat.sort_order, 0) AS cat_order
          FROM channels c
          LEFT JOIN categories cat ON cat.name = c.group_name
          WHERE c.is_active = 1 ${includeVod ? "" : "AND c.is_vod = 0"}
          ORDER BY c.is_vod ASC, COALESCE(cat.sort_order, 0) ASC, c.group_name ASC, COALESCE(c.sort_order, 0) ASC, c.name ASC
        `)
        .all();

      const filtered = filterChannelsList(results || [], allowedGroupsStr, channelIdsStr);

      const lines = [`#EXTM3U x-tvg-url="${url.origin}/epg.xml"`];
      for (const ch of filtered) {
        const isVod = Number(ch.is_vod) === 1;
        const link = direct || isVod ? ch.stream_url : `${url.origin}/stream/${ch.id}`;
        const grp = isVod ? `VOD | ${ch.group_name || "Filmler"}` : (ch.group_name || "Genel");
        lines.push(`#EXTINF:-1 tvg-id="${ch.epg_id || ""}" tvg-logo="${ch.logo || ""}" group-title="${grp}",${ch.name}`);
        lines.push(link);
      }
      const m3uBody = lines.join("\n");
      await kvPut(kv, cacheKey, m3uBody, 1800);

      return new Response(m3uBody, {
        headers: {
          "Content-Type": "audio/x-mpegurl; charset=utf-8",
          "Content-Disposition": `attachment; filename="${fileName}"`,
          "Access-Control-Allow-Origin": "*",
          "X-Cache": kv ? "MISS-KV" : "NO-KV"
        }
      });
    }

    // -------------------------------------------------------
    // F. XTREAM CODES API (/player_api.php)
    // -------------------------------------------------------
    if (path === "/player_api.php") {
      const username = url.searchParams.get("username") || "";
      const password = url.searchParams.get("password") || "";
      const action = url.searchParams.get("action") || "";
      const direct = url.searchParams.get("direct") === "1";

      const user = await verifyStreamUser(db, username, password);
      if (!user) return json({ user_info: { auth: 0 } }, 401);

      if (!action) {
        return json({
          user_info: {
            username: user.username,
            password: user.password,
            auth: 1,
            status: "Active",
            exp_date: user.expires_at ? Math.floor(new Date(user.expires_at).getTime() / 1000) : null,
            max_connections: String(user.max_connections || 1),
            active_cons: "0",
            allowed_output_formats: ["m3u8", "ts"]
          },
          server_info: {
            url: url.hostname,
            port: url.protocol === "https:" ? "443" : "80",
            https_port: "443",
            server_protocol: url.protocol.replace(":", ""),
            timezone: "Europe/Istanbul",
            timestamp_now: Math.floor(Date.now() / 1000)
          }
        });
      }

      const agStr = user.allowed_groups || "";
      const listSlug = url.searchParams.get("list") || "";
      let cidsStr = "";
      let effAgStr = agStr;
      if (listSlug) {
        const cl = await db.prepare(`SELECT * FROM custom_lists WHERE slug = ?`).bind(listSlug).first();
        if (cl) {
          effAgStr = cl.allowed_groups || effAgStr;
          cidsStr = cl.channel_ids || "";
        }
      }

      if (action === "get_live_categories") {
        const cver = await kvGetVersion(kv);
        const ck = `xt_live_cats:${cver}:${listSlug || "all"}:${effAgStr}`;
        const cached = await kvGet(kv, ck);
        if (cached) return new Response(cached, { headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "X-Cache": "HIT-KV" } });
        const { results } = await db
          .prepare(`
            SELECT c.group_name, COALESCE(cat.sort_order, 0) AS sort_order
            FROM channels c
            LEFT JOIN categories cat ON cat.name = c.group_name
            WHERE c.is_active = 1 AND c.is_vod = 0
            GROUP BY c.group_name
            ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC
          `)
          .all();
        const ag = parseCsvList(effAgStr);
        const list = ag.length
          ? (results || []).filter((r) => ag.some((a) => a.toLowerCase() === String(r.group_name || "Genel").toLowerCase()))
          : (results || []);
        const payload = JSON.stringify(list.map((r, i) => ({
          category_id: String(i + 1),
          category_name: r.group_name || "Genel",
          parent_id: 0
        })));
        await kvPut(kv, ck, payload, 300);
        return new Response(payload, { headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "X-Cache": kv ? "MISS-KV" : "NO-KV" } });
      }

      if (action === "get_live_streams") {
        const cver = await kvGetVersion(kv);
        const ck = `xt_live_streams:${cver}:${listSlug || "all"}:${direct ? "d" : "p"}:${effAgStr}:${cidsStr}`;
        const cached = await kvGet(kv, ck);
        if (cached) return new Response(cached, { headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "X-Cache": "HIT-KV" } });
        const catOrderMap = await getCategoryOrderMap(db);
        const { results: rawAll } = await db
          .prepare(`SELECT * FROM channels WHERE is_active = 1 AND is_vod = 0 ORDER BY COALESCE(sort_order, 0) ASC, id DESC`)
          .all();
        const filtered = filterChannelsList(rawAll || [], effAgStr, cidsStr);
        const uniqCats = sortCategoriesByOrder(
          Array.from(new Set(filtered.map((ch) => ch.group_name || "Genel"))),
          catOrderMap
        );
        const catMap = {};
        uniqCats.forEach((c, i) => { catMap[c] = String(i + 1); });

        const payload = JSON.stringify(filtered.map((ch, idx) => ({
          num: idx + 1,
          name: ch.name,
          stream_type: "live",
          stream_id: ch.id,
          stream_icon: ch.logo || "",
          epg_channel_id: ch.epg_id || "",
          category_id: catMap[ch.group_name || "Genel"] || "1",
          direct_source: direct ? ch.stream_url : `${url.origin}/stream/${ch.id}`
        })));
        await kvPut(kv, ck, payload, 300);
        return new Response(payload, { headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "X-Cache": kv ? "MISS-KV" : "NO-KV" } });
      }

      if (action === "get_vod_categories") {
        const { results } = await db
          .prepare(`
            SELECT c.group_name, COALESCE(cat.sort_order, 0) AS sort_order
            FROM channels c
            LEFT JOIN categories cat ON cat.name = c.group_name
            WHERE c.is_active = 1 AND c.is_vod = 1
            GROUP BY c.group_name
            ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC
          `)
          .all();
        const ag = parseCsvList(effAgStr);
        const list = ag.length
          ? (results || []).filter((r) => ag.some((a) => a.toLowerCase() === String(r.group_name || "Filmler").toLowerCase()))
          : (results || []);
        return json(list.map((r, i) => ({
          category_id: String(i + 1),
          category_name: r.group_name || "Filmler",
          parent_id: 0
        })));
      }

      if (action === "get_vod_streams") {
        const catOrderMap = await getCategoryOrderMap(db);
        const { results: rawAll } = await db
          .prepare(`SELECT * FROM channels WHERE is_active = 1 AND is_vod = 1 ORDER BY COALESCE(sort_order, 0) ASC, id DESC`)
          .all();
        const filtered = filterChannelsList(rawAll || [], effAgStr, cidsStr);
        const uniqCats = sortCategoriesByOrder(
          Array.from(new Set(filtered.map((ch) => ch.group_name || "Filmler"))),
          catOrderMap
        );
        const catMap = {};
        uniqCats.forEach((c, i) => { catMap[c] = String(i + 1); });

        return json(filtered.map((ch, idx) => ({
          num: idx + 1,
          name: ch.name,
          stream_type: "movie",
          stream_id: ch.id,
          stream_icon: ch.logo || "",
          rating: "5",
          rating_5based: 5,
          added: String(Math.floor(Date.now() / 1000)),
          category_id: catMap[ch.group_name || "Filmler"] || "1",
          container_extension: "mp4",
          custom_sid: "",
          direct_source: ch.stream_url
        })));
      }

      return json([]);
    }

    // -------------------------------------------------------
    // G. STALKER / MAG PORTAL
    // -------------------------------------------------------
    if (path === "/c/portal.php" || path === "/stalker_portal/server/load.php") {
      const mac = normalizeMac(url.searchParams.get("mac") || "");
      const type = url.searchParams.get("type") || "";
      const action = url.searchParams.get("action") || "";

      if (type === "stb" && action === "handshake") {
        return json({ js: { token: randomToken(16), random: "123456" } });
      }

      let macAllowedGroups = "";
      let macChannelIds = "";
      if (mac) {
        const user = await db
          .prepare(`SELECT * FROM users WHERE UPPER(mac_address) = ? AND is_active = 1`)
          .bind(mac).first();
        if (!user) return json({ js: { status: 0, msg: "MAC yetkisiz" } }, 403);
        if (user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
          return json({ js: { status: 0, msg: "MAC süresi dolmuş" } }, 403);
        }
        macAllowedGroups = user.allowed_groups || "";
      }

      const stListSlug = url.searchParams.get("list") || "";
      if (stListSlug) {
        const cl = await db.prepare(`SELECT * FROM custom_lists WHERE slug = ?`).bind(stListSlug).first();
        if (cl) {
          macAllowedGroups = cl.allowed_groups || macAllowedGroups;
          macChannelIds = cl.channel_ids || "";
        }
      }

      if (type === "itv" && action === "get_all_channels") {
        const { results } = await db
          .prepare(`
            SELECT c.id, c.name, c.stream_url, c.logo, c.group_name
            FROM channels c
            LEFT JOIN categories cat ON cat.name = c.group_name
            WHERE c.is_active = 1 AND c.is_vod = 0
            ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC, COALESCE(c.sort_order, 0) ASC, c.id DESC
          `)
          .all();
        const filtered = filterChannelsList(results || [], macAllowedGroups, macChannelIds);
        return json({
          js: {
            total_items: filtered.length,
            data: filtered.map((ch) => ({
              id: String(ch.id),
              name: ch.name,
              cmd: `ffmpeg ${url.origin}/stream/${ch.id}`,
              logo: ch.logo || ""
            }))
          }
        });
      }

      if (type === "itv" && action === "get_genres") {
        const { results } = await db
          .prepare(`
            SELECT c.group_name, COALESCE(cat.sort_order, 0) AS sort_order
            FROM channels c
            LEFT JOIN categories cat ON cat.name = c.group_name
            WHERE c.is_active = 1 AND c.is_vod = 0
            GROUP BY c.group_name
            ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC
          `)
          .all();
        const ag = parseCsvList(macAllowedGroups);
        const list = ag.length
          ? (results || []).filter((r) => ag.some((a) => a.toLowerCase() === String(r.group_name || "Genel").toLowerCase()))
          : (results || []);
        return json({
          js: list.map((r, i) => ({
            id: String(i + 1),
            title: r.group_name || "Genel",
            alias: (r.group_name || "genel").toLowerCase().replace(/\s+/g, "_")
          }))
        });
      }

      if (type === "vod" && action === "get_categories") {
        const { results } = await db
          .prepare(`
            SELECT c.group_name, COALESCE(cat.sort_order, 0) AS sort_order
            FROM channels c
            LEFT JOIN categories cat ON cat.name = c.group_name
            WHERE c.is_active = 1 AND c.is_vod = 1
            GROUP BY c.group_name
            ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC
          `)
          .all();
        const ag = parseCsvList(macAllowedGroups);
        const list = ag.length
          ? (results || []).filter((r) => ag.some((a) => a.toLowerCase() === String(r.group_name || "Filmler").toLowerCase()))
          : (results || []);
        return json({
          js: list.map((r, i) => ({
            id: String(i + 1),
            title: r.group_name || "Filmler",
            alias: (r.group_name || "filmler").toLowerCase().replace(/\s+/g, "_")
          }))
        });
      }

      if (type === "vod" && action === "get_ordered_list") {
        const { results } = await db
          .prepare(`
            SELECT c.*
            FROM channels c
            LEFT JOIN categories cat ON cat.name = c.group_name
            WHERE c.is_active = 1 AND c.is_vod = 1
            ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC, COALESCE(c.sort_order, 0) ASC, c.id DESC
          `)
          .all();
        const filtered = filterChannelsList(results || [], macAllowedGroups, macChannelIds);
        return json({
          js: {
            total_items: filtered.length,
            data: filtered.map((ch) => ({
              id: String(ch.id),
              name: ch.name,
              o_name: ch.name,
              cmd: `ffmpeg ${ch.stream_url}`,
              screenshot_uri: ch.logo || "",
              is_series: 0
            }))
          }
        });
      }

      return json({ js: { status: 1, msg: "Stalker Portal Aktif" } });
    }

    // -------------------------------------------------------
    // H. ADMİN API UÇ NOKTALARI
    // -------------------------------------------------------
    if (path.startsWith("/api/")) {
      const session = await checkAdminAuth(req, db);
      if (!session) return json({ error: "Oturum gerekli" }, 401);

      if (path === "/api/stats" && method === "GET") {
        const total = await db.prepare(`SELECT COUNT(*) AS c FROM channels WHERE is_vod = 0`).first();
        const active = await db.prepare(`SELECT COUNT(*) AS c FROM channels WHERE is_active = 1 AND is_vod = 0`).first();
        const passive = await db.prepare(`SELECT COUNT(*) AS c FROM channels WHERE is_active = 0 AND is_vod = 0`).first();
        const vod = await db.prepare(`SELECT COUNT(*) AS c FROM channels WHERE is_vod = 1`).first();
        const users = await db.prepare(`SELECT COUNT(*) AS c FROM users`).first();
        const xtreamUsers = await db.prepare(`SELECT COUNT(*) AS c FROM users WHERE username != '' AND password != ''`).first();
        const macUsers = await db.prepare(`SELECT COUNT(*) AS c FROM users WHERE mac_address != ''`).first();
        const top = await db.prepare(`SELECT id, name, group_name, views, is_active, last_status FROM channels WHERE is_vod = 0 ORDER BY views DESC LIMIT 4`).all();
        const failed = await db.prepare(`SELECT id, name, group_name, last_status, fail_count FROM channels WHERE is_vod = 0 AND (is_active = 0 OR fail_count > 0) ORDER BY fail_count DESC LIMIT 4`).all();
        const recentLogs = await db.prepare(`SELECT created_at, level, module, message FROM logs ORDER BY id DESC LIMIT 4`).all();
        return json({
          total: total?.c || 0,
          active: active?.c || 0,
          passive: passive?.c || 0,
          vod: vod?.c || 0,
          users: users?.c || 0,
          xtreamUsers: xtreamUsers?.c || 0,
          macUsers: macUsers?.c || 0,
          kvEnabled: !!kv,
          topChannels: top?.results || [],
          failedQueue: failed?.results || [],
          recentLogs: recentLogs?.results || []
        });
      }

      if (path === "/api/channels" && method === "GET") {
        const q = (url.searchParams.get("q") || "").trim();
        const isVod = url.searchParams.get("vod") === "1" ? 1 : 0;
        let sql = `SELECT * FROM channels WHERE is_vod = ?`;
        const params = [isVod];
        if (q) {
          sql += ` AND (name LIKE ? OR stream_url LIKE ? OR group_name LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`, `%${q}%`);
        }
        sql += ` ORDER BY COALESCE(sort_order, 0) ASC, id DESC LIMIT 1000`;
        const { results } = await db.prepare(sql).bind(...params).all();
        return json({ channels: results || [] });
      }

      // Film / Dizi web sitesi veya JSON/M3U kaynağından VOD listesi çekme
      if (path === "/api/import-vod-site" && method === "POST") {
        try {
          const b = await req.json();
          const siteUrl = String(b.url || "").trim();
          const mediaType = b.mediaType === "series" ? "series" : "movie";
          const defaultGroup = String(b.groupName || (mediaType === "series" ? "Diziler" : "Filmler")).trim();
          const maxItems = Math.min(400, Math.max(10, Number(b.maxItems || 120)));
          if (!/^https?:\/\//i.test(siteUrl)) {
            return json({ ok: false, error: "Geçerli bir http/https film veya dizi sitesi URL girin." }, 400);
          }

          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 7000);
          let res;
          try {
            res = await fetch(siteUrl, {
              headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": "text/html,application/xhtml+xml,application/json,*/*"
              },
              redirect: "follow",
              signal: ctrl.signal
            });
          } finally {
            clearTimeout(timer);
          }
          if (!res.ok) return json({ ok: false, error: `Siteye erişilemedi: HTTP ${res.status}` }, 400);
          const bodyText = await res.text();
          const baseOrigin = new URL(siteUrl).origin;
          const entries = [];
          const seen = new Set();

          const pushEntry = (title, streamUrl, poster, group) => {
            const cleanUrl = String(streamUrl || "").trim();
            if (!/^https?:\/\//i.test(cleanUrl)) return;
            if (seen.has(cleanUrl)) return;
            seen.add(cleanUrl);
            entries.push({
              name: String(title || "İçerik").replace(/\s+/g, " ").trim().slice(0, 140),
              stream_url: cleanUrl,
              logo: String(poster || "").trim(),
              group_name: group || defaultGroup
            });
          };

          // JSON / M3U / Stremio katalog ise doğrudan parse et
          const trimmed = bodyText.trim();
          if (trimmed.startsWith("#EXTM3U")) {
            for (const it of parseM3U(trimmed).slice(0, maxItems)) {
              pushEntry(it.name, it.stream_url, it.logo, b.groupName || it.group_name || defaultGroup);
            }
          } else if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try {
              const j = JSON.parse(trimmed);
              const arr = Array.isArray(j) ? j : (j.metas || j.items || j.movies || j.series || j.data || []);
              for (const m of arr.slice(0, maxItems)) {
                const u = extractStreamUrlFromStremioObj(m) || m.stream_url || m.url || "";
                pushEntry(m.name || m.title, u, m.poster || m.logo || m.image || m.thumbnail || "", b.groupName || m.category || defaultGroup);
              }
            } catch {}
          }

          // HTML ise doğrudan oynatılabilir video/akış linklerini ve sayfa bağlantılarını tara
          if (!entries.length) {
            const toAbs = (href) => {
              try { return new URL(href, siteUrl).href; } catch { return ""; }
            };
            // <source> / <video> / .mp4 / .m3u8 / .mkv eşleşmeleri
            const mediaRegex = /(https?:\/\/[^"'\s<>]+?\.(?:mp4|m3u8|mkv|webm|mpd)(?:\?[^"'\s<>]*)?)/gi;
            let mm;
            while ((mm = mediaRegex.exec(bodyText)) && entries.length < maxItems) {
              const u = mm[1];
              const fname = decodeURIComponent((u.split("/").pop() || "İçerik").split("?")[0]).replace(/[-_]+/g, " ");
              pushEntry(fname, u, "", defaultGroup);
            }

            // Kart/bağlantı tarama (sayfa içi film/dizi linkleri)
            if (!entries.length) {
              const anchorRegex = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
              let am;
              while ((am = anchorRegex.exec(bodyText)) && entries.length < maxItems) {
                const abs = toAbs(am[1]);
                if (!abs || !abs.startsWith(baseOrigin)) continue;
                const low = abs.toLowerCase();
                const isCandidate = mediaType === "series"
                  ? /(dizi|series|episode|bolum|season|show)/i.test(low)
                  : /(film|movie|watch|izle|hd)/i.test(low);
                if (!isCandidate) continue;
                const txt = am[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
                if (!txt || txt.length < 2 || txt.length > 100) continue;
                const blockStart = Math.max(0, am.index - 220);
                const block = bodyText.slice(blockStart, am.index + 220);
                const imgMatch = block.match(/(?:data-src|src)=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/i);
                const poster = imgMatch ? toAbs(imgMatch[1]) : "";
                pushEntry(txt, abs, poster, defaultGroup);
              }
            }
          }

          if (!entries.length) {
            return json({
              ok: false,
              error: "Bu sitede doğrudan video/akış (.mp4/.m3u8) veya açık katalog bulunamadı (Cloudflare/JS koruması veya embed player olabilir)."
            }, 400);
          }

          const existingUrls = new Set();
          const { results: exRows } = await db.prepare(`SELECT stream_url FROM channels WHERE is_vod = 1`).all();
          for (const r of exRows || []) existingUrls.add(String(r.stream_url || "").trim());

          const toInsert = [];
          let dupCount = 0;
          for (const e of entries) {
            if (existingUrls.has(e.stream_url)) { dupCount++; continue; }
            existingUrls.add(e.stream_url);
            toInsert.push(e);
          }

          for (let i = 0; i < toInsert.length; i += 50) {
            const chunk = toInsert.slice(i, i + 50);
            await db.batch(chunk.map((c, idx) =>
              db.prepare(`INSERT INTO channels (name, stream_url, logo, group_name, is_vod, is_active, sort_order) VALUES (?, ?, ?, ?, 1, 1, ?)`)
                .bind(c.name, c.stream_url, c.logo, c.group_name, i + idx)
            ));
          }
          await kvBumpVersion(kv);
          await addLog(db, "INFO", "VOD_SITE", `${mediaType}: ${toInsert.length} içerik eklendi (${siteUrl})`);
          return json({ ok: true, imported: toInsert.length, dupCount, mediaType });
        } catch (err) {
          return json({ ok: false, error: err.message || "Site tarama hatası" }, 500);
        }
      }

      if (path === "/api/channels" && method === "POST") {
        const b = await req.json();
        await db.prepare(
          `INSERT INTO channels (name, stream_url, backup_url, logo, group_name, epg_id, custom_headers, is_vod, is_active, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          b.name || "Yeni Kanal", b.stream_url || "", b.backup_url || "",
          b.logo || "", b.group_name || "Genel", b.epg_id || "",
          b.custom_headers || "", b.is_vod ? 1 : 0, b.is_active === 0 ? 0 : 1,
          Number(b.sort_order || 0)
        ).run();
        await kvBumpVersion(kv);
        return json({ ok: true });
      }

      // Kanal / VOD sıralama güncelleme (tekil veya toplu)
      if (path === "/api/channels/reorder" && method === "POST") {
        const b = await req.json();
        if (Array.isArray(b.items) && b.items.length) {
          const stmts = b.items.map((it) =>
            db.prepare(`UPDATE channels SET sort_order = ? WHERE id = ?`)
              .bind(Number(it.sort_order || 0), Number(it.id))
          );
          await db.batch(stmts);
        } else if (b.id !== undefined) {
          await db.prepare(`UPDATE channels SET sort_order = ? WHERE id = ?`)
            .bind(Number(b.sort_order || 0), Number(b.id)).run();
        } else {
          return json({ ok: false, error: "Geçersiz sıralama verisi" }, 400);
        }
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "SORT", `Kanal/VOD sırası güncellendi`);
        return json({ ok: true });
      }

      const chMatch = path.match(/^\/api\/channels\/(\d+)$/);
      if (chMatch && method === "GET") {
        const row = await db.prepare(`SELECT * FROM channels WHERE id = ?`).bind(Number(chMatch[1])).first();
        return row ? json({ channel: row }) : json({ error: "Bulunamadı" }, 404);
      }
      if (chMatch && method === "PUT") {
        const id = Number(chMatch[1]);
        const b = await req.json();
        await db.prepare(
          `UPDATE channels SET name = ?, stream_url = ?, backup_url = ?, logo = ?, group_name = ?, epg_id = ?, is_vod = ?, is_active = ?, sort_order = ? WHERE id = ?`
        ).bind(
          b.name || "Kanal", b.stream_url || "", b.backup_url || "",
          b.logo || "", b.group_name || "Genel", b.epg_id || "",
          b.is_vod ? 1 : 0, b.is_active === 0 ? 0 : 1, Number(b.sort_order || 0), id
        ).run();
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "CH", `Kanal güncellendi #${id}: ${b.name}`);
        return json({ ok: true });
      }
      if (chMatch && method === "DELETE") {
        await db.prepare(`DELETE FROM channels WHERE id = ?`).bind(Number(chMatch[1])).run();
        await kvBumpVersion(kv);
        return json({ ok: true });
      }

      if (path === "/api/channels/bulk-delete" && method === "POST") {
        const { ids } = await req.json();
        if (Array.isArray(ids) && ids.length) {
          const ph = ids.map(() => "?").join(",");
          await db.prepare(`DELETE FROM channels WHERE id IN (${ph})`).bind(...ids).run();
          await kvBumpVersion(kv);
        }
        return json({ ok: true });
      }

      if (path === "/api/channels/health-check" && method === "POST") {
        const { results } = await db.prepare(`SELECT id, stream_url, fail_count FROM channels WHERE is_vod = 0 LIMIT 20`).all();
        let okCount = 0, failCount = 0;
        for (const ch of results || []) {
          try {
            const r = await fetch(ch.stream_url, { method: "HEAD" });
            if (r.ok || r.status === 405 || r.status === 403) {
              okCount++;
              await db.prepare(`UPDATE channels SET fail_count = 0, last_status = ?, last_checked = datetime('now') WHERE id = ?`).bind(r.status, ch.id).run();
            } else {
              failCount++;
              const fc = (ch.fail_count || 0) + 1;
              await db.prepare(`UPDATE channels SET fail_count = ?, is_active = CASE WHEN ? >= 3 THEN 0 ELSE is_active END, last_status = ?, last_checked = datetime('now') WHERE id = ?`).bind(fc, fc, r.status, ch.id).run();
            }
          } catch {
            failCount++;
            const fc = (ch.fail_count || 0) + 1;
            await db.prepare(`UPDATE channels SET fail_count = ?, is_active = CASE WHEN ? >= 3 THEN 0 ELSE is_active END, last_status = 0, last_checked = datetime('now') WHERE id = ?`).bind(fc, fc, ch.id).run();
          }
        }
        await addLog(db, "INFO", "HEALTH", `Tarama: ${okCount} aktif, ${failCount} hatalı`);
        return json({ ok: true, okCount, failCount });
      }

      if (path === "/api/import-m3u" && method === "POST") {
        try {
          const b = await req.json();
          let text = (b.content || "").trim();
          if (!text && b.url) {
            const r = await fetch(b.url.trim(), {
              headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", "Accept": "*/*" },
              redirect: "follow"
            });
            if (!r.ok) return json({ ok: false, imported: 0, error: `M3U URL erişilemedi: HTTP ${r.status}` }, 400);
            text = await r.text();
          }
          if (!text) return json({ ok: false, imported: 0, error: "Boş içerik veya geçersiz URL" }, 400);
          const items = parseM3U(text);
          if (!items.length) return json({ ok: false, imported: 0, error: "M3U içinde geçerli kanal bulunamadı." }, 400);
          const limitItems = items.slice(0, 2000);
          for (let i = 0; i < limitItems.length; i += 50) {
            const chunk = limitItems.slice(i, i + 50);
            await db.batch(chunk.map((it) =>
              db.prepare(`INSERT INTO channels (name, stream_url, logo, group_name, epg_id) VALUES (?, ?, ?, ?, ?)`)
                .bind(b.cleanNames ? cleanChannelName(it.name) : it.name, it.stream_url, it.logo || "", it.group_name || "Genel", it.epg_id || "")
            ));
          }
          await kvBumpVersion(kv);
          await addLog(db, "INFO", "M3U", `${limitItems.length} kanal aktarıldı`);
          return json({ ok: true, imported: limitItems.length });
        } catch (err) {
          await addLog(db, "ERROR", "M3U", err.message || String(err));
          return json({ ok: false, imported: 0, error: err.message || "İçe aktarma hatası" }, 500);
        }
      }

      if (path === "/api/import-bulk" && method === "POST") {
        const b = await req.json();
        const { items, skipped } = parseBulkChannels(b.content || "", b.format || "auto");
        if (!items.length) return json({ ok: false, imported: 0, skippedCount: skipped.length, skipped, error: "Geçerli kanal satırı bulunamadı" }, 400);
        const existingUrls = new Set();
        if (b.dedupe !== false) {
          const { results: exRows } = await db.prepare(`SELECT stream_url FROM channels`).all();
          for (const r of exRows || []) existingUrls.add(String(r.stream_url || "").trim());
        }
        const toInsert = [];
        let dupCount = 0;
        const prefix = String(b.groupPrefix || "").trim();
        for (const it of items.slice(0, 2000)) {
          if (b.dedupe !== false && existingUrls.has(it.stream_url)) { dupCount++; continue; }
          existingUrls.add(it.stream_url);
          toInsert.push({
            ...it,
            name: b.cleanNames ? cleanChannelName(it.name) : it.name,
            group_name: prefix ? `${prefix} ${it.group_name || "Genel"}`.trim() : (it.group_name || "Genel"),
            is_vod: b.isVod ? 1 : (it.is_vod || 0)
          });
        }
        for (let i = 0; i < toInsert.length; i += 50) {
          const chunk = toInsert.slice(i, i + 50);
          await db.batch(chunk.map((c) =>
            db.prepare(`INSERT INTO channels (name, stream_url, backup_url, logo, group_name, epg_id, is_vod, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`)
              .bind(c.name, c.stream_url, c.backup_url || "", c.logo || "", c.group_name, c.epg_id || "", c.is_vod ? 1 : 0, Number(c.sort_order || 0))
          ));
        }
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "BULK", `${toInsert.length} eklendi, ${dupCount} mükerrer`);
        return json({ ok: true, imported: toInsert.length, dupCount, skippedCount: skipped.length, skipped });
      }

      // Stremio Manifest + Katalog + Stream çözümleyici
      if (path === "/api/import-stremio" && method === "POST") {
        try {
          const b = await req.json();
          const rawUrl = String(b.url || "").trim();
          const customGroup = String(b.groupName || "").trim();
          const maxChannels = Math.min(500, Math.max(20, Number(b.maxChannels || 250)));
          if (!rawUrl) return json({ ok: false, error: "Stremio manifest veya katalog URL gerekli" }, 400);

          const firstJson = await fetchJsonWithTimeout(rawUrl, 6000);
          if (!firstJson) return json({ ok: false, error: "Stremio URL erişilemedi veya geçerli JSON değil" }, 400);

          const existingUrls = new Set();
          const { results: exRows } = await db.prepare(`SELECT stream_url FROM channels`).all();
          for (const r of exRows || []) existingUrls.add(String(r.stream_url || "").trim());

          const candidates = [];

          if (Array.isArray(firstJson.catalogs)) {
            const base = rawUrl.replace(/\/manifest\.json(?:\?.*)?$/i, "");
            const cats = [...firstJson.catalogs];
            cats.sort((a, bCat) => (a.id === "anthology_canli_tv" ? -1 : bCat.id === "anthology_canli_tv" ? 1 : 0));
            const seenIds = new Set();

            for (const cat of cats) {
              if (candidates.length >= maxChannels) break;
              const cType = cat.type || "tv";
              const cId = cat.id;
              if (!cId) continue;
              const catTitle = customGroup || cleanCatalogTitle(cat.name, cId);
              const catUrl = `${base}/catalog/${encodeURIComponent(cType)}/${encodeURIComponent(cId)}.json`;
              const catData = await fetchJsonWithTimeout(catUrl, 5500);
              const metas = Array.isArray(catData?.metas) ? catData.metas : [];
              for (const m of metas) {
                if (candidates.length >= maxChannels) break;
                const mId = String(m.id || "").trim();
                if (!mId || seenIds.has(mId)) continue;
                seenIds.add(mId);
                candidates.push({
                  id: mId,
                  type: m.type || cType,
                  name: m.name || "Stremio Kanal",
                  logo: m.poster || m.logo || "",
                  group_name: catTitle,
                  directUrl: extractStreamUrlFromStremioObj(m)
                });
              }
            }
          } else {
            const list = Array.isArray(firstJson.metas) ? firstJson.metas : (Array.isArray(firstJson.channels) ? firstJson.channels : []);
            for (const m of list.slice(0, maxChannels)) {
              candidates.push({
                id: String(m.id || "").trim(),
                type: m.type || "tv",
                name: m.name || "Stremio Kanal",
                logo: m.poster || m.logo || "",
                group_name: customGroup || "Stremio TV",
                directUrl: extractStreamUrlFromStremioObj(m)
              });
            }
          }

          const baseStreamRoot = rawUrl.replace(/\/manifest\.json(?:\?.*)?$/i, "").replace(/\/catalog\/.*$/i, "");
          const toInsert = [];
          let dupCount = 0;

          for (let i = 0; i < candidates.length; i += 8) {
            const batch = candidates.slice(i, i + 8);
            const resolved = await Promise.all(batch.map(async (item) => {
              let sUrl = item.directUrl;
              if (!sUrl && item.id && /^https?:\/\//i.test(baseStreamRoot)) {
                const stUrl = `${baseStreamRoot}/stream/${encodeURIComponent(item.type)}/${encodeURIComponent(item.id)}.json`;
                const stData = await fetchJsonWithTimeout(stUrl, 4000);
                sUrl = extractStreamUrlFromStremioObj(stData);
              }
              return { ...item, stream_url: sUrl };
            }));

            for (const r of resolved) {
              if (!r.stream_url || !/^https?:\/\//i.test(r.stream_url)) continue;
              if (existingUrls.has(r.stream_url)) { dupCount++; continue; }
              existingUrls.add(r.stream_url);
              toInsert.push({
                name: r.name,
                stream_url: r.stream_url,
                logo: r.logo,
                group_name: r.group_name,
                epg_id: r.id
              });
            }
          }

          if (!toInsert.length) {
            return json({
              ok: false,
              error: "Manifest/katalog çözümlendi ancak doğrudan stream URL bulunamadı (kaynak korumalı veya boş olabilir)."
            }, 400);
          }

          for (let i = 0; i < toInsert.length; i += 50) {
            const chunk = toInsert.slice(i, i + 50);
            await db.batch(chunk.map((c) =>
              db.prepare(`INSERT INTO channels (name, stream_url, logo, group_name, epg_id, is_vod, is_active) VALUES (?, ?, ?, ?, ?, 0, 1)`)
                .bind(c.name, c.stream_url, c.logo, c.group_name, c.epg_id)
            ));
          }
          await kvBumpVersion(kv);
          await addLog(db, "INFO", "STREMIO", `${toInsert.length} kanal eklendi (${dupCount} mükerrer)`);
          return json({ ok: true, imported: toInsert.length, dupCount });
        } catch (err) {
          return json({ ok: false, error: err.message || "Stremio aktarım hatası" }, 500);
        }
      }

      // EPG Kaynak Yönetimi
      if (path === "/api/epg" && method === "GET") {
        const { results } = await db.prepare(`SELECT * FROM epg_sources ORDER BY id DESC`).all();
        return json({ sources: results || [] });
      }
      if (path === "/api/epg" && method === "POST") {
        const b = await req.json();
        await db.prepare(`INSERT INTO epg_sources (name, url) VALUES (?, ?)`).bind(b.name || "EPG Kaynak", b.url || "").run();
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "EPG", `EPG kaynağı eklendi: ${b.name}`);
        return json({ ok: true });
      }
      if (path.startsWith("/api/epg/") && method === "DELETE") {
        const id = Number(path.split("/").pop());
        await db.prepare(`DELETE FROM epg_sources WHERE id = ?`).bind(id).run();
        await kvBumpVersion(kv);
        return json({ ok: true });
      }

      if (path === "/api/users" && method === "GET") {
        const { results } = await db.prepare(`SELECT * FROM users ORDER BY id DESC`).all();
        return json({ users: results || [] });
      }

      if (path === "/api/users" && method === "POST") {
        const b = await req.json();
        await db.prepare(
          `INSERT INTO users (username, password, mac_address, max_connections, expires_at, allowed_groups, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          b.username, b.password, normalizeMac(b.mac_address || ""),
          Number(b.max_connections || 1), b.expires_at || "", b.allowed_groups || "", b.notes || ""
        ).run();
        await addLog(db, "INFO", "USERS", `Yeni hesap eklendi: ${b.username}`);
        return json({ ok: true });
      }

      const userMatch = path.match(/^\/api\/users\/(\d+)$/);
      if (userMatch && method === "PUT") {
        const id = Number(userMatch[1]);
        const b = await req.json();
        const existing = await db.prepare(`SELECT * FROM users WHERE id = ?`).bind(id).first();
        if (!existing) return json({ ok: false, error: "Kullanıcı bulunamadı" }, 404);
        await db.prepare(
          `UPDATE users SET username = ?, password = ?, mac_address = ?, max_connections = ?, expires_at = ?, allowed_groups = ?, notes = ?, is_active = ? WHERE id = ?`
        ).bind(
          b.username ?? existing.username,
          b.password ?? existing.password,
          b.mac_address !== undefined ? normalizeMac(b.mac_address) : existing.mac_address,
          Number(b.max_connections ?? existing.max_connections ?? 1),
          b.expires_at !== undefined ? String(b.expires_at || "") : existing.expires_at,
          b.allowed_groups !== undefined ? String(b.allowed_groups || "") : existing.allowed_groups,
          b.notes !== undefined ? String(b.notes || "") : existing.notes,
          b.is_active === undefined ? existing.is_active : (b.is_active ? 1 : 0),
          id
        ).run();
        await addLog(db, "INFO", "USERS", `Kullanıcı güncellendi #${id}`);
        return json({ ok: true });
      }

            if (path.startsWith("/api/users/") && method === "DELETE") {
        const id = Number(path.split("/").pop());
        await db.prepare(`DELETE FROM users WHERE id = ?`).bind(id).run();
        return json({ ok: true });
      }

      if (path === "/api/categories" && method === "GET") {
        const { results } = await db.prepare(`
          SELECT c.group_name AS name,
                 COUNT(*) AS count,
                 SUM(CASE WHEN c.is_active=1 THEN 1 ELSE 0 END) AS active_count,
                 MAX(CASE WHEN c.is_vod=1 THEN 1 ELSE 0 END) AS has_vod,
                 COALESCE(cat.default_dns, '') AS default_dns,
                 COALESCE(cat.sort_order, 0) AS sort_order
          FROM channels c
          LEFT JOIN categories cat ON cat.name = c.group_name
          GROUP BY c.group_name
          ORDER BY COALESCE(cat.sort_order, 0) ASC, c.group_name ASC
        `).all();
        return json({ categories: results || [] });
      }

      if (path === "/api/categories/reorder" && method === "POST") {
        const b = await req.json();
        if (Array.isArray(b.items) && b.items.length) {
          const stmts = b.items.map((it) =>
            db.prepare(`INSERT INTO categories (name, sort_order) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET sort_order = excluded.sort_order`)
              .bind(String(it.name || "").trim(), Number(it.sort_order || 0))
          );
          await db.batch(stmts);
        } else if (b.name) {
          await db.prepare(`INSERT INTO categories (name, sort_order) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET sort_order = excluded.sort_order`)
            .bind(String(b.name).trim(), Number(b.sort_order || 0)).run();
        } else {
          return json({ ok: false, error: "Geçersiz sıralama verisi" }, 400);
        }
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "CATS", `Kategori sırası güncellendi`);
        return json({ ok: true });
      }

      if (path === "/api/categories/bulk" && method === "POST") {
        const b = await req.json();
        const name = String(b.name || "").trim();
        const action = String(b.action || "").trim();
        if (!name) return json({ ok: false, error: "Kategori adı gerekli" }, 400);

        if (action === "rename" || action === "move") {
          const target = String(b.target || "").trim();
          if (!target) return json({ ok: false, error: "Hedef kategori adı gerekli" }, 400);
          await db.prepare(`UPDATE channels SET group_name = ? WHERE group_name = ?`).bind(target, name).run();
        } else if (action === "deactivate") {
          await db.prepare(`UPDATE channels SET is_active = 0 WHERE group_name = ?`).bind(name).run();
        } else if (action === "activate") {
          await db.prepare(`UPDATE channels SET is_active = 1 WHERE group_name = ?`).bind(name).run();
        } else if (action === "delete") {
          await db.prepare(`DELETE FROM channels WHERE group_name = ?`).bind(name).run();
        } else if (action === "set_dns") {
          await db.prepare(`INSERT INTO categories (name, default_dns) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET default_dns = excluded.default_dns`).bind(name, String(b.target || "").trim()).run();
        } else if (action === "set_order") {
          await db.prepare(`INSERT INTO categories (name, sort_order) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET sort_order = excluded.sort_order`).bind(name, Number(b.target || 0)).run();
        } else if (action === "mark_vod") {
          await db.prepare(`UPDATE channels SET is_vod = 1 WHERE group_name = ?`).bind(name).run();
        } else if (action === "mark_live") {
          await db.prepare(`UPDATE channels SET is_vod = 0 WHERE group_name = ?`).bind(name).run();
        } else {
          return json({ ok: false, error: "Geçersiz işlem" }, 400);
        }
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "CATS", `Kategori işlemi (${action}): ${name}`);
        return json({ ok: true });
      }

      if (path === "/api/custom-lists" && method === "GET") {
        const { results } = await db.prepare(`SELECT * FROM custom_lists ORDER BY id DESC`).all();
        return json({ lists: results || [] });
      }

      if (path === "/api/custom-lists" && method === "POST") {
        const b = await req.json();
        const name = String(b.name || "").trim();
        const slug = String(b.slug || name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || ("liste-" + Date.now());
        if (!name) return json({ ok: false, error: "Liste adı gerekli" }, 400);
        await db.prepare(
          `INSERT INTO custom_lists (name, slug, allowed_groups, channel_ids, include_vod)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET name=excluded.name, allowed_groups=excluded.allowed_groups, channel_ids=excluded.channel_ids, include_vod=excluded.include_vod`
        ).bind(name, slug, b.allowed_groups || "", b.channel_ids || "", b.include_vod ? 1 : 0).run();
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "LISTS", `Özel liste kaydedildi: ${name} (${slug})`);
        return json({ ok: true, slug });
      }

      if (path.startsWith("/api/custom-lists/") && method === "DELETE") {
        const id = Number(path.split("/").pop());
        await db.prepare(`DELETE FROM custom_lists WHERE id = ?`).bind(id).run();
        return json({ ok: true });
      }

      if (path === "/api/backup/export" && method === "GET") {
        const channels = (await db.prepare(`SELECT * FROM channels`).all()).results || [];
        const categories = (await db.prepare(`SELECT * FROM categories`).all()).results || [];
        const users = (await db.prepare(`SELECT * FROM users`).all()).results || [];
        const settings = (await db.prepare(`SELECT * FROM settings`).all()).results || [];
        const custom_lists = (await db.prepare(`SELECT * FROM custom_lists`).all()).results || [];
        const sync_sources = (await db.prepare(`SELECT * FROM sync_sources`).all()).results || [];
        const epg_sources = (await db.prepare(`SELECT * FROM epg_sources`).all()).results || [];
        return json({
          exported_at: new Date().toISOString(),
          version: "v13_6",
          channels,
          categories,
          users,
          settings,
          custom_lists,
          sync_sources,
          epg_sources
        }, 200, {
          "Content-Disposition": `attachment; filename="popescu-backup-${new Date().toISOString().slice(0, 10)}.json"`
        });
      }

      if (path === "/api/backup/import" && method === "POST") {
        const b = await req.json();
        if (b.replaceAll) {
          await db.batch([
            db.prepare(`DELETE FROM channels`),
            db.prepare(`DELETE FROM categories`),
            db.prepare(`DELETE FROM users`),
            db.prepare(`DELETE FROM custom_lists`),
            db.prepare(`DELETE FROM sync_sources`),
            db.prepare(`DELETE FROM epg_sources`)
          ]);
        }
        let cCount = 0, uCount = 0, lCount = 0;
        if (Array.isArray(b.categories)) {
          for (const cat of b.categories) {
            await db.prepare(`INSERT INTO categories (name, sort_order, default_dns) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET sort_order=excluded.sort_order, default_dns=excluded.default_dns`)
              .bind(cat.name, Number(cat.sort_order || 0), cat.default_dns || "").run();
          }
        }
        if (Array.isArray(b.channels)) {
          for (let i = 0; i < b.channels.length; i += 50) {
            const chunk = b.channels.slice(i, i + 50);
            await db.batch(chunk.map((c) =>
              db.prepare(`INSERT INTO channels (name, stream_url, backup_url, logo, group_name, epg_id, custom_headers, is_active, is_vod, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .bind(c.name || "Kanal", c.stream_url || "", c.backup_url || "", c.logo || "", c.group_name || "Genel", c.epg_id || "", c.custom_headers || "", c.is_active === 0 ? 0 : 1, c.is_vod ? 1 : 0, Number(c.sort_order || 0))
            ));
            cCount += chunk.length;
          }
        }
        if (Array.isArray(b.users)) {
          for (const u of b.users) {
            await db.prepare(`INSERT OR IGNORE INTO users (username, password, mac_address, max_connections, expires_at, allowed_groups, notes, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
              .bind(u.username, u.password, u.mac_address || "", Number(u.max_connections || 1), u.expires_at || "", u.allowed_groups || "", u.notes || "", u.is_active === 0 ? 0 : 1).run();
            uCount++;
          }
        }
        if (Array.isArray(b.custom_lists)) {
          for (const l of b.custom_lists) {
            await db.prepare(`INSERT OR REPLACE INTO custom_lists (name, slug, allowed_groups, channel_ids, include_vod) VALUES (?, ?, ?, ?, ?)`)
              .bind(l.name, l.slug, l.allowed_groups || "", l.channel_ids || "", l.include_vod ? 1 : 0).run();
            lCount++;
          }
        }
        if (Array.isArray(b.epg_sources)) {
          for (const e of b.epg_sources) {
            await db.prepare(`INSERT INTO epg_sources (name, url) VALUES (?, ?)`).bind(e.name || "EPG", e.url || "").run();
          }
        }
        if (Array.isArray(b.settings)) {
          await db.batch(b.settings.map((s) =>
            db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(s.key, String(s.value ?? ""))
          ));
        }
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "BACKUP", `Yedek yüklendi: ${cCount} kanal, ${uCount} kullanıcı`);
        return json({ ok: true, channels: cCount, users: uCount, lists: lCount });
      }

      if (path === "/api/dns" && method === "GET") {
        const { results } = await db.prepare(`SELECT * FROM dns_hosts ORDER BY id DESC`).all();
        return json({ hosts: results || [] });
      }

      if (path === "/api/dns" && method === "POST") {
        const b = await req.json();
        const host = String(b.host || "").trim();
        let status = "HATA", latency = 0;
        const start = Date.now();
        try {
          const target = /^https?:\/\//i.test(host) ? host : `https://${host}`;
          const r = await fetch(target, { method: "HEAD" });
          latency = Date.now() - start;
          status = `HTTP ${r.status}`;
        } catch { latency = Date.now() - start; }
        await db.prepare(
          `INSERT INTO dns_hosts (host, label, last_status, last_latency_ms, last_checked)
           VALUES (?, ?, ?, ?, datetime('now'))
           ON CONFLICT(host) DO UPDATE SET last_status=excluded.last_status, last_latency_ms=excluded.last_latency_ms, last_checked=datetime('now')`
        ).bind(host, b.label || "", status, latency).run();
        return json({ ok: true, host, status, latency });
      }

      if (path === "/api/sync" && method === "GET") {
        const { results } = await db.prepare(`SELECT * FROM sync_sources ORDER BY id DESC`).all();
        return json({ sources: results || [] });
      }
      if (path === "/api/sync" && method === "POST") {
        const b = await req.json();
        await db.prepare(`INSERT INTO sync_sources (name, url) VALUES (?, ?)`).bind(b.name || "Kaynak", b.url || "").run();
        return json({ ok: true });
      }

      if (path === "/api/settings" && method === "GET") return json({ settings: await getSettingsMap(db) });
      if (path === "/api/settings" && method === "POST") {
        const b = await req.json();
        const batch = Object.entries(b).map(([k, v]) =>
          db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(k, String(v))
        );
        if (batch.length) await db.batch(batch);
        return json({ ok: true });
      }

      if (path === "/api/kv/clear" && method === "POST") {
        await kvBumpVersion(kv);
        await addLog(db, "INFO", "KV", "Önbellek temizlendi");
        return json({ ok: true, kvEnabled: !!kv });
      }

      if (path === "/api/logs" && method === "GET") {
        const { results } = await db.prepare(`SELECT * FROM logs ORDER BY id DESC LIMIT 100`).all();
        return json({ logs: results || [] });
      }

      return json({ error: "API bulunamadı" }, 404);
    }

    return new Response(adminHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
};

function adminHtml() {
  return `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>popescu v13.6 — IPTV Kontrol Paneli</title>
<style>
  :root {
    --bg: #0b0d0e; --bg-panel: #111416; --card: #15191c; --card-2: #191e22;
    --border: #232a2f; --text: #f3f6f4; --muted: #8b9891;
    --lime: #b8ff2c; --lime-dark: #131c05; --teal: #10b981;
    --err: #ff4d6d; --err-bg: rgba(255,77,109,.12);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Inter', 'Segoe UI', system-ui, sans-serif; }
  body { background: var(--bg); color: var(--text); min-height: 100vh; display: flex; flex-direction: column; overflow-x: hidden; }
  .hidden { display: none !important; }
  .shell { display: flex; flex: 1; min-height: 100vh; }

  .sidebar { width: 244px; background: var(--bg-panel); border-right: 1px solid var(--border); padding: 18px 14px; display: flex; flex-direction: column; flex-shrink: 0; }
  .sidebar.collapsed { width: 0; padding: 0; overflow: hidden; border-right: none; }
  .brand-row { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; padding: 0 4px; }
  .brand-left { display: flex; align-items: center; gap: 10px; }
  .logo-badge { width: 34px; height: 34px; border-radius: 10px; background: var(--lime); color: var(--lime-dark); display: flex; align-items: center; justify-content: center; font-weight: 900; font-size: 13px; }
  .brand-title { font-size: 15px; font-weight: 700; letter-spacing: .3px; }
  .brand-sub { font-size: 10px; color: var(--muted); letter-spacing: .8px; text-transform: uppercase; }
  .nav-scroll { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
  .nav-btn { width: 100%; background: transparent; border: none; color: #a8b3ad; text-align: left; padding: 10px 14px; border-radius: 99px; cursor: pointer; font-size: 13px; font-weight: 500; display: flex; align-items: center; justify-content: space-between; transition: .15s; }
  .nav-btn:hover { background: rgba(255,255,255,.04); color: #fff; }
  .nav-btn.active { background: var(--lime); color: var(--lime-dark); font-weight: 700; }
  .admin-mini { margin-top: 14px; padding: 10px 12px; border-radius: 12px; background: var(--card); border: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; font-size: 12px; }

  .main-wrap { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  .topbar { height: 64px; border-bottom: 1px solid var(--border); padding: 0 24px; display: flex; align-items: center; justify-content: space-between; background: rgba(11,13,14,.92); position: sticky; top: 0; z-index: 30; gap: 16px; }
  .search-wrap { flex: 1; max-width: 440px; display: flex; align-items: center; gap: 8px; background: var(--card); border: 1px solid var(--border); border-radius: 99px; padding: 7px 14px; }
  .search-wrap input { background: transparent; border: none; color: var(--text); width: 100%; outline: none; font-size: 13px; }
  .top-actions { display: flex; align-items: center; gap: 10px; }
  .live-pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 99px; background: rgba(255,77,109,.12); border: 1px solid rgba(255,77,109,.35); color: #ff6b81; font-size: 11px; font-weight: 700; }
  .live-dot { width: 7px; height: 7px; border-radius: 50%; background: #ff4d6d; }
  .main { flex: 1; padding: 22px 26px; }

  .hero-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; margin-bottom: 18px; }
  .page-title { font-size: 22px; font-weight: 600; }
  .page-sub { font-size: 12.5px; color: var(--muted); margin-top: 2px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin-bottom: 20px; }
  .kpi-card { position: relative; overflow: hidden; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 18px; display: flex; flex-direction: column; justify-content: space-between; min-height: 128px; }
  .kpi-card::after { content: ""; position: absolute; right: -28px; bottom: -32px; width: 130px; height: 110px; border-radius: 50%; filter: blur(36px); opacity: .28; pointer-events: none; }
  .kpi-card.g1::after { background: #b8ff2c; }
  .kpi-card.g2::after { background: #22c55e; }
  .kpi-card.g3::after { background: #10b981; }
  .kpi-card.g4::after { background: #14b8a6; }
  .kpi-top { display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; color: #c7d1cc; }
  .kpi-icon { width: 32px; height: 32px; border-radius: 50%; background: rgba(184,255,44,.16); color: var(--lime); display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 13px; }
  .kpi-num { font-size: 28px; font-weight: 700; margin-top: 12px; }
  .kpi-foot { font-size: 11.5px; color: var(--muted); margin-top: 6px; display: flex; align-items: center; gap: 6px; }
  .tag-lime { background: rgba(184,255,44,.16); color: var(--lime); border-radius: 99px; padding: 2px 8px; font-size: 10px; font-weight: 700; }

  .grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; margin-bottom: 18px; }
  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin-bottom: 18px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 16px 18px; margin-bottom: 14px; }
  .card h3 { font-size: 14px; font-weight: 600; margin-bottom: 12px; color: #e6ece8; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
  input, select, textarea { background: #0d1012; border: 1px solid var(--border); color: var(--text); padding: 9px 12px; border-radius: 10px; font-size: 12.5px; outline: none; }
  .sort-input { width: 72px; text-align: center; padding: 5px 6px; font-weight: 700; color: var(--lime); }
  .thumb-img { width: 42px; height: 28px; object-fit: cover; border-radius: 6px; border: 1px solid var(--border); background: #0d1012; display: block; }
  .thumb-vod { width: 32px; height: 44px; object-fit: cover; border-radius: 6px; border: 1px solid var(--border); background: #0d1012; display: block; }
  button.btn { background: var(--lime); color: var(--lime-dark); border: none; padding: 8px 15px; border-radius: 99px; cursor: pointer; font-size: 12.5px; font-weight: 700; }
  button.btn.sec { background: #1c2226; border: 1px solid var(--border); color: var(--text); font-weight: 500; }
  button.btn.ok { background: rgba(16,185,129,.18); color: #34d399; border: 1px solid rgba(16,185,129,.35); }
  button.btn.danger { background: var(--err-bg); color: #ff6b81; border: 1px solid rgba(255,77,109,.35); }
  button.btn.sm { padding: 4px 8px; font-size: 11px; }
  code.endpoint { background: #0d1012; border: 1px solid var(--border); padding: 8px 12px; border-radius: 10px; font-size: 12px; color: #b8ff2c; word-break: break-all; flex: 1; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .5px; }
  .pill-ok { display: inline-block; padding: 2px 9px; border-radius: 99px; font-size: 10px; font-weight: 700; color: #34d399; border: 1px solid rgba(16,185,129,.45); background: rgba(16,185,129,.1); }
  .pill-blue { display: inline-block; padding: 2px 9px; border-radius: 99px; font-size: 10px; font-weight: 700; color: #60a5fa; border: 1px solid rgba(59,130,246,.45); background: rgba(59,130,246,.1); }
  .pill-err { display: inline-block; padding: 2px 9px; border-radius: 99px; font-size: 10px; font-weight: 700; color: #ff6b81; border: 1px solid rgba(255,77,109,.45); background: rgba(255,77,109,.1); }
  .badge-mac { background: rgba(184,255,44,.1); color: var(--lime); border: 1px solid rgba(184,255,44,.3); padding: 2px 8px; border-radius: 6px; font-size: 11px; font-family: monospace; }
  .q-item { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; border-radius: 12px; background: var(--card-2); border: 1px solid var(--border); margin-bottom: 8px; gap: 10px; }
  .footer { padding: 12px 26px; border-top: 1px solid var(--border); font-size: 11.5px; color: var(--muted); display: flex; justify-content: space-between; }

  #loginScreen { position: fixed; inset: 0; background: var(--bg); display: flex; align-items: center; justify-content: center; z-index: 99; }
  .login-box { background: var(--card); border: 1px solid var(--border); padding: 34px 30px; border-radius: 18px; width: 360px; display: flex; flex-direction: column; gap: 14px; }
  @media (max-width: 1100px) { .kpi-grid { grid-template-columns: repeat(2, 1fr); } .grid-3, .grid-2 { grid-template-columns: 1fr; } }
</style>
</head>
<body>

<div id="loginScreen">
  <div class="login-box">
    <div style="display:flex;align-items:center;justify-content:center;gap:12px;margin-bottom:6px">
      <div class="logo-badge">P</div>
      <div>
        <div style="font-size:20px;font-weight:700">popescu</div>
        <div style="font-size:11px;color:var(--muted)">IPTV Yönetim Paneli v13.6</div>
      </div>
    </div>
    <input id="loginUser" placeholder="Kullanıcı adı" value="admin">
    <input id="loginPass" type="password" placeholder="Parola" value="admin123">
    <button class="btn" id="loginBtn" type="button">Sisteme Giriş Yap</button>
    <div id="loginErr" style="color:var(--err);font-size:12px;text-align:center"></div>
  </div>
</div>

<div class="shell">
  <aside class="sidebar" id="sidebar">
    <div class="brand-row">
      <div class="brand-left">
        <div class="logo-badge">P</div>
        <div>
          <div class="brand-title">popescu</div>
          <div class="brand-sub">IPTV Yönetim</div>
        </div>
      </div>
      <button class="btn sec" style="padding:4px 9px" id="sidebarToggleBtn" type="button">☰</button>
    </div>
    <div class="nav-scroll">
      <button class="nav-btn active" data-tab="dash" type="button">Dashboard</button>
      <button class="nav-btn" data-tab="channels" type="button">Live / Proxy</button>
      <button class="nav-btn" data-tab="vod" type="button">VOD Arşivi</button>
      <button class="nav-btn" data-tab="m3u" type="button">M3U / M3U8</button>
      <button class="nav-btn" data-tab="stremio" type="button">Stremio Eklentisi</button>
      <button class="nav-btn" data-tab="epg" type="button">EPG (XMLTV)</button>
      <button class="nav-btn" data-tab="lists" type="button">Özel Listeler</button>
      <button class="nav-btn" data-tab="cats" type="button">Kategoriler</button>
      <button class="nav-btn" data-tab="xtream" type="button">Xtream Lines</button>
      <button class="nav-btn" data-tab="stalker" type="button">Stalker / MAG</button>
      <button class="nav-btn" data-tab="dns" type="button">DNS / IP Test</button>
      <button class="nav-btn" data-tab="sync" type="button">Otomatik Senkron</button>
      <button class="nav-btn" data-tab="backup" type="button">Yedekleme (JSON)</button>
      <button class="nav-btn" data-tab="settings" type="button">Settings</button>
      <button class="nav-btn" data-tab="logs" type="button">Logs & Reports</button>
    </div>
    <div class="admin-mini">
      <div><b>Admin</b><div style="color:var(--muted);font-size:10px">v13.6 · D1 + KV</div></div>
      <button class="btn sec" style="padding:5px 10px;font-size:11px" id="logoutBtn" type="button">Çıkış</button>
    </div>
  </aside>

  <div class="main-wrap">
    <header class="topbar">
      <div class="search-wrap">
        <span style="color:var(--muted);font-size:13px">⌕</span>
        <input id="globalSearch" placeholder="Kanal, kullanıcı veya kategori ara...">
      </div>
      <div class="top-actions">
        <span class="live-pill"><span class="live-dot"></span>LIVE</span>
        <button class="btn sec" id="kvBtn" type="button">KV Önbellek</button>
        <button class="btn" id="quickImportBtn" type="button">+ M3U / Aktar</button>
      </div>
    </header>

    <main class="main">
      <section id="tab-dash">
        <div class="hero-row">
          <div>
            <div class="page-title">Dashboard Özeti</div>
            <div class="page-sub">Cloudflare Workers + D1 yayın altyapınızın anlık durumu.</div>
          </div>
          <label style="font-size:11.5px;color:var(--muted);display:flex;align-items:center;gap:6px">
            <input type="checkbox" id="autoReloadChk"> 10 sn'de bir yenile
          </label>
        </div>

        <div class="kpi-grid">
          <div class="kpi-card g1">
            <div class="kpi-top"><span>Aktif Yayınlar</span><span class="kpi-icon">◉</span></div>
            <div class="kpi-num" id="kActive">0</div>
            <div class="kpi-foot"><span class="tag-lime">CANLI</span><span>proxy / 302 hazır</span></div>
          </div>
          <div class="kpi-card g2">
            <div class="kpi-top"><span>Toplam Canlı Kanal</span><span class="kpi-icon">TV</span></div>
            <div class="kpi-num" id="kTotal">0</div>
            <div class="kpi-foot"><span id="kPassiveText">0 pasif</span></div>
          </div>
          <div class="kpi-card g3">
            <div class="kpi-top"><span>VOD Arşivi</span><span class="kpi-icon">▶</span></div>
            <div class="kpi-num" id="kVod">0</div>
            <div class="kpi-foot"><span>film & dizi akışı</span></div>
          </div>
          <div class="kpi-card g4">
            <div class="kpi-top"><span>Xtream / MAC Hatlar</span><span class="kpi-icon">⇄</span></div>
            <div class="kpi-num" id="kUsers">0</div>
            <div class="kpi-foot"><span id="kUserSplit">0 Xtream · 0 MAC</span></div>
          </div>
        </div>

        <div class="grid-3" id="srvStatusCards"></div>

        <div class="grid-2">
          <div class="card">
            <h3>Yayın Sağlık Kuyruğu</h3>
            <div id="healthQueueBox"></div>
          </div>
          <div class="card">
            <h3>Son Aktivite & Loglar</h3>
            <div id="recentLogsBox"></div>
          </div>
        </div>
      </section>

      <section id="tab-channels" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Canlı Kanallar & Proxy</div>
        <div class="card">
          <div class="row">
            <input id="chSearch" placeholder="Kanal, URL veya kategori ara..." style="flex:1;min-width:220px">
            <button class="btn ok" id="saveChOrderBtn" type="button">Sıralamayı Kaydet</button>
            <button class="btn sec" id="healthBtn" type="button">Sağlık Taraması</button>
            <button class="btn danger" id="bulkDelBtn" type="button">Seçilenleri Sil</button>
          </div>
          <div class="row">
            <input id="newChName" placeholder="Kanal Adı">
            <input id="newChUrl" placeholder="Ana Stream URL (http://...)" style="flex:1;min-width:220px">
            <input id="newChBackup" placeholder="Yedek URL (opsiyonel)">
            <input id="newChGroup" placeholder="Kategori" value="Genel" style="width:130px">
            <input id="newChLogo" placeholder="Logo / Afiş URL (opsiyonel)" style="flex:1;min-width:190px">
            <input id="newChEpg" placeholder="EPG ID (opsiyonel)" style="width:130px">
            <input id="newChOrder" type="number" value="0" placeholder="Sıra" style="width:80px" title="Sıra numarası">
            <button class="btn" id="addChBtn" type="button">+ Ekle</button>
          </div>
          <table>
            <thead><tr><th><input type="checkbox" id="chkAll"></th><th>Sıra</th><th>Logo</th><th>Durum</th><th>Kanal</th><th>Kategori</th><th>EPG ID</th><th>Son HTTP</th><th>İzlenme</th><th>İşlem</th></tr></thead>
            <tbody id="chTable"></tbody>
          </table>
        </div>
      </section>

      <section id="tab-vod" class="hidden">
        <div class="page-title" style="margin-bottom:12px">VOD Arşivi</div>
        <div class="card">
          <h3>Web Sitesinden Film / Dizi Listesi Çek (Ayrı Kaynak)</h3>
          <div class="page-sub" style="margin-bottom:10px">Filmler için bir site/JSON/M3U linki, diziler için ayrı bir site/JSON/M3U linki ekleyip kategoriye göre VOD listesine aktarabilirsiniz.</div>
          <div class="row">
            <select id="vodSiteType" style="width:130px">
              <option value="movie">Filmler</option>
              <option value="series">Diziler</option>
            </select>
            <input id="vodSiteUrl" placeholder="Film veya dizi sitesi / JSON / M3U URL (https://...)" style="flex:1;min-width:260px">
            <input id="vodSiteGroup" placeholder="Kategori (örn: Filmler / Diziler)" value="Filmler" style="width:190px">
            <input id="vodSiteLimit" type="number" value="120" min="10" max="400" style="width:90px" title="Maks. kayıt">
            <button class="btn" id="importVodSiteBtn" type="button">Listeyi Çek & Ekle</button>
          </div>
          <div id="vodSiteStatus" style="font-size:12px;color:var(--lime)"></div>
        </div>
        <div class="card">
          <div class="row">
            <input id="newVodName" placeholder="Film / Dizi Adı">
            <input id="newVodUrl" placeholder="VOD URL (.mp4 veya .m3u8)" style="flex:1;min-width:240px">
            <input id="newVodGroup" placeholder="Kategori" value="Filmler">
            <input id="newVodLogo" placeholder="Afiş / Poster URL (opsiyonel)" style="flex:1;min-width:200px">
            <input id="newVodOrder" type="number" value="0" placeholder="Sıra" style="width:80px" title="Sıra numarası">
            <button class="btn" id="addVodBtn" type="button">+ VOD Ekle</button>
            <button class="btn ok" id="saveVodOrderBtn" type="button">Sıralamayı Kaydet</button>
          </div>
          <table><thead><tr><th>Sıra</th><th>Afiş</th><th>Ad</th><th>Kategori</th><th>Kaynak URL</th><th>İşlem</th></tr></thead><tbody id="vodTable"></tbody></table>
        </div>
      </section>

      <section id="tab-m3u" class="hidden">
        <div class="page-title" style="margin-bottom:12px">M3U / M3U8 Üretici & İçe Aktarma</div>
        <div class="card">
          <h3>Canlı Çıktı Bağlantıları</h3>
          <div class="row"><code class="endpoint" id="m3uProxyUrl"></code><button class="btn sec copy-target" data-target="m3uProxyUrl" type="button">Kopyala</button></div>
          <div class="row"><code class="endpoint" id="m3uDirectUrl"></code><button class="btn sec copy-target" data-target="m3uDirectUrl" type="button">Kopyala</button></div>
        </div>
        <div class="card">
          <h3>M3U URL veya Metinden İçe Aktar (Maks. 2000 Kanal)</h3>
          <div class="row">
            <input id="m3uImportUrl" placeholder="https://ornek.com/liste.m3u" style="flex:1">
            <label style="font-size:12px;color:var(--muted)"><input type="checkbox" id="m3uClean" checked> İsimleri temizle</label>
            <button class="btn" id="importM3uBtn" type="button">İçe Aktar</button>
          </div>
          <textarea id="m3uImportText" rows="5" style="width:100%" placeholder="Veya #EXTM3U içeriğini buraya yapıştırın..."></textarea>
        </div>
      </section>

      <section id="tab-stremio" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Stremio Eklentisi</div>
        <div class="card">
          <h3>Stremio'ya Kurulum (Manifest URL)</h3>
          <div class="page-sub" style="margin-bottom:10px">Bu bağlantıyı Stremio > Eklentiler > URL ile Ekle bölümüne yapıştırın.</div>
          <div class="row"><code class="endpoint" id="stremioManifestUrl"></code><button class="btn sec copy-target" data-target="stremioManifestUrl" type="button">Kopyala</button></div>
        </div>
        <div class="card">
          <h3>Stremio Manifest veya Katalog JSON'dan İçe Aktar</h3>
          <div class="row">
            <input id="stremioImpUrl" placeholder="https://falsisdev.github.io/anthology/stremio/manifest.json" style="flex:1">
            <input id="stremioImpGroup" placeholder="Kategori (boş=otomatik)" style="width:180px">
            <input id="stremioMax" type="number" value="250" min="20" max="500" style="width:90px" title="Maks. kanal">
            <button class="btn" id="importStremioBtn" type="button">İçe Aktar</button>
          </div>
          <div id="stremioStatus" style="font-size:12px;color:var(--lime)"></div>
        </div>
      </section>

      <section id="tab-epg" class="hidden">
        <div class="page-title" style="margin-bottom:12px">EPG (XMLTV) Eklentisi</div>
        <div class="card">
          <h3>Canlı XMLTV Çıktı Bağlantıları</h3>
          <div class="row"><code class="endpoint" id="epgXmlUrl"></code><button class="btn sec copy-target" data-target="epgXmlUrl" type="button">Kopyala</button></div>
          <div class="row"><code class="endpoint" id="epgXtUrl"></code><button class="btn sec copy-target" data-target="epgXtUrl" type="button">Kopyala</button></div>
        </div>
        <div class="card">
          <h3>Harici EPG Kaynakları</h3>
          <div class="row">
            <input id="epgName" placeholder="Kaynak adı (örn: TR EPG)">
            <input id="epgUrl" placeholder="https://ornek.com/epg.xml" style="flex:1">
            <button class="btn" id="addEpgBtn" type="button">+ EPG Ekle</button>
          </div>
          <table><thead><tr><th>Ad</th><th>URL</th><th>İşlem</th></tr></thead><tbody id="epgTable"></tbody></table>
        </div>
      </section>

      <section id="tab-xtream" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Xtream Codes Yönetimi</div>
        <div class="card">
          <div class="row"><code class="endpoint" id="xtServerUrl"></code><button class="btn sec copy-target" data-target="xtServerUrl" type="button">Kopyala</button></div>
          <div class="row"><code class="endpoint" id="xtApiUrl"></code><button class="btn sec copy-target" data-target="xtApiUrl" type="button">Kopyala</button></div>
          <div class="row">
            <input id="xtUser" placeholder="Kullanıcı adı">
            <input id="xtPass" placeholder="Parola">
            <input id="xtMax" type="number" value="1" min="1" style="width:90px">
            <input id="xtExp" type="datetime-local" title="Bitiş tarihi ve saati">
            <input id="xtGroups" placeholder="Kısıtlı gruplar">
            <button class="btn" id="addXtBtn" type="button">+ Oluştur</button>
          </div>
          <table><thead><tr><th>Kullanıcı</th><th>Parola</th><th>Limit</th><th>Bitiş</th><th>Hızlı Bağlantı</th><th>İşlem</th></tr></thead><tbody id="xtTable"></tbody></table>
        </div>
      </section>

      <section id="tab-stalker" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Stalker / MAG (MAC) Portal</div>
        <div class="card">
          <div class="row"><code class="endpoint" id="stPortalUrl1"></code><button class="btn sec copy-target" data-target="stPortalUrl1" type="button">Kopyala</button></div>
          <div class="row"><code class="endpoint" id="stPortalUrl2"></code><button class="btn sec copy-target" data-target="stPortalUrl2" type="button">Kopyala</button></div>
          <div class="row">
            <input id="macAddr" placeholder="00:1A:79:XX:XX:XX">
            <input id="macNote" placeholder="Cihaz / Kişi Notu">
            <input id="macExp" type="date">
            <input id="macGroups" placeholder="Kısıtlı gruplar">
            <button class="btn" id="addMacBtn" type="button">+ MAC Ekle</button>
          </div>
          <table><thead><tr><th>MAC Adresi</th><th>Not / Cihaz</th><th>Bitiş</th><th>Durum</th><th>İşlem</th></tr></thead><tbody id="macTable"></tbody></table>
        </div>
      </section>

      <section id="tab-cats" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Kategori Yöneticisi & Toplu İşlemler</div>
        <div class="card">
          <div class="row" style="justify-content:space-between">
            <div class="page-sub">Küçük sıra numarası daha üstte görünür (M3U, Xtream, Stalker ve Stremio dahil).</div>
            <button class="btn ok" id="saveCatOrderBtn" type="button">Kategori Sıralamasını Kaydet</button>
          </div>
          <table><thead><tr><th>Sıra</th><th>Kategori</th><th>Tür</th><th>DNS</th><th>Toplam</th><th>Aktif</th><th>Toplu İşlemler</th></tr></thead><tbody id="catsTable"></tbody></table>
        </div>
      </section>

      <section id="tab-lists" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Özel Listelerim</div>
        <div class="card">
          <div class="row">
            <input id="clName" placeholder="Liste Adı">
            <input id="clSlug" placeholder="Kısa Ad" style="width:150px">
            <input id="clGroups" placeholder="Dahil Gruplar (virgülle)" style="flex:1">
            <label style="font-size:12px;color:var(--muted)"><input type="checkbox" id="clVod" checked> VOD dahil</label>
            <button class="btn" id="saveListBtn" type="button">+ Liste Kaydet</button>
          </div>
          <table><thead><tr><th>Liste Adı</th><th>Gruplar</th><th>M3U Linki</th><th>Parametre</th><th>İşlem</th></tr></thead><tbody id="clTable"></tbody></table>
        </div>
      </section>

      <section id="tab-backup" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Yedek Alma / Geri Yükleme (JSON)</div>
        <div class="card">
          <a class="btn" href="/api/backup/export" target="_blank" style="text-decoration:none;display:inline-block;margin-bottom:12px">JSON Yedeği İndir</a>
          <div class="row">
            <input type="file" id="bkFile" accept=".json">
            <label style="font-size:12px;color:var(--muted)"><input type="checkbox" id="bkReplace"> Önce mevcut kayıtları temizle</label>
            <button class="btn sec" id="importBkBtn" type="button">Yedeği Yükle</button>
          </div>
          <div id="bkStatus" style="font-size:12px;color:var(--lime)"></div>
        </div>
      </section>

      <section id="tab-dns" class="hidden">
        <div class="page-title" style="margin-bottom:12px">DNS / IP Testi ve Doğrulama</div>
        <div class="card">
          <div class="row"><input id="dnsHost" placeholder="ornek.dns.com"><input id="dnsLabel" placeholder="Etiket"><button class="btn" id="testDnsBtn" type="button">Test Et & Kaydet</button></div>
          <table><thead><tr><th>Host</th><th>Etiket</th><th>Durum</th><th>Gecikme</th><th>Son Kontrol</th></tr></thead><tbody id="dnsTable"></tbody></table>
        </div>
      </section>

      <section id="tab-sync" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Otomatik Senkron Kaynakları</div>
        <div class="card">
          <div class="row"><input id="syncName" placeholder="Kaynak adı"><input id="syncUrl" placeholder="M3U URL" style="flex:1"><button class="btn" id="addSyncBtn" type="button">Kaydet</button></div>
          <table><thead><tr><th>Ad</th><th>URL</th><th>Durum</th></tr></thead><tbody id="syncTable"></tbody></table>
        </div>
      </section>

      <section id="tab-settings" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Gelişmiş Yönetim Ayarları</div>
        <div class="card" style="display:flex;flex-direction:column;gap:12px;max-width:540px">
          <label style="font-size:12px;color:var(--muted)">Varsayılan User-Agent<input id="setUA" style="width:100%;margin-top:4px"></label>
          <label style="font-size:12px;color:var(--muted)">Varsayılan Referer<input id="setRef" style="width:100%;margin-top:4px"></label>
          <label style="font-size:12px;color:var(--muted)">Admin Kullanıcı Adı<input id="setAdminU" style="width:100%;margin-top:4px"></label>
          <label style="font-size:12px;color:var(--muted)">Admin Parola<input id="setAdminP" type="password" style="width:100%;margin-top:4px"></label>
          <label style="font-size:12px;color:var(--muted)">HLS Tampon / Önbellek Gecikmesi (saniye, 0 = kapalı, önerilen: 55)<input id="setBufferDelay" type="number" min="0" max="180" value="55" style="width:100%;margin-top:4px"></label>
          <button class="btn" id="saveSetBtn" type="button">Ayarları Kaydet</button>
        </div>
      </section>

      <section id="tab-logs" class="hidden">
        <div class="page-title" style="margin-bottom:12px">Akıllı Sistem Raporları & Loglar</div>
        <div class="card"><table><thead><tr><th>Zaman</th><th>Seviye</th><th>Modül</th><th>Mesaj</th></tr></thead><tbody id="logsTable"></tbody></table></div>
      </section>
    </main>

    <footer class="footer">
      <div>Copyright © <b>popescu</b> Cloudflare Workers + D1 (v13.6)</div>
      <div>Stremio Manifest + EPG + KV Edge</div>
    </footer>
  </div>
</div>


<div id="editModal" class="hidden" style="position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:120;display:flex;align-items:center;justify-content:center;padding:16px">
  <div class="card" style="width:100%;max-width:540px;margin:0;background:var(--card-2);border:1px solid var(--border)">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
      <h3 id="editModalTitle" style="margin:0">Düzenle</h3>
      <button class="btn sec sm" id="closeEditModalBtn" type="button">✕</button>
    </div>
    <div id="editModalBody" style="display:flex;flex-direction:column;gap:10px"></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px;margin-bottom:0">
      <button class="btn sec" id="cancelEditModalBtn" type="button">İptal</button>
      <button class="btn" id="saveEditModalBtn" type="button">Kaydet</button>
    </div>
  </div>
</div>
<script>
let reloadTimer = null;

async function api(url, opt = {}) {
  const r = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...opt
  });
  if (r.status === 401 && url !== '/api/login') {
    document.getElementById('loginScreen').classList.remove('hidden');
    throw new Error('Unauthorized');
  }
  return r.json();
}

function copyTextValue(val) {
  if (!val) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(val).then(() => alert('Kopyalandı')).catch(() => fallbackCopy(val));
  } else {
    fallbackCopy(val);
  }
}

function fallbackCopy(val) {
  const ta = document.createElement('textarea');
  ta.value = val;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  alert('Kopyalandı');
}

function toggleAutoReload(on) {
  if (reloadTimer) { clearInterval(reloadTimer); reloadTimer = null; }
  if (on) reloadTimer = setInterval(loadDash, 10000);
}

async function doLogin() {
  const errEl = document.getElementById('loginErr');
  errEl.innerText = '';
  try {
    const res = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username: document.getElementById('loginUser').value.trim(),
        password: document.getElementById('loginPass').value
      })
    });
    if (res && res.ok) {
      document.getElementById('loginScreen').classList.add('hidden');
      await initPanel();
    } else {
      errEl.innerText = (res && res.error) || 'Giriş başarısız';
    }
  } catch (e) {
    errEl.innerText = e && e.message ? e.message : 'Bağlantı hatası';
  }
}

async function doLogout() {
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  location.reload();
}

function openTab(name, btn) {
  document.querySelectorAll('main section').forEach(s => s.classList.add('hidden'));
  const sec = document.getElementById('tab-' + name);
  if (sec) sec.classList.remove('hidden');
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  const targetBtn = btn || document.querySelector('.nav-btn[data-tab="' + name + '"]');
  if (targetBtn) targetBtn.classList.add('active');
  if (name === 'dash') loadDash();
  if (name === 'channels') loadChannels(0);
  if (name === 'vod') loadChannels(1);
  if (name === 'epg') loadEpg();
  if (name === 'xtream' || name === 'stalker') loadUsers();
  if (name === 'cats') loadCats();
  if (name === 'lists') loadCustomLists();
  if (name === 'dns') loadDns();
  if (name === 'sync') loadSync();
  if (name === 'settings') loadSettings();
  if (name === 'logs') loadLogs();
}

async function clearKvCache() {
  const r = await api('/api/kv/clear', { method: 'POST' });
  alert(r.kvEnabled ? 'KV önbelleği temizlendi!' : 'env.KV bağlantısı bulunamadı.');
}

async function loadDash() {
  const d = await api('/api/stats');
  document.getElementById('kActive').textContent = String(d.active || 0);
  document.getElementById('kTotal').textContent = String(d.total || 0);
  document.getElementById('kPassiveText').textContent = String(d.passive || 0) + ' pasif';
  document.getElementById('kVod').textContent = String(d.vod || 0);
  document.getElementById('kUsers').textContent = String(d.users || 0);
  document.getElementById('kUserSplit').textContent = (d.xtreamUsers || 0) + ' Xtream · ' + (d.macUsers || 0) + ' MAC';
  const kb = document.getElementById('kvBtn');
  if (kb) kb.textContent = d.kvEnabled ? 'KV Aktif (Temizle)' : 'KV Yok';

  const srvBox = document.getElementById('srvStatusCards');
  srvBox.innerHTML = '';
  const cards = [
    ['Cloudflare D1', location.hostname, 'Ana Veritabanı', 'ONLINE'],
    ['Xtream Codes API', '/player_api.php', (d.xtreamUsers || 0) + ' hesap aktif', 'ACTIVE'],
    ['Stalker / MAG & Stremio', '/c/portal.php', (d.macUsers || 0) + ' MAC cihaz', 'ACTIVE']
  ];
  for (const [title, sub, meta, status] of cards) {
    const el = document.createElement('div');
    el.className = 'card';
    el.style.marginBottom = '0';
    const top = document.createElement('div');
    top.style.display = 'flex'; top.style.justifyContent = 'space-between'; top.style.alignItems = 'center'; top.style.marginBottom = '8px';
    const t = document.createElement('b'); t.textContent = title;
    const p = document.createElement('span'); p.className = 'pill-ok'; p.textContent = status;
    top.append(t, p);
    const s = document.createElement('div'); s.style.fontSize = '12px'; s.style.color = '#b8ff2c'; s.textContent = sub;
    const m = document.createElement('div'); m.style.fontSize = '11.5px'; m.style.color = '#8b9891'; m.style.marginTop = '8px'; m.textContent = meta;
    el.append(top, s, m);
    srvBox.appendChild(el);
  }

  const hBox = document.getElementById('healthQueueBox');
  hBox.innerHTML = '';
  const queue = (d.failedQueue && d.failedQueue.length) ? d.failedQueue : (d.topChannels || []);
  if (!queue.length) {
    hBox.textContent = 'Kuyrukta kayıt yok.';
  } else {
    for (const c of queue) {
      const item = document.createElement('div'); item.className = 'q-item';
      const left = document.createElement('div');
      const n = document.createElement('div'); n.style.fontWeight = '600'; n.style.fontSize = '12.5px'; n.textContent = c.name;
      const g = document.createElement('div'); g.style.fontSize = '11px'; g.style.color = '#8b9891'; g.textContent = (c.group_name || 'Genel') + ' · HTTP ' + (c.last_status || '-');
      left.append(n, g);
      const badge = document.createElement('span');
      const isBad = c.fail_count > 0 || c.is_active === 0;
      badge.className = isBad ? 'pill-err' : 'pill-ok';
      badge.textContent = isBad ? ('Hata: ' + (c.fail_count || 1)) : 'Online';
      item.append(left, badge);
      hBox.appendChild(item);
    }
  }

  const lBox = document.getElementById('recentLogsBox');
  lBox.innerHTML = '';
  const logs = d.recentLogs || [];
  if (!logs.length) {
    lBox.textContent = 'Henüz aktivite yok.';
  } else {
    for (const l of logs) {
      const item = document.createElement('div'); item.className = 'q-item';
      const left = document.createElement('div');
      const n = document.createElement('div'); n.style.fontSize = '12.5px'; n.style.fontWeight = '600'; n.textContent = l.module + ' · ' + l.level;
      const msg = document.createElement('div'); msg.style.fontSize = '11px'; msg.style.color = '#8b9891'; msg.textContent = l.message;
      left.append(n, msg);
      const tm = document.createElement('span'); tm.style.fontSize = '10px'; tm.style.color = '#8b9891'; tm.textContent = (l.created_at || '').slice(11, 16);
      item.append(left, tm);
      lBox.appendChild(item);
    }
  }
}

async function loadChannels(isVod) {
  const q = isVod ? '' : chSearch.value;
  const d = await api('/api/channels?vod=' + isVod + '&q=' + encodeURIComponent(q));
  if (isVod) {
    const tbody = document.getElementById('vodTable'); tbody.innerHTML = '';
    for (const c of (d.channels || [])) {
      const tr = document.createElement('tr');
      const t0 = document.createElement('td');
      const oi = document.createElement('input'); oi.type = 'number'; oi.className = 'sort-input vod-order-inp'; oi.dataset.id = String(c.id); oi.value = String(c.sort_order ?? 0);
      t0.appendChild(oi);
      const tImg = document.createElement('td');
      if (c.logo) { const img = document.createElement('img'); img.src = c.logo; img.className = 'thumb-vod'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.onerror = () => img.remove(); tImg.appendChild(img); } else { tImg.textContent = '-'; }
      const t1 = document.createElement('td'); t1.textContent = c.name;
      const t2 = document.createElement('td'); t2.textContent = c.group_name;
      const t3 = document.createElement('td'); t3.textContent = c.stream_url;
      const t4 = document.createElement('td');
      const eBtn = document.createElement('button'); eBtn.className = 'btn sec sm'; eBtn.type = 'button'; eBtn.textContent = 'Düzenle';
      eBtn.addEventListener('click', () => openChannelEditModal(c, 1));
      t4.appendChild(eBtn);
      tr.append(t0, tImg, t1, t2, t3, t4); tbody.appendChild(tr);
    }
  } else {
    const tbody = document.getElementById('chTable'); tbody.innerHTML = '';
    for (const c of (d.channels || [])) {
      const tr = document.createElement('tr');
      const t0 = document.createElement('td'); const chk = document.createElement('input'); chk.type = 'checkbox'; chk.className = 'ch-chk'; chk.value = String(c.id); t0.appendChild(chk);
      const tSort = document.createElement('td');
      const oi = document.createElement('input'); oi.type = 'number'; oi.className = 'sort-input ch-order-inp'; oi.dataset.id = String(c.id); oi.value = String(c.sort_order ?? 0);
      tSort.appendChild(oi);
      const tImg = document.createElement('td');
      if (c.logo) { const img = document.createElement('img'); img.src = c.logo; img.className = 'thumb-img'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.onerror = () => img.remove(); tImg.appendChild(img); } else { tImg.textContent = '-'; }
      const t1 = document.createElement('td'); const sp = document.createElement('span'); sp.className = c.is_active ? 'pill-ok' : 'pill-err'; sp.textContent = c.is_active ? 'AKTİF' : 'PASİF'; t1.appendChild(sp);
      const t2 = document.createElement('td'); t2.textContent = c.name;
      const t3 = document.createElement('td'); t3.textContent = c.group_name;
      const t4 = document.createElement('td'); t4.textContent = c.epg_id || '-';
      const t5 = document.createElement('td'); t5.textContent = String(c.last_status || '-');
      const t6 = document.createElement('td'); t6.textContent = String(c.views || 0);
      const t7 = document.createElement('td');
      const eBtn = document.createElement('button'); eBtn.className = 'btn sec sm'; eBtn.type = 'button'; eBtn.textContent = 'Düzenle';
      eBtn.addEventListener('click', () => openChannelEditModal(c, 0));
      t7.appendChild(eBtn);
      tr.append(t0, tSort, tImg, t1, t2, t3, t4, t5, t6, t7); tbody.appendChild(tr);
    }
  }
}

async function saveChannelOrder(isVod) {
  const sel = isVod ? '.vod-order-inp' : '.ch-order-inp';
  const items = Array.from(document.querySelectorAll(sel)).map(inp => ({
    id: Number(inp.dataset.id),
    sort_order: Number(inp.value || 0)
  }));
  if (!items.length) return alert('Kaydedilecek satır yok.');
  const res = await api('/api/channels/reorder', { method: 'POST', body: JSON.stringify({ items }) });
  if (res.ok) {
    alert((isVod ? 'VOD' : 'Kanal') + ' sıralaması kaydedildi!');
    loadChannels(isVod);
  }
}

async function importVodSite() {
  const st = document.getElementById('vodSiteStatus');
  const mediaType = document.getElementById('vodSiteType').value;
  const urlVal = document.getElementById('vodSiteUrl').value.trim();
  const groupVal = document.getElementById('vodSiteGroup').value.trim();
  const limitVal = Number(document.getElementById('vodSiteLimit').value || 120);
  if (!urlVal) return alert('Film veya dizi sitesi URL girin.');
  st.textContent = 'Site / kaynak taranıyor...';
  const d = await api('/api/import-vod-site', {
    method: 'POST',
    body: JSON.stringify({ url: urlVal, mediaType, groupName: groupVal, maxItems: limitVal })
  });
  st.textContent = d.ok
    ? (d.imported + ' içerik VOD listesine eklendi (' + (d.dupCount || 0) + ' mükerrer atlandı).')
    : ('Hata: ' + (d.error || 'Bilinmeyen'));
  if (d.ok) loadChannels(1);
}

async function addChannel(isVod) {
  const body = isVod
    ? { name: newVodName.value, stream_url: newVodUrl.value, group_name: newVodGroup.value, logo: (newVodLogo.value || '').trim(), sort_order: Number(newVodOrder.value || 0), is_vod: 1 }
    : { name: newChName.value, stream_url: newChUrl.value, backup_url: newChBackup.value, group_name: newChGroup.value, logo: (newChLogo.value || '').trim(), epg_id: newChEpg.value, sort_order: Number(newChOrder.value || 0), is_vod: 0 };
  await api('/api/channels', { method: 'POST', body: JSON.stringify(body) });
  loadChannels(isVod);
}

async function bulkDelete() {
  const ids = Array.from(document.querySelectorAll('.ch-chk:checked')).map(c => Number(c.value));
  if (!ids.length || !confirm(ids.length + ' kanal silinsin mi?')) return;
  await api('/api/channels/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) });
  loadChannels(0);
}

async function runHealth() {
  const d = await api('/api/channels/health-check', { method: 'POST' });
  alert('Aktif: ' + d.okCount + ', Hatalı: ' + d.failCount);
  loadChannels(0);
}

async function importM3U() {
  const d = await api('/api/import-m3u', { method: 'POST', body: JSON.stringify({ url: m3uImportUrl.value.trim(), content: m3uImportText.value.trim(), cleanNames: m3uClean.checked }) });
  alert(d.ok ? d.imported + ' kanal aktarıldı' : d.error);
  if (d.ok) loadChannels(0);
}

async function importStremio() {
  const st = document.getElementById('stremioStatus');
  st.textContent = 'Manifest ve kataloglar çözümleniyor...';
  const d = await api('/api/import-stremio', {
    method: 'POST',
    body: JSON.stringify({
      url: stremioImpUrl.value.trim(),
      groupName: stremioImpGroup.value.trim(),
      maxChannels: Number(stremioMax.value || 250)
    })
  });
  st.textContent = d.ok ? (d.imported + ' kanal aktarıldı (' + (d.dupCount || 0) + ' mükerrer atlandı).') : ('Hata: ' + (d.error || 'Bilinmeyen'));
}

async function loadEpg() {
  const d = await api('/api/epg');
  const tbody = document.getElementById('epgTable'); tbody.innerHTML = '';
  for (const s of (d.sources || [])) {
    const tr = document.createElement('tr');
    const t1 = document.createElement('td'); t1.textContent = s.name;
    const t2 = document.createElement('td'); t2.textContent = s.url;
    const t3 = document.createElement('td');
    const delBtn = document.createElement('button'); delBtn.className = 'btn danger'; delBtn.type = 'button'; delBtn.textContent = 'Sil';
    delBtn.addEventListener('click', () => delEpg(s.id));
    t3.appendChild(delBtn);
    tr.append(t1, t2, t3); tbody.appendChild(tr);
  }
}
async function addEpg() {
  await api('/api/epg', { method: 'POST', body: JSON.stringify({ name: epgName.value, url: epgUrl.value }) });
  epgName.value = ''; epgUrl.value = ''; loadEpg();
}
async function delEpg(id) { await api('/api/epg/' + id, { method: 'DELETE' }); loadEpg(); }

async function loadUsers() {
  const list = (await api('/api/users')).users || [];
  const xtBody = document.getElementById('xtTable'); xtBody.innerHTML = '';
  for (const u of list.filter(x => x.username && x.password)) {
    const tr = document.createElement('tr');
    const tdU = document.createElement('td'); const b = document.createElement('b'); b.textContent = u.username; tdU.appendChild(b);
    const tdP = document.createElement('td'); tdP.textContent = u.password;
    const tdM = document.createElement('td'); tdM.textContent = String(u.max_connections || 1);
    const tdE = document.createElement('td'); tdE.textContent = u.expires_at || 'Süresiz';
    const tdL = document.createElement('td');
    const copyBtn = document.createElement('button'); copyBtn.className = 'btn sec'; copyBtn.type = 'button'; copyBtn.textContent = 'M3U Kopyala';
    copyBtn.addEventListener('click', () => copyTextValue(location.origin + '/get.php?username=' + encodeURIComponent(u.username) + '&password=' + encodeURIComponent(u.password)));
    tdL.appendChild(copyBtn);
    const tdA = document.createElement('td'); tdA.style.display = 'flex'; tdA.style.gap = '6px';
    const edBtn = document.createElement('button'); edBtn.className = 'btn sec'; edBtn.type = 'button'; edBtn.textContent = 'Düzenle';
    edBtn.addEventListener('click', () => openUserEditModal(u));
    const delBtn = document.createElement('button'); delBtn.className = 'btn danger'; delBtn.type = 'button'; delBtn.textContent = 'Sil';
    delBtn.addEventListener('click', () => delUser(u.id));
    tdA.append(edBtn, delBtn);
    tr.append(tdU, tdP, tdM, tdE, tdL, tdA); xtBody.appendChild(tr);
  }

  const macBody = document.getElementById('macTable'); macBody.innerHTML = '';
  for (const u of list.filter(x => x.mac_address)) {
    const tr = document.createElement('tr');
    const tdMac = document.createElement('td'); const sp = document.createElement('span'); sp.className = 'badge-mac'; sp.textContent = u.mac_address; tdMac.appendChild(sp);
    const tdN = document.createElement('td'); tdN.textContent = u.notes || '-';
    const tdE = document.createElement('td'); tdE.textContent = u.expires_at || 'Süresiz';
    const tdS = document.createElement('td'); const st = document.createElement('span'); st.className = 'pill-ok'; st.textContent = 'AKTİF'; tdS.appendChild(st);
    const tdA = document.createElement('td');
    const delBtn = document.createElement('button'); delBtn.className = 'btn danger'; delBtn.type = 'button'; delBtn.textContent = 'Sil';
    delBtn.addEventListener('click', () => delUser(u.id));
    tdA.appendChild(delBtn);
    tr.append(tdMac, tdN, tdE, tdS, tdA); macBody.appendChild(tr);
  }
}

async function addXtreamUser() {
  await api('/api/users', { method: 'POST', body: JSON.stringify({ username: xtUser.value, password: xtPass.value, max_connections: Number(xtMax.value || 1), expires_at: xtExp.value, allowed_groups: xtGroups.value.trim() }) });
  loadUsers();
}
async function addMacUser() {
  const mac = macAddr.value.trim();
  if (!mac) return alert('MAC adresi girin');
  await api('/api/users', { method: 'POST', body: JSON.stringify({ username: 'mac_' + mac.replace(/:/g, '').slice(-6), password: Math.random().toString(36).slice(-8), mac_address: mac, notes: macNote.value, expires_at: macExp.value, allowed_groups: macGroups.value.trim() }) });
  loadUsers();
}
async function delUser(id) { await api('/api/users/' + id, { method: 'DELETE' }); loadUsers(); }

async function loadCats() {
  const d = await api('/api/categories');
  const tbody = document.getElementById('catsTable'); tbody.innerHTML = '';
  for (const c of (d.categories || [])) {
    const tr = document.createElement('tr');
    const name = String(c.name || '');
    const tdSort = document.createElement('td');
    const oi = document.createElement('input'); oi.type = 'number'; oi.className = 'sort-input cat-order-inp'; oi.dataset.name = name; oi.value = String(c.sort_order ?? 0);
    tdSort.appendChild(oi);
    const tdName = document.createElement('td'); const bName = document.createElement('b'); bName.textContent = name; tdName.appendChild(bName);
    const tdType = document.createElement('td'); const spanType = document.createElement('span');
    spanType.className = c.has_vod ? 'pill-blue' : 'pill-ok'; spanType.textContent = c.has_vod ? 'VOD/MIX' : 'CANLI'; tdType.appendChild(spanType);
    const tdDns = document.createElement('td'); tdDns.style.fontSize = '11px'; tdDns.style.color = '#b8ff2c'; tdDns.textContent = c.default_dns || '-';
    const tdCount = document.createElement('td'); tdCount.textContent = String(c.count ?? 0);
    const tdActive = document.createElement('td'); tdActive.textContent = String(c.active_count ?? c.count ?? 0);
    const tdActions = document.createElement('td'); tdActions.style.display = 'flex'; tdActions.style.gap = '6px'; tdActions.style.flexWrap = 'wrap';
    const actions = [
      ['Ad Değiştir / Taşı', 'sec', 'rename'],
      ['DNS Ata', 'sec', 'set_dns'],
      ['VOD Yap', 'sec', 'mark_vod'],
      ['Canlı Yap', 'sec', 'mark_live'],
      ['Pasife Al', 'sec', 'deactivate'],
      ['Aktifleştir', 'ok', 'activate'],
      ['Sil', 'danger', 'delete']
    ];
    for (const [label, cls, act] of actions) {
      const btn = document.createElement('button'); btn.className = 'btn ' + cls; btn.type = 'button'; btn.textContent = label;
      btn.addEventListener('click', () => catBulk(name, act));
      tdActions.appendChild(btn);
    }
    tr.append(tdSort, tdName, tdType, tdDns, tdCount, tdActive, tdActions); tbody.appendChild(tr);
  }
}

async function saveCategoryOrder() {
  const items = Array.from(document.querySelectorAll('.cat-order-inp')).map(inp => ({
    name: inp.dataset.name,
    sort_order: Number(inp.value || 0)
  }));
  if (!items.length) return alert('Kaydedilecek kategori yok.');
  const res = await api('/api/categories/reorder', { method: 'POST', body: JSON.stringify({ items }) });
  if (res.ok) {
    alert('Kategori sıralaması kaydedildi!');
    loadCats();
  }
}

let editModalSaveHandler = null;
function closeEditModal() {
  document.getElementById('editModal').classList.add('hidden');
  editModalSaveHandler = null;
}
function showEditModal(title, fieldsHtml, onSave) {
  document.getElementById('editModalTitle').textContent = title;
  document.getElementById('editModalBody').innerHTML = fieldsHtml;
  editModalSaveHandler = onSave;
  document.getElementById('editModal').classList.remove('hidden');
}

function escAttr(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function openChannelEditModal(c, isVod) {
  const html =
    '<label style="font-size:12px;color:var(--muted)">Ad<input id="edChName" value="' + escAttr(c.name) + '" style="width:100%;margin-top:4px"></label>' +
    '<label style="font-size:12px;color:var(--muted)">Yayın / Stream URL<input id="edChUrl" value="' + escAttr(c.stream_url) + '" style="width:100%;margin-top:4px"></label>' +
    '<label style="font-size:12px;color:var(--muted)">Yedek URL<input id="edChBackup" value="' + escAttr(c.backup_url) + '" style="width:100%;margin-top:4px"></label>' +
    '<label style="font-size:12px;color:var(--muted)">Logo / Afiş URL<input id="edChLogo" value="' + escAttr(c.logo) + '" style="width:100%;margin-top:4px"></label>' +
    '<div class="row" style="margin-bottom:0">' +
      '<label style="font-size:12px;color:var(--muted);flex:1">Kategori<input id="edChGroup" value="' + escAttr(c.group_name || 'Genel') + '" style="width:100%;margin-top:4px"></label>' +
      '<label style="font-size:12px;color:var(--muted);width:130px">EPG ID<input id="edChEpg" value="' + escAttr(c.epg_id) + '" style="width:100%;margin-top:4px"></label>' +
      '<label style="font-size:12px;color:var(--muted);width:90px">Sıra<input id="edChOrder" type="number" value="' + escAttr(c.sort_order ?? 0) + '" style="width:100%;margin-top:4px"></label>' +
    '</div>' +
    '<label style="font-size:12px;color:var(--muted)"><input type="checkbox" id="edChActive"' + (c.is_active ? ' checked' : '') + '> Aktif</label>';
  showEditModal((isVod ? 'VOD Düzenle: ' : 'Kanal Düzenle: ') + c.name, html, async () => {
    const res = await api('/api/channels/' + c.id, {
      method: 'PUT',
      body: JSON.stringify({
        name: document.getElementById('edChName').value.trim(),
        stream_url: document.getElementById('edChUrl').value.trim(),
        backup_url: document.getElementById('edChBackup').value.trim(),
        logo: document.getElementById('edChLogo').value.trim(),
        group_name: document.getElementById('edChGroup').value.trim() || 'Genel',
        epg_id: document.getElementById('edChEpg').value.trim(),
        sort_order: Number(document.getElementById('edChOrder').value || 0),
        is_vod: isVod ? 1 : 0,
        is_active: document.getElementById('edChActive').checked ? 1 : 0
      })
    });
    if (res.ok) { closeEditModal(); loadChannels(isVod); }
  });
}

function openUserEditModal(u) {
  const expVal = String(u.expires_at || '').slice(0, 16);
  const html =
    '<div class="row" style="margin-bottom:0">' +
      '<label style="font-size:12px;color:var(--muted);flex:1">Kullanıcı Adı<input id="edUsrName" value="' + escAttr(u.username) + '" style="width:100%;margin-top:4px"></label>' +
      '<label style="font-size:12px;color:var(--muted);flex:1">Parola<input id="edUsrPass" value="' + escAttr(u.password) + '" style="width:100%;margin-top:4px"></label>' +
    '</div>' +
    '<div class="row" style="margin-bottom:0">' +
      '<label style="font-size:12px;color:var(--muted);flex:1">Bitiş Tarih & Saat<input id="edUsrExp" type="datetime-local" value="' + escAttr(expVal) + '" style="width:100%;margin-top:4px"></label>' +
      '<label style="font-size:12px;color:var(--muted);width:110px">Limit<input id="edUsrMax" type="number" min="1" value="' + escAttr(u.max_connections || 1) + '" style="width:100%;margin-top:4px"></label>' +
    '</div>' +
    '<label style="font-size:12px;color:var(--muted)">Kısıtlı Gruplar<input id="edUsrGroups" value="' + escAttr(u.allowed_groups) + '" style="width:100%;margin-top:4px"></label>' +
    '<label style="font-size:12px;color:var(--muted)">Not<input id="edUsrNotes" value="' + escAttr(u.notes) + '" style="width:100%;margin-top:4px"></label>';
  showEditModal('Kullanıcı Düzenle: ' + u.username, html, async () => {
    const res = await api('/api/users/' + u.id, {
      method: 'PUT',
      body: JSON.stringify({
        username: document.getElementById('edUsrName').value.trim(),
        password: document.getElementById('edUsrPass').value.trim(),
        expires_at: document.getElementById('edUsrExp').value,
        max_connections: Number(document.getElementById('edUsrMax').value || 1),
        allowed_groups: document.getElementById('edUsrGroups').value.trim(),
        notes: document.getElementById('edUsrNotes').value.trim()
      })
    });
    if (res.ok) { closeEditModal(); loadUsers(); }
  });
}

async function catBulk(name, action) {
  if (action === 'rename') {
    showEditModal('Kategori Adını Değiştir / Taşı',
      '<label style="font-size:12px;color:var(--muted)">Yeni Kategori Adı<input id="edCatTarget" value="' + escAttr(name) + '" style="width:100%;margin-top:4px"></label>',
      async () => {
        const target = document.getElementById('edCatTarget').value.trim();
        if (!target || target === name) return closeEditModal();
        await api('/api/categories/bulk', { method: 'POST', body: JSON.stringify({ name, action, target }) });
        closeEditModal(); loadCats();
      }
    );
    return;
  }
  if (action === 'set_dns') {
    showEditModal('Kategori DNS / Host Ata',
      '<label style="font-size:12px;color:var(--muted)">DNS / Host<input id="edCatDns" placeholder="ornek.dns.com" style="width:100%;margin-top:4px"></label>',
      async () => {
        const target = document.getElementById('edCatDns').value.trim();
        await api('/api/categories/bulk', { method: 'POST', body: JSON.stringify({ name, action, target }) });
        closeEditModal(); loadCats();
      }
    );
    return;
  }
  if (action === 'delete' && !confirm('"' + name + '" silinsin mi?')) return;
  await api('/api/categories/bulk', { method: 'POST', body: JSON.stringify({ name, action, target: '' }) });
  loadCats();
}

async function loadCustomLists() {
  const d = await api('/api/custom-lists');
  const tbody = document.getElementById('clTable'); tbody.innerHTML = '';
  for (const l of (d.lists || [])) {
    const tr = document.createElement('tr');
    const tdN = document.createElement('td'); const b = document.createElement('b'); b.textContent = l.name;
    const sub = document.createElement('div'); sub.style.fontSize = '11px'; sub.style.color = 'var(--muted)'; sub.textContent = 'slug: ' + l.slug; tdN.append(b, sub);
    const tdG = document.createElement('td'); tdG.textContent = l.allowed_groups || 'Tümü';
    const tdL = document.createElement('td');
    const copyBtn = document.createElement('button'); copyBtn.className = 'btn sec'; copyBtn.type = 'button'; copyBtn.textContent = 'M3U Kopyala';
    copyBtn.addEventListener('click', () => copyTextValue(location.origin + '/list/' + encodeURIComponent(l.slug) + '.m3u'));
    tdL.appendChild(copyBtn);
    const tdP = document.createElement('td'); tdP.style.fontSize = '11px'; tdP.style.color = '#b8ff2c'; tdP.textContent = '?list=' + l.slug;
    const tdA = document.createElement('td');
    const delBtn = document.createElement('button'); delBtn.className = 'btn danger'; delBtn.type = 'button'; delBtn.textContent = 'Sil';
    delBtn.addEventListener('click', () => delCustomList(l.id));
    tdA.appendChild(delBtn);
    tr.append(tdN, tdG, tdL, tdP, tdA); tbody.appendChild(tr);
  }
}

async function saveCustomList() {
  const name = clName.value.trim(); if (!name) return alert('Liste adı girin');
  const res = await api('/api/custom-lists', { method: 'POST', body: JSON.stringify({ name, slug: clSlug.value.trim(), allowed_groups: clGroups.value.trim(), include_vod: clVod.checked }) });
  if (res.ok) { clName.value = ''; clSlug.value = ''; loadCustomLists(); }
}
async function delCustomList(id) { await api('/api/custom-lists/' + id, { method: 'DELETE' }); loadCustomLists(); }

async function importBackup() {
  const file = bkFile.files[0]; if (!file) return alert('JSON dosyası seçin');
  const data = JSON.parse(await file.text());
  data.replaceAll = bkReplace.checked;
  const res = await api('/api/backup/import', { method: 'POST', body: JSON.stringify(data) });
  if (res.ok) { bkStatus.textContent = 'Yüklendi: ' + res.channels + ' kanal, ' + res.users + ' kullanıcı, ' + res.lists + ' liste.'; loadDash(); }
}

async function loadDns() { dnsTable.innerHTML = ((await api('/api/dns')).hosts || []).map(h => '<tr><td>' + h.host + '</td><td>' + h.label + '</td><td>' + h.last_status + '</td><td>' + h.last_latency_ms + ' ms</td><td>' + h.last_checked + '</td></tr>').join(''); }
async function testDns() { await api('/api/dns', { method: 'POST', body: JSON.stringify({ host: dnsHost.value, label: dnsLabel.value }) }); loadDns(); }
async function loadSync() { syncTable.innerHTML = ((await api('/api/sync')).sources || []).map(s => '<tr><td>' + s.name + '</td><td>' + s.url + '</td><td><span class="pill-ok">AKTİF</span></td></tr>').join(''); }
async function addSync() { await api('/api/sync', { method: 'POST', body: JSON.stringify({ name: syncName.value, url: syncUrl.value }) }); loadSync(); }
async function loadSettings() { const s = (await api('/api/settings')).settings || {}; setUA.value = s.global_user_agent || ''; setRef.value = s.global_referer || ''; setAdminU.value = s.admin_user || 'admin'; setAdminP.value = s.admin_pass || ''; setBufferDelay.value = s.stream_buffer_delay_sec ?? '55'; }
async function saveSettings() { await api('/api/settings', { method: 'POST', body: JSON.stringify({ global_user_agent: setUA.value, global_referer: setRef.value, admin_user: setAdminU.value, admin_pass: setAdminP.value, stream_buffer_delay_sec: String(setBufferDelay.value || 0) }) }); alert('Kaydedildi.'); }
async function loadLogs() { logsTable.innerHTML = ((await api('/api/logs')).logs || []).map(l => '<tr><td>' + l.created_at + '</td><td>' + l.level + '</td><td>' + l.module + '</td><td>' + l.message + '</td></tr>').join(''); }

function initPanel() {
  const o = location.origin;
  m3uProxyUrl.textContent = o + '/playlist.m3u';
  m3uDirectUrl.textContent = o + '/playlist.m3u?direct=1';
  xtServerUrl.textContent = o;
  xtApiUrl.textContent = o + '/player_api.php?username=USER&password=PASS';
  stPortalUrl1.textContent = o + '/c/portal.php';
  stPortalUrl2.textContent = o + '/stalker_portal/server/load.php';
  stremioManifestUrl.textContent = o + '/stremio/manifest.json';
  epgXmlUrl.textContent = o + '/epg.xml';
  epgXtUrl.textContent = o + '/xmltv.php';
  loadDash().catch(() => {});
}

document.getElementById('loginBtn').addEventListener('click', doLogin);
document.getElementById('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
document.getElementById('logoutBtn').addEventListener('click', doLogout);
document.getElementById('sidebarToggleBtn').addEventListener('click', () => document.getElementById('sidebar').classList.toggle('collapsed'));
document.getElementById('quickImportBtn').addEventListener('click', () => openTab('m3u'));
document.getElementById('globalSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    document.getElementById('chSearch').value = e.target.value;
    openTab('channels');
  }
});
document.querySelectorAll('.nav-btn[data-tab]').forEach(btn => btn.addEventListener('click', () => openTab(btn.dataset.tab, btn)));
document.getElementById('autoReloadChk').addEventListener('change', (e) => toggleAutoReload(e.target.checked));
document.getElementById('kvBtn').addEventListener('click', clearKvCache);
document.getElementById('chSearch').addEventListener('input', () => loadChannels(0));
document.getElementById('saveChOrderBtn').addEventListener('click', () => saveChannelOrder(0));
document.getElementById('saveVodOrderBtn').addEventListener('click', () => saveChannelOrder(1));
document.getElementById('saveCatOrderBtn').addEventListener('click', saveCategoryOrder);
document.getElementById('healthBtn').addEventListener('click', runHealth);
document.getElementById('bulkDelBtn').addEventListener('click', bulkDelete);
document.getElementById('addChBtn').addEventListener('click', () => addChannel(0));
document.getElementById('vodSiteType').addEventListener('change', (e) => {
  document.getElementById('vodSiteGroup').value = e.target.value === 'series' ? 'Diziler' : 'Filmler';
});
document.getElementById('importVodSiteBtn').addEventListener('click', importVodSite);
document.getElementById('addVodBtn').addEventListener('click', () => addChannel(1));
document.getElementById('chkAll').addEventListener('change', (e) => document.querySelectorAll('.ch-chk').forEach(c => c.checked = e.target.checked));
document.getElementById('importM3uBtn').addEventListener('click', importM3U);
document.getElementById('importStremioBtn').addEventListener('click', importStremio);
document.getElementById('addEpgBtn').addEventListener('click', addEpg);
document.getElementById('addXtBtn').addEventListener('click', addXtreamUser);
document.getElementById('addMacBtn').addEventListener('click', addMacUser);
document.getElementById('saveListBtn').addEventListener('click', saveCustomList);
document.getElementById('importBkBtn').addEventListener('click', importBackup);
document.getElementById('testDnsBtn').addEventListener('click', testDns);
document.getElementById('addSyncBtn').addEventListener('click', addSync);
document.getElementById('saveSetBtn').addEventListener('click', saveSettings);
document.getElementById('closeEditModalBtn').addEventListener('click', closeEditModal);
document.getElementById('cancelEditModalBtn').addEventListener('click', closeEditModal);
document.getElementById('saveEditModalBtn').addEventListener('click', () => { if (editModalSaveHandler) editModalSaveHandler(); });
document.querySelectorAll('.copy-target').forEach(btn => btn.addEventListener('click', () => copyTextValue(document.getElementById(btn.dataset.target).textContent)));

api('/api/stats').then(() => {
  document.getElementById('loginScreen').classList.add('hidden');
  initPanel();
}).catch(() => {});
</script>
</body>
</html>`;
}
