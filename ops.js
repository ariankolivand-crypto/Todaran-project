"use strict";
// Todaran ops add-on: live charts, game health, weekly Telegram report.
// Token is read ONLY from environment variables. It is never sent to the browser or logged.
const crypto = require("crypto");
const path = require("path");
const TZ = "Asia/Tehran";
const DAYS = ["یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه", "شنبه"]; // index = getUTCDay()
const fa = n => Number(n).toLocaleString("fa-IR");
const clean = (v, n = 40) => String(v || "").replace(/[<>]/g, "").trim().slice(0, n);

function tehranParts(d = new Date()) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(d)) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour };
}
// The most recent scheduled report time (as a Tehran date string) that has already passed.
function slotKey(cfg, now = new Date()) {
  const t = tehranParts(now), base = Date.UTC(t.y, t.m - 1, t.d);
  for (let k = 0; k <= 7; k++) {
    const dt = new Date(base - k * 864e5);
    if (dt.getUTCDay() === cfg.day && (k > 0 || t.h >= cfg.hour)) return dt.toISOString().slice(0, 10);
  }
  return null;
}

module.exports = function setup({ app, pool, adminAuth, sameOrigin, players, logs, isDbReady, vehicleCatalog = [], startedAt = Date.now() }) {
  const ready = () => !!pool && !!isDbReady();
  const cache = {};
  async function cached(key, ms, fn) {
    const c = cache[key];
    if (c && Date.now() - c.at < ms) return c.v;
    const v = await fn();
    cache[key] = { at: Date.now(), v };
    return v;
  }
  async function audit(action, detail) {
    if (!ready()) return;
    try { await pool.query("INSERT INTO admin_audit(action,detail) VALUES($1,$2::jsonb)", [action, JSON.stringify(detail || {})]); } catch (e) { /* best effort */ }
  }

  // The page itself is public HTML; all data comes from the protected /api/admin/* routes.
  app.get("/admin/ops", (req, res) => res.sendFile(path.join(__dirname, "ops.html")));

  // ---------- live online samples ----------
  const ring = [];
  const tick = () => { ring.push(players.size); if (ring.length > 40) ring.shift(); };
  tick();
  setInterval(tick, 5000).unref();

  let statsReady = false;
  async function ensureStats() {
    if (statsReady || !ready()) return statsReady;
    try {
      await pool.query("CREATE TABLE IF NOT EXISTS game_stats (ts TIMESTAMPTZ NOT NULL DEFAULT NOW(), online INTEGER NOT NULL)");
      await pool.query("CREATE INDEX IF NOT EXISTS game_stats_ts_idx ON game_stats(ts)");
      statsReady = true;
    } catch (e) { console.error("stats table failed:", e.message); }
    return statsReady;
  }
  async function sample() {
    if (!(await ensureStats())) return;
    try {
      await pool.query("INSERT INTO game_stats(online) VALUES($1)", [players.size]);
      await pool.query("DELETE FROM game_stats WHERE ts<NOW()-INTERVAL '30 days'");
    } catch (e) { /* best effort */ }
  }
  setInterval(sample, 5 * 60 * 1000).unref();
  setTimeout(sample, 20000).unref();

  // ---------- data for charts ----------
  async function getRevenue() {
    const t = tehranParts(), base = Date.UTC(t.y, t.m - 1, t.d), days = [];
    for (let k = 6; k >= 0; k--) {
      const dt = new Date(base - k * 864e5);
      days.push({ date: dt.toISOString().slice(0, 10), label: DAYS[dt.getUTCDay()], coins: 0, vip: 0 });
    }
    if (!ready()) return days;
    const q = await pool.query("SELECT to_char((updated_at AT TIME ZONE 'Asia/Tehran')::date,'YYYY-MM-DD') AS day, type, COALESCE(SUM(credited_coins),0)::bigint AS coins, COUNT(*)::int AS n FROM game_requests WHERE ((type='coins' AND status='completed') OR (type='vip' AND status='approved')) AND updated_at>=NOW()-INTERVAL '8 days' GROUP BY 1,2");
    for (const r of q.rows) {
      const d = days.find(x => x.date === r.day);
      if (!d) continue;
      if (r.type === "coins") d.coins += Number(r.coins) || 0; else d.vip += Number(r.n) || 0;
    }
    return days;
  }
  async function getCars() {
    if (!ready()) return [];
    const q = await pool.query("SELECT v::int AS id, COUNT(*)::int AS n FROM player_profiles, jsonb_array_elements_text(CASE WHEN jsonb_typeof(data->'owned')='array' THEN data->'owned' ELSE '[]'::jsonb END) AS v GROUP BY 1 ORDER BY 2 DESC");
    const rows = q.rows.map(r => ({ id: r.id, n: r.n, car: vehicleCatalog.find(c => c.id === r.id) })).filter(r => r.car && !(r.car.price === 0 && !r.car.vip)).slice(0, 5);
    const max = rows.length ? rows[0].n : 1;
    return rows.map(r => ({ id: r.id, name: r.car.name, count: r.n, pct: Math.round(r.n / max * 100) }));
  }

  app.get("/api/admin/charts/live", adminAuth, async (req, res) => {
    try {
      const [revenue, cars] = await Promise.all([cached("rev", 30000, getRevenue), cached("cars", 30000, getCars)]);
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, online: players.size, series: ring.slice(), revenue, cars, db: ready() });
    } catch (e) { console.error("charts failed:", e.message); res.status(503).json({ error: "دریافت نمودارها ممکن نیست" }); }
  });

  // ---------- health ----------
  async function getHealth() {
    const items = []; let score = 100;
    const up = Math.floor((Date.now() - startedAt) / 1000);
    items.push({ key: "server", label: "سرور", status: "ok", detail: "آنلاین · " + fa(Math.floor(up / 3600)) + " ساعت و " + fa(Math.floor(up % 3600 / 60)) + " دقیقه" });
    if (!pool) { items.push({ key: "db", label: "پایگاه داده", status: "warn", detail: "تنظیم نشده" }); score -= 15; }
    else if (!isDbReady()) { items.push({ key: "db", label: "پایگاه داده", status: "bad", detail: "قطع" }); score -= 40; }
    else {
      const t0 = Date.now();
      try {
        await pool.query("SELECT 1");
        const ms = Date.now() - t0;
        items.push({ key: "db", label: "پایگاه داده", status: ms > 500 ? "warn" : "ok", detail: fa(ms) + " میلی‌ثانیه" });
        if (ms > 500) score -= 10;
      } catch (e) { items.push({ key: "db", label: "پایگاه داده", status: "bad", detail: "خطا در اتصال" }); score -= 40; }
    }
    items.push({ key: "sockets", label: "اتصال Socket.IO", status: "ok", detail: fa(players.size) + " بازیکن متصل" });
    const mb = Math.round(process.memoryUsage().rss / 1048576);
    items.push({ key: "memory", label: "حافظه", status: mb > 450 ? "warn" : "ok", detail: fa(mb) + " مگابایت" });
    if (mb > 450) score -= 10;
    const dayAgo = Date.now() - 864e5;
    const errs = logs.filter(l => l.level === "error" && l.at >= dayAgo);
    items.push({ key: "errors", label: "خطاهای ۲۴ ساعت اخیر", status: errs.length === 0 ? "ok" : errs.length < 10 ? "warn" : "bad", detail: fa(errs.length) + " مورد" });
    score -= Math.min(20, errs.length * 2);
    return { ok: true, score: Math.max(0, score), items, online: players.size, recentErrors: errs.slice(-5).reverse().map(l => ({ at: l.at, message: String(l.message).slice(0, 160) })) };
  }
  app.get("/api/admin/health", adminAuth, async (req, res) => {
    try { res.setHeader("Cache-Control", "no-store"); res.json(await getHealth()); }
    catch (e) { console.error("health failed:", e.message); res.status(503).json({ error: "بررسی سلامت ممکن نیست" }); }
  });

  // ---------- weekly report settings ----------
  let cfg = null;
  const defaults = () => ({ enabled: true, day: 6, hour: 9, recipients: [], pending: [], lastSlot: null });
  async function loadCfg() {
    if (cfg) return cfg;
    if (pool && !ready()) return defaults(); // database not ready yet: do not cache, do not overwrite
    let v = null;
    if (ready()) { try { const q = await pool.query("SELECT value FROM game_settings WHERE key='weekly_report'"); v = q.rows[0] && q.rows[0].value; } catch (e) { return defaults(); } }
    cfg = Object.assign(defaults(), v || {});
    if (!v) { cfg.lastSlot = slotKey(cfg); await saveCfg(); } // skip the already-passed slot on first run
    return cfg;
  }
  async function saveCfg() {
    if (!ready()) return !pool;
    try {
      await pool.query("INSERT INTO game_settings(key,value,updated_at) VALUES('weekly_report',$1::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()", [JSON.stringify(cfg)]);
      return true;
    } catch (e) { console.error("report settings save failed:", e.message); return false; }
  }
  const publicCfg = c => ({ enabled: c.enabled, day: c.day, hour: c.hour, recipients: c.recipients, pending: c.pending });

  app.get("/api/admin/report/settings", adminAuth, async (req, res) => {
    try {
      const c = await loadCfg();
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, settings: publicCfg(c), days: DAYS, botConfigured: !!process.env.TELEGRAM_BOT_TOKEN, webhookSecretConfigured: !!process.env.TELEGRAM_WEBHOOK_SECRET });
    } catch (e) { res.status(503).json({ error: "دریافت تنظیمات ممکن نیست" }); }
  });
  app.post("/api/admin/report/settings", sameOrigin, adminAuth, async (req, res) => {
    try {
      if (pool && !ready()) return res.status(503).json({ error: "پایگاه داده آماده نیست" });
      const c = await loadCfg(), b = req.body || {};
      if (typeof b.enabled === "boolean") c.enabled = b.enabled;
      if (Number.isInteger(b.day) && b.day >= 0 && b.day <= 6) c.day = b.day;
      if (Number.isInteger(b.hour) && b.hour >= 0 && b.hour <= 23) c.hour = b.hour;
      if (b.approve) {
        const i = c.pending.findIndex(p => p.chatId === String(b.approve));
        if (i >= 0) { const p = c.pending.splice(i, 1)[0]; if (!c.recipients.some(r => r.chatId === p.chatId)) c.recipients.push({ chatId: p.chatId, name: p.name, enabled: true }); }
      }
      if (b.rejectPending) c.pending = c.pending.filter(p => p.chatId !== String(b.rejectPending));
      if (b.remove) c.recipients = c.recipients.filter(r => r.chatId !== String(b.remove));
      if (b.toggle && b.toggle.chatId) { const r = c.recipients.find(x => x.chatId === String(b.toggle.chatId)); if (r) r.enabled = !!b.toggle.enabled; }
      c.lastSlot = slotKey(c); // changing the schedule never triggers an immediate send for a past slot
      if (!(await saveCfg())) return res.status(503).json({ error: "ذخیره تنظیمات ممکن نیست" });
      await audit("report.settings", { enabled: c.enabled, day: c.day, hour: c.hour, recipients: c.recipients.length });
      res.json({ ok: true, settings: publicCfg(c) });
    } catch (e) { console.error("report settings failed:", e.message); res.status(500).json({ error: "خطا در ذخیره تنظیمات" }); }
  });

  // ---------- Telegram ----------
  async function tg(method, body) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw new Error("TELEGRAM_BOT_TOKEN تنظیم نشده");
    const r = await fetch("https://api.telegram.org/bot" + token + "/" + method, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(method + " failed: " + (j.description || r.status));
    return j;
  }
  async function sendTo(targets, text) {
    const out = [];
    for (const t of targets) {
      try { await tg("sendMessage", { chat_id: t.chatId, text }); out.push({ name: t.name, ok: true }); }
      catch (e) { console.error("telegram send failed:", e.message); out.push({ name: t.name, ok: false, error: e.message }); }
    }
    return out;
  }
  async function buildReport() {
    const [rev, cars, health] = await Promise.all([getRevenue(), getCars(), getHealth()]);
    let total = null, avg = null, peak = null;
    if (ready()) {
      try { total = (await pool.query("SELECT COUNT(*)::int AS n FROM player_profiles")).rows[0].n; } catch (e) { /* ignore */ }
      if (await ensureStats()) { try { const s = (await pool.query("SELECT COALESCE(AVG(online),0)::int AS avg, COALESCE(MAX(online),0)::int AS max, COUNT(*)::int AS n FROM game_stats WHERE ts>=NOW()-INTERVAL '7 days'")).rows[0]; if (s.n > 0) { avg = s.avg; peak = s.max; } } catch (e) { /* ignore */ } }
    }
    const f = v => v === null ? "—" : fa(v);
    const coins = rev.reduce((s, d) => s + d.coins, 0), vip = rev.reduce((s, d) => s + d.vip, 0);
    const errs = health.items.find(i => i.key === "errors");
    return ["📊 گزارش هفتگی توداران", "(۷ روز گذشته)", "",
      "👥 کل بازیکنان ثبت‌شده: " + f(total),
      "🟢 میانگین بازیکن آنلاین: " + f(avg),
      "📈 بیشترین بازیکن همزمان: " + f(peak),
      "🪙 سکه فروخته‌شده: " + fa(coins),
      "⭐ VIP تأییدشده: " + fa(vip),
      "🚗 پرطرفدارترین ماشین: " + (cars[0] ? cars[0].name : "—"),
      "⚠️ خطاهای ۲۴ ساعت اخیر: " + (errs ? errs.detail : "—"),
      "💚 سلامت کل: " + fa(health.score) + "٪"].join("\n");
  }

  app.post("/api/admin/report/send-test", sameOrigin, adminAuth, async (req, res) => {
    try {
      const c = await loadCfg(), targets = c.recipients.filter(r => r.enabled);
      if (!process.env.TELEGRAM_BOT_TOKEN) return res.status(400).json({ error: "توکن ربات در Render تنظیم نشده است" });
      if (!targets.length) return res.status(400).json({ error: "هیچ گیرنده فعالی وجود ندارد" });
      const results = await sendTo(targets, await buildReport());
      await audit("report.test", { sent: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length });
      res.json({ ok: results.some(r => r.ok), results });
    } catch (e) { console.error("send-test failed:", e.message); res.status(500).json({ error: "ارسال گزارش ممکن نیست" }); }
  });
  app.post("/api/admin/report/setup-bot", sameOrigin, adminAuth, async (req, res) => {
    try {
      const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL, secret = process.env.TELEGRAM_WEBHOOK_SECRET;
      if (!process.env.TELEGRAM_BOT_TOKEN) return res.status(400).json({ error: "توکن ربات در Render تنظیم نشده است" });
      if (!secret || !/^[A-Za-z0-9_-]{16,128}$/.test(secret)) return res.status(400).json({ error: "TELEGRAM_WEBHOOK_SECRET باید ۱۶ تا ۱۲۸ حرف انگلیسی/عدد باشد" });
      if (!base) return res.status(400).json({ error: "آدرس سرور مشخص نیست" });
      await tg("setWebhook", { url: base.replace(/\/$/, "") + "/api/telegram/webhook", secret_token: secret, allowed_updates: ["message"] });
      await audit("report.setup-bot", {});
      res.json({ ok: true });
    } catch (e) { console.error("setup-bot failed:", e.message); res.status(500).json({ error: "فعال‌سازی ربات ممکن نیست" }); }
  });
  app.post("/api/telegram/webhook", async (req, res) => {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET || "", got = String(req.get("x-telegram-bot-api-secret-token") || "");
    if (!secret || got.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(secret))) return res.sendStatus(403);
    res.sendStatus(200);
    try {
      const m = req.body && req.body.message, text = String((m && m.text) || "");
      if (!m || !m.chat || m.chat.type !== "private" || !/^\/start\b/.test(text)) return;
      const c = await loadCfg(), chatId = String(m.chat.id), name = clean((m.from && (m.from.first_name || m.from.username)) || "کاربر");
      const known = c.recipients.some(r => r.chatId === chatId);
      if (!known && !c.pending.some(p => p.chatId === chatId)) { c.pending.push({ chatId, name, at: Date.now() }); if (c.pending.length > 20) c.pending.shift(); await saveCfg(); }
      await tg("sendMessage", { chat_id: chatId, text: known ? "شما در فهرست دریافت گزارش هفتگی هستید." : "درخواست شما ثبت شد. بعد از تأیید مدیر، گزارش هفتگی برایتان ارسال می‌شود." });
    } catch (e) { console.error("telegram webhook failed:", e.message); }
  });

  // ---------- scheduler (also catches up after the server wakes from sleep) ----------
  async function checkSchedule() {
    try {
      if (pool && !ready()) return;
      const c = await loadCfg();
      if (!c.enabled || !process.env.TELEGRAM_BOT_TOKEN) return;
      const key = slotKey(c);
      if (!key || c.lastSlot === key) return;
      c.lastSlot = key; await saveCfg();
      const targets = c.recipients.filter(r => r.enabled);
      if (!targets.length) return;
      const out = await sendTo(targets, await buildReport());
      console.log("[WEEKLY REPORT]", key, out.filter(x => x.ok).length + "/" + out.length + " sent");
    } catch (e) { console.error("weekly report failed:", e.message); }
  }
  setInterval(checkSchedule, 60000).unref();
  setTimeout(checkSchedule, 30000).unref();

  return { _test: { slotKey, checkSchedule, buildReport, getHealth } };
};
module.exports.slotKey = slotKey;