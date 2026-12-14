// PLUgranja · API (Netlify Functions v2 + Netlify Blobs)
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

export const config = { path: "/api" };

/* ---------- constants ---------- */
const ROLES = ["admin", "enginyer", "vetlog", "vet", "granger"];
const MODS = ["destete", "escorxador", "gastos", "hidrolisi", "aigua", "granges"];
const FUNCS = ["destete", "escorxador", "gastos", "hidrolisi", "aigua"];
const FLAGS = ["validar", "retornar", "exportar", "tancaExport", "gestHidro", "validarGastos", "veu"];
const CATS = ["electricitat", "lampisteria", "recanvis", "gasoil", "pellet", "pinso", "veterinari", "neteja", "manteniment", "transport", "altres"];
const DEF_PERMS = {
  admin:    { destete: 2, escorxador: 2, gastos: 2, hidrolisi: 2, aigua: 2, granges: 2, validar: true,  retornar: true,  exportar: true,  tancaExport: true,  gestHidro: true, validarGastos: true, veu: true },
  enginyer: { destete: 1, escorxador: 1, gastos: 2, hidrolisi: 2, aigua: 2, granges: 2, validar: false, retornar: false, exportar: true,  tancaExport: false, gestHidro: true, validarGastos: true, veu: false },
  vetlog:   { destete: 2, escorxador: 2, gastos: 1, hidrolisi: 1, aigua: 0, granges: 1, validar: true,  retornar: true,  exportar: true,  tancaExport: true,  gestHidro: false, validarGastos: false, veu: false },
  vet:      { destete: 2, escorxador: 2, gastos: 0, hidrolisi: 1, aigua: 0, granges: 1, validar: true,  retornar: false, exportar: true,  tancaExport: false, gestHidro: false, validarGastos: false, veu: false },
  granger:  { destete: 2, escorxador: 2, gastos: 2, hidrolisi: 2, aigua: 2, granges: 0, validar: false, retornar: false, exportar: false, tancaExport: false, gestHidro: false, validarGastos: false, veu: true },
};

/* ---------- helpers ---------- */
class HttpErr extends Error { constructor(code, status = 400) { super(code); this.status = status; } }
const fail = (code, status) => { throw new HttpErr(code, status); };
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString("hex");
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const SECRET = () => process.env.APP_SECRET || "plugranja-dev-secret-CANVIA-HO";
const b64u = (s) => Buffer.from(s).toString("base64url");
const hmac = (s) => crypto.createHmac("sha256", SECRET()).update(s).digest("base64url");
const hashPin = (pin, salt) => crypto.createHash("sha256").update(salt + ":" + pin).digest("hex");
const num = (v) => { if (v === "" || v === null || v === undefined) return null; const n = Number(v); if (!isFinite(n) || n < 0) fail("bad_number"); return n; };
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);

function signTok(o) { const p = b64u(JSON.stringify(o)); return p + "." + hmac(p); }
function readTok(t) {
  if (!t || !t.includes(".")) return null;
  const [p, s] = t.split(".");
  const a = Buffer.from(hmac(p)), b = Buffer.from(s);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const o = JSON.parse(Buffer.from(p, "base64url").toString());
  return o.exp > Date.now() ? o : null;
}

function madridNow() { const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date()); const g = (t) => +p.find((x) => x.type === t).value; return { y: g("year"), m: g("month"), d: g("day") }; }
function recalcDest(ex) { // destetats = suma de lots; carregats = suma d'apunts (o, en registres antics, dels lots)
  const sm = (a, k) => { const v = a.map((x) => x[k]).filter((x) => x != null); return v.length ? v.reduce((p, q) => p + q, 0) : null; };
  ex.dest = sm(ex.lines || [], "dest");
  if (!(ex.carrecs && ex.carrecs.length) && (ex.lines || []).some((l) => l.carr != null)) ex.carr = sm(ex.lines, "carr");
}
function weeksInYear(y) { const d = new Date(Date.UTC(y, 11, 28)); return isoWeek(d).w; }
function isoWeek(d) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const day = x.getUTCDay() || 7; x.setUTCDate(x.getUTCDate() + 4 - day); const y = x.getUTCFullYear(); return { y, w: Math.ceil(((x - new Date(Date.UTC(y, 0, 1))) / 864e5 + 1) / 7) }; }
const nextWeek = (y, w) => (w >= weeksInYear(y) ? { y: y + 1, w: 1 } : { y, w: w + 1 });

/* ---------- storage ---------- */
const st = () => globalThis.__PLUG_STORE || getStore({ name: "plugranja", consistency: "strong" });
const DEFAULTS = { users: [], farms: [], perms: DEF_PERMS, destete: [], escorxador: [], gastos: [], hidrolisi: [], aigua: [], locks: {} };
async function read(k) { const r = await st().getWithMetadata(k, { type: "json" }); return r && r.data != null ? r : { data: structuredClone(DEFAULTS[k]), etag: null }; }
async function get(k) { return (await read(k)).data; }
async function update(k, fn) {
  for (let i = 0; i < 6; i++) {
    const { data, etag } = await read(k);
    const out = await fn(data);
    const w = await st().setJSON(k, data, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
    if (!w || w.modified !== false) return out;
    await new Promise((r) => setTimeout(r, 60 * (i + 1)));
  }
  fail("conflict", 409);
}

/* ---------- permissions ---------- */
function permsFor(perms, role) {
  if (role === "admin") return structuredClone(DEF_PERMS.admin);
  return { ...DEF_PERMS[role], ...(perms[role] || {}) };
}
const farmScope = (u, farms) => (u.farms && u.farms.length ? farms.filter((f) => u.farms.includes(f.id)) : u.role === "granger" ? [] : farms);
const publicUser = (u) => ({ id: u.id, login: u.login, name: u.name, role: u.role, farms: u.farms || [] });

async function ensureAdmin() {
  const users = await get("users");
  if (users.length) return;
  await update("users", (us) => {
    if (us.length) return;
    const salt = crypto.randomBytes(8).toString("hex");
    us.push({ id: "u_admin", login: "admin", name: "Administrador", role: "admin", farms: [], salt, pin: hashPin("1234", salt) });
  });
}

/* ---------- Anthropic ---------- */
async function askClaude(b64, prompt, maxTokens = 600) {
  return askClaudeContent([{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } }, { type: "text", text: prompt }], maxTokens);
}
async function askClaudeContent(content, maxTokens) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) fail("no_ai_key", 500);
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || "claude-haiku-5-5",
      max_tokens: maxTokens,
      messages: [{ role: "user", content }],
    }),
  });
  if (!r.ok) fail("ai_error_" + r.status, 502);
  const d = await r.json();
  const txt = (d.content || []).map((c) => c.text || "").join("");
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) fail("ai_parse", 502);
  return JSON.parse(m[0]);
}
const toNum = (v) => (typeof v === "number" ? v : v ? Number(String(v).replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".")) || null : null);
const normTxt = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\b(s\.?\s?l\.?\s?u?|s\.?\s?a\.?\s?u?|s\.?\s?c\.?\s?c\.?\s?l?)\.?$/g, "").replace(/[^a-z0-9]/g, "");
const normNum = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^0+(?=\d)/, "");
function isDupGasto(a, b) { return normNum(a.albara) && normNum(a.albara) === normNum(b.albara) && a.data === b.data && normTxt(a.empresa) === normTxt(b.empresa); }
function cleanCorners(c, w, h) {
  if (!Array.isArray(c) || c.length !== 4 || !w || !h) return null;
  const pts = c.map((p) => (Array.isArray(p) ? p : [p && p.x, p && p.y]).map(Number));
  if (pts.some((p) => p.length !== 2 || p.some((v) => !isFinite(v)))) return null;
  return pts.map(([x, y]) => [Math.max(0, Math.min(w, x)), Math.max(0, Math.min(h, y))]);
}
async function analyzeAlbara(b64, w, h) {
  const prompt = `Ets un assistent que llegeix albarans i factures d'una empresa ramadera porcina a Catalunya/Espanya.
La imatge fa ${w || "?"}×${h || "?"} píxels (amplada×alçada).
Llegeix el document i retorna NOMÉS un objecte JSON (sense cap text més) amb aquestes claus:
{"empresa": nom del proveïdor que emet l'albarà,
 "albara": número d'albarà o factura (string),
 "data": data del document en format YYYY-MM-DD o null,
 "import": import TOTAL del document (número amb punt decimal, IVA inclòs si apareix; null si no n'hi ha),
 "categoria": una d'aquestes: ${CATS.join(", ")},
 "concepte": resum molt breu del que s'ha subministrat o fet (màx 12 paraules, en català),
 "corners": les 4 cantonades del full de paper dins la imatge, en píxels, en aquest ordre: superior-esquerra, superior-dreta, inferior-dreta, inferior-esquerra, com [[x,y],[x,y],[x,y],[x,y]]; null si el full ja ocupa tota la imatge o no es veuen les vores}
Guia categories: hores o treballs d'electricista → electricitat; fontaneria/aigua → lampisteria; peces o recanvis → recanvis; gasoil/gasoli/combustible → gasoil; pellet/biomassa → pellet; pinso/alimentació animal → pinso; medicaments/vacunes/serveis veterinaris → veterinari; desinfectants/neteja → neteja; reparacions generals/obres → manteniment; transport de mercaderies o animals → transport; si no és clar → altres.
Si un camp no es pot llegir, posa null.`;
  const o = await askClaude(b64, prompt, 700);
  return {
    empresa: str(o.empresa), albara: str(o.albara, 60), data: /^\d{4}-\d{2}-\d{2}$/.test(o.data || "") ? o.data : "",
    import: toNum(o.import), categoria: CATS.includes(o.categoria) ? o.categoria : "altres", concepte: str(o.concepte, 120),
    corners: cleanCorners(o.corners, w, h),
  };
}
async function readMeter(b64) {
  const o = await askClaude(b64, `La imatge és la foto d'un comptador d'aigua.
Llegeix la xifra del totalitzador principal en metres cúbics (m³): normalment són els dígits negres sobre fons blanc. Si hi ha dígits vermells (litres o decimals), posa'ls com a decimals només si es llegeixen amb claredat.
Retorna NOMÉS un objecte JSON: {"lectura": número amb punt decimal, o null si no es pot llegir}`, 100);
  const v = typeof o.lectura === "number" ? o.lectura : o.lectura != null ? Number(String(o.lectura).replace(/\s/g, "").replace(",", ".")) : NaN;
  return { lectura: isFinite(v) && v >= 0 ? v : null };
}

/* ---------- handler ---------- */
export default async (req) => {
  try {
    if (req.method !== "POST") return json({ error: "method" }, 405);
    const body = await req.json().catch(() => ({}));
    const { action } = body;
    await ensureAdmin();

    /* login (no auth) */
    if (action === "login") {
      const login = str(body.login).toLowerCase(), pin = str(body.pin, 20);
      const users = await get("users");
      const u = users.find((x) => x.login === login);
      const locks = await get("locks");
      const lk = locks[login];
      if (lk && lk.until > Date.now()) fail("locked_out", 429);
      if (!u || u.pin !== hashPin(pin, u.salt)) {
        await update("locks", (L) => { const now = Date.now(); const c = L[login] && L[login].t > now - 15 * 6e4 ? L[login] : { n: 0, t: now }; c.n++; c.until = c.n >= 5 ? Date.now() + 10 * 6e4 : 0; L[login] = c; });
        fail("bad_login", 401);
      }
      if (lk) await update("locks", (L) => { delete L[login]; });
      return json({ token: signTok({ uid: u.id, exp: Date.now() + 30 * 864e5 }) });
    }

    /* auth */
    const tk = readTok((req.headers.get("authorization") || "").replace(/^Bearer /, ""));
    if (!tk) fail("auth", 401);
    const users = await get("users");
    const me = users.find((u) => u.id === tk.uid);
    if (!me) fail("auth", 401);
    const allPerms = await get("perms");
    const P = permsFor(allPerms, me.role);
    const farmsAll = await get("farms");
    const myFarms = farmScope(me, farmsAll);
    const myFarmIds = new Set(myFarms.map((f) => f.id));
    const need = (mod, lvl) => { if ((P[mod] || 0) < lvl) fail("forbidden", 403); };
    const needFlag = (f) => { if (!P[f]) fail("forbidden", 403); };
    const funcOn = (f, mod) => !!f && (!f.funcs || f.funcs[mod] !== false);
    const farmOk = (mod, id) => myFarmIds.has(id) && funcOn(farmsAll.find((x) => x.id === id), mod);
    const nowM = madridNow();
    const needFarm = (id, mod) => { if (!farmOk(mod, id)) fail("forbidden_farm", 403); };
    const isAdmin = me.role === "admin";
    const stamp = () => ({ by: me.id, byName: me.name, at: Date.now() });

    const IDEMP = ["destete.save", "destete.line.save", "destete.baixa.add", "destete.carrega.add", "escorxador.save", "hidrolisi.step", "aigua.save"];
    const opId = IDEMP.includes(action) && /^[a-z0-9_-]{8,60}$/i.test(String(body.opId || "")) ? "op/" + me.id + "/" + body.opId : null;
    if (opId) { const prev = await st().get(opId, { type: "json" }).catch(() => null); if (prev) return json(prev); }
    const UP = !!body.upsert;
    const act = async () => {
    switch (action) {
      /* ---- session ---- */
      case "boot": {
        const out = { me: publicUser(me), perms: P, farms: myFarms, ym: nowM, cats: CATS, names: Object.fromEntries(users.map((u) => [u.id, u.name])) };
        if (isAdmin) { out.users = users.map(publicUser); out.allPerms = Object.fromEntries(ROLES.map((r) => [r, permsFor(allPerms, r)])); out.allFarms = farmsAll; }
        if ((P.granges || 0) >= 1) out.allFarms = farmsAll;
        out.aiguaPend = [];
        if ((P.aigua || 0) >= 2) {
          const rd = await get("aigua");
          for (const f of myFarms) if (funcOn(f, "aigua")) for (const m of f.meters || [])
            if (!rd.some((r) => r.farm === f.id && r.meter === m.id && r.year === nowM.y && r.month === nowM.m)) out.aiguaPend.push({ farm: f.id, meter: m.id });
        }
        return json(out);
      }
      case "list": {
        const col = body.col;
        if (!FUNCS.includes(col)) fail("bad_col");
        need(col, 1);
        let rows = (await get(col)).filter((r) => farmOk(col, r.farm));
        if (col === "gastos") rows = rows.map(({ ...r }) => r);
        return json({ rows });
      }

      /* ---- DESLLETAMENT ---- */
      case "destete.save": {
        need("destete", 2);
        const r = body.rec || {};
        needFarm(r.farm, "destete");
        const v = { farm: r.farm, year: +r.year, week: +r.week, dest: num(r.dest) };
        const carrIn = num(r.carr);
        if (!v.year || !(v.week >= 1 && v.week <= 53) || (v.dest === null && carrIn === null)) fail("fill");
        const res = await update("destete", (rows) => {
          let ex = r.id ? rows.find((x) => x.id === r.id) : null;
          if (r.id && !ex) fail("not_found", 404);
          if (!ex && UP) ex = rows.find((x) => x.farm === v.farm && x.year === v.year && x.week === v.week) || null;
          if (ex && ex.locked) fail("locked");
          if (ex && !farmOk("destete", ex.farm)) fail("forbidden_farm", 403);
          const dup = rows.find((x) => x.farm === v.farm && x.year === v.year && x.week === v.week && x.id !== (ex ? ex.id : r.id));
          if (dup) fail(dup.locked ? "locked_dup" : "dup");
          if (ex && ex.lines && ex.lines.length) fail("has_lines");
          if (carrIn !== null && !(ex && ex.carrecs && ex.carrecs.length)) v.carr = carrIn; // només registres antics
          if (v.dest === null && ex) delete v.dest;
          if (ex) { Object.assign(ex, v, { upd: stamp() }); return ex; }
          const n = { id: uid(), carr: 0, carrecs: [], ...v, baix: 0, baixes: [], locked: false, created: stamp() }; rows.push(n); return n;
        });
        return json({ rec: res });
      }
      case "destete.line.save": {
        need("destete", 2);
        const r = body.rec || {}, L = r.line || {};
        const res = await update("destete", (rows) => {
          let ex = r.id ? rows.find((x) => x.id === r.id) : rows.find((x) => x.farm === r.farm && x.year === +r.year && x.week === +r.week);
          if (r.id && !ex) fail("not_found", 404);
          const farmId = ex ? ex.farm : r.farm; needFarm(farmId, "destete");
          const f = farmsAll.find((x) => x.id === farmId); const cfg = f.destCfg || {};
          const lot = cfg.lot ? str(L.lot, 30) : "", sala = cfg.sala ? str(L.sala, 60) : "";
          if (cfg.lot && !lot) fail("fill");
          if (cfg.sala && !(f.sales || []).some((x) => x.id === sala)) fail("fill");
          const dest = num(L.dest), carr = num(L.carr); if (dest === null) fail("fill");
          if (!ex) { const y = +r.year, w = +r.week; if (!y || !(w >= 1 && w <= 53)) fail("fill");
            ex = { id: uid(), farm: farmId, year: y, week: w, dest: null, carr: null, baix: 0, baixes: [], lines: [], locked: false, created: stamp() }; rows.push(ex); }
          if (ex.locked) fail("locked");
          ex.lines ||= [];
          if (!L.id && UP) { const m = ex.lines.find((x) => x.lot === lot && x.sala === sala); if (m) L.id = m.id; }
          if (ex.lines.some((x) => x.id !== L.id && x.lot === lot && x.sala === sala)) fail("dup_line");
          const ln = L.id ? ex.lines.find((x) => x.id === L.id) : null;
          if (L.id && !ln) fail("not_found", 404);
          if (ln) Object.assign(ln, { lot, sala, dest, upd: stamp() }, carr !== null ? { carr } : {}); else ex.lines.push({ id: uid(), lot, sala, dest, ...stamp() });
          recalcDest(ex); ex.upd = stamp();
          return ex;
        });
        return json({ rec: res });
      }
      case "destete.line.del": {
        need("destete", 2);
        const res = await update("destete", (rows) => {
          const ex = rows.find((x) => x.id === body.id); if (!ex) fail("not_found", 404);
          if (!farmOk("destete", ex.farm)) fail("forbidden_farm", 403);
          if (ex.locked) fail("locked");
          const i = (ex.lines || []).findIndex((x) => x.id === body.lid); if (i < 0) fail("not_found", 404);
          ex.lines.splice(i, 1);
          recalcDest(ex); ex.upd = stamp();
          return ex;
        });
        return json({ rec: res });
      }
      case "destete.baixa.add":
      case "destete.carrega.add": {
        need("destete", 2);
        const K = action === "destete.baixa.add" ? "baixes" : "carrecs", TOT = K === "baixes" ? "baix" : "carr";
        const r = body.rec || {};
        const n = num(r.n); if (!n || n < 1 || n > 10000 || !Number.isInteger(n)) fail("bad_number");
        const when = /^\d{4}-\d{2}-\d{2}$/.test(r.data || "") ? r.data : new Date().toISOString().slice(0, 10);
        const res = await update("destete", (rows) => {
          let ex = r.id ? rows.find((x) => x.id === r.id) : rows.find((x) => x.farm === r.farm && x.year === +r.year && x.week === +r.week);
          if (r.id && !ex) fail("not_found", 404);
          if (!ex) {
            needFarm(r.farm, "destete");
            const y = +r.year, w = +r.week; if (!y || !(w >= 1 && w <= 53)) fail("fill");
            ex = { id: uid(), farm: r.farm, year: y, week: w, dest: null, carr: 0, carrecs: [], baix: 0, baixes: [], locked: false, created: stamp() }; rows.push(ex);
          }
          if (!farmOk("destete", ex.farm)) fail("forbidden_farm", 403);
          if (ex.locked) fail("locked");
          if (!ex[K] || !ex[K].length) ex[K] = ex[TOT] ? [{ id: uid(), n: ex[TOT], data: "", motiu: "", by: "", byName: "" }] : []; // total antic
          ex[K].push({ id: uid(), n, data: when, motiu: K === "baixes" ? str(r.motiu, 60) : "", lot: str(r.lot, 30), sala: str(r.sala, 60), ...stamp() });
          ex[TOT] = ex[K].reduce((a, b) => a + b.n, 0); ex.upd = stamp();
          return ex;
        });
        return json({ rec: res });
      }
      case "destete.baixa.del":
      case "destete.carrega.del": {
        need("destete", 2);
        const K = action === "destete.baixa.del" ? "baixes" : "carrecs", TOT = K === "baixes" ? "baix" : "carr";
        const res = await update("destete", (rows) => {
          const ex = rows.find((x) => x.id === body.id); if (!ex) fail("not_found", 404);
          if (!farmOk("destete", ex.farm)) fail("forbidden_farm", 403);
          if (ex.locked) fail("locked");
          const i = (ex[K] || []).findIndex((b) => b.id === body.bid); if (i < 0) fail("not_found", 404);
          ex[K].splice(i, 1); ex[TOT] = ex[K].reduce((a, b) => a + b.n, 0); ex.upd = stamp();
          return ex;
        });
        return json({ rec: res });
      }
      case "destete.lock": {
        need("destete", 1); needFlag("validar");
        const res = await update("destete", (rows) => {
          const ex = rows.find((x) => x.id === body.id); if (!ex) fail("not_found", 404); needFarm(ex.farm, "destete");
          ex.locked = !!body.locked; ex.lock = ex.locked ? stamp() : null; if (!ex.locked) ex.unlock = stamp(); return ex;
        });
        return json({ rec: res });
      }
      case "destete.delete": {
        need("destete", 2);
        await update("destete", (rows) => { const i = rows.findIndex((x) => x.id === body.id); if (i < 0) fail("not_found", 404); if (rows[i].locked) fail("locked"); needFarm(rows[i].farm, "destete"); rows.splice(i, 1); });
        return json({ ok: true });
      }

      /* ---- ESCORXADOR ---- */
      case "escorxador.save": {
        need("escorxador", 2);
        const r = body.rec || {};
        if (!r.id) needFarm(r.farm, "escorxador");
        const fem = num(r.fem), masc = num(r.masc);
        const res = await update("escorxador", (rows) => {
          let ex = r.id ? rows.find((x) => x.id === r.id) : null;
          if (r.id && !ex) fail("not_found", 404);
          if (ex && ex.exported) fail("exported");
          if (ex && ex.validated && me.role === "granger") fail("locked");
          if (ex && !farmOk("escorxador", ex.farm)) fail("forbidden_farm", 403);
          if (!ex && UP) { ex = rows.find((x) => x.farm === r.farm && x.year === +r.year && x.week === +r.week) || null; if (ex && ex.exported) fail("exported"); if (ex && ex.validated && me.role === "granger") fail("locked"); }
          if (!ex) {
            if (rows.some((x) => x.farm === r.farm && !x.validated && !x.exported)) fail("dup_open");
            const y = +r.year, w = +r.week; if (!y || !(w >= 1 && w <= 53)) fail("fill");
            if (rows.some((x) => x.farm === r.farm && x.year === y && x.week === w)) fail("dup");
            ex = { id: uid(), farm: r.farm, year: y, week: w, validated: false, created: stamp() }; rows.push(ex);
          }
          ex.fem = fem; ex.masc = masc; ex.upd = stamp(); return ex;
        });
        return json({ rec: res });
      }
      case "escorxador.validate": {
        need("escorxador", 1); needFlag("validar");
        const res = await update("escorxador", (rows) => {
          const ex = rows.find((x) => x.id === body.id); if (!ex) fail("not_found", 404); needFarm(ex.farm, "escorxador");
          if (ex.validated || ex.exported) fail("locked");
          if (ex.fem === null || ex.fem === undefined || ex.masc === null || ex.masc === undefined) fail("fill");
          ex.validated = true; ex.val = stamp();
          const nw = nextWeek(ex.year, ex.week);
          if (!rows.some((x) => x.farm === ex.farm && x.year === nw.y && x.week === nw.w))
            rows.push({ id: uid(), farm: ex.farm, year: nw.y, week: nw.w, fem: null, masc: null, validated: false, created: { ...stamp(), auto: true } });
          return ex;
        });
        return json({ rec: res });
      }
      case "escorxador.return": {
        need("escorxador", 1); needFlag("retornar");
        const motiu = str(body.motiu, 300);
        const res = await update("escorxador", (rows) => {
          const ex = rows.find((x) => x.id === body.id); if (!ex) fail("not_found", 404); needFarm(ex.farm, "escorxador");
          if (!ex.validated && !ex.exported) fail("not_validated");
          if (rows.some((x) => x !== ex && x.farm === ex.farm && !x.validated && !x.exported && (x.fem != null || x.masc != null))) fail("dup_open");
          ex.exported = null;
          // treu el registre obert automàtic i buit de la setmana següent
          const nw = nextWeek(ex.year, ex.week);
          const i = rows.findIndex((x) => x.farm === ex.farm && x.year === nw.y && x.week === nw.w && !x.validated && x.created?.auto && x.fem == null && x.masc == null);
          if (i >= 0) rows.splice(i, 1);
          ex.validated = false; ex.val = null; (ex.returns ||= []).push({ ...stamp(), motiu });
          return ex;
        });
        return json({ rec: res });
      }

      case "escorxador.export": {
        need("escorxador", 1); needFlag("tancaExport");
        const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
        let n = 0;
        await update("escorxador", (rows) => {
          const s0 = stamp();
          rows.filter((x) => ids.has(x.id) && !x.exported && x.fem != null && x.masc != null && farmOk("escorxador", x.farm)).forEach((x) => {
            x.exported = s0; n++;
            if (!x.validated) { // setmana tancada sense validar: s'obre la següent
              const nw = nextWeek(x.year, x.week);
              if (!rows.some((y) => y.farm === x.farm && y.year === nw.y && y.week === nw.w))
                rows.push({ id: uid(), farm: x.farm, year: nw.y, week: nw.w, fem: null, masc: null, validated: false, created: { ...s0, auto: true } });
            }
          });
        });
        return json({ n });
      }

      /* ---- DESPESES ---- */
      case "gastos.upload":
      case "photo.upload": {
        const mod = action === "gastos.upload" ? "gastos" : body.mod;
        if (!["gastos", "aigua"].includes(mod)) fail("bad_col");
        need(mod, 2);
        const b64 = String(body.image || "");
        if (b64.length < 100 || b64.length > 5_500_000) fail("bad_image");
        let id = uid();
        if (body.replace) { // només es pot substituir una foto encara no desada en cap registre
          id = str(body.replace, 60);
          const used = (await get("gastos")).some((x) => x.photo === id) || (await get("aigua")).some((x) => x.photo === id);
          if (used || !(await st().get("photo/" + id, { type: "arrayBuffer" }))) fail("forbidden", 403);
        }
        await st().set("photo/" + id, Buffer.from(b64, "base64"));
        return json({ photoId: id });
      }
      case "photo.discard": {
        const id = str(body.id, 60);
        if (!((P.gastos || 0) >= 2 || (P.aigua || 0) >= 2)) fail("forbidden", 403);
        const used = (await get("gastos")).some((x) => x.photo === id) || (await get("aigua")).some((x) => x.photo === id);
        if (!used) await st().delete("photo/" + id).catch(() => {});
        return json({ ok: true });
      }
      case "gastos.analyze": {
        need("gastos", 2);
        const buf = await st().get("photo/" + str(body.photoId, 60), { type: "arrayBuffer" });
        if (!buf) fail("not_found", 404);
        return json({ fields: await analyzeAlbara(Buffer.from(buf).toString("base64"), +body.w || 0, +body.h || 0) });
      }
      case "aigua.analyze": {
        need("aigua", 2);
        const buf = await st().get("photo/" + str(body.photoId, 60), { type: "arrayBuffer" });
        if (!buf) fail("not_found", 404);
        return json(await readMeter(Buffer.from(buf).toString("base64")));
      }
      case "aigua.photo": {
        need("aigua", 1);
        const a = (await get("aigua")).find((x) => x.id === body.id);
        if (!a || !farmOk("aigua", a.farm) || !a.photo) fail("not_found", 404);
        const buf = await st().get("photo/" + a.photo, { type: "arrayBuffer" });
        if (!buf) fail("not_found", 404);
        return json({ image: Buffer.from(buf).toString("base64") });
      }
      case "gastos.photo": {
        need("gastos", 1);
        const g = (await get("gastos")).find((x) => x.id === body.id);
        if (!g || !farmOk("gastos", g.farm) || !g.photo) fail("not_found", 404);
        const buf = await st().get("photo/" + g.photo, { type: "arrayBuffer" });
        if (!buf) fail("not_found", 404);
        return json({ image: Buffer.from(buf).toString("base64") });
      }
      case "gastos.save": {
        need("gastos", 2);
        const r = body.rec || {};
        needFarm(r.farm, "gastos");
        const v = { farm: r.farm, empresa: str(r.empresa), albara: str(r.albara, 60), data: /^\d{4}-\d{2}-\d{2}$/.test(r.data || "") ? r.data : "", import: num(r.import), categoria: CATS.includes(r.categoria) ? r.categoria : "altres", concepte: str(r.concepte, 200) };
        if (!v.empresa || v.import === null) fail("fill");
        const res = await update("gastos", (rows) => {
          const ex = r.id ? rows.find((x) => x.id === r.id) : null;
          if (r.id && !ex) fail("not_found", 404);
          if (P.validarGastos && r.factura !== undefined) v.factura = str(r.factura, 60);
          const owner = ex ? ex.created.by : me.id;
          const dup = rows.find((x) => x.id !== (ex && ex.id) && x.created.by === owner && isDupGasto(x, v));
          if (dup) throw Object.assign(new HttpErr("dup_albara", 409), { extra: { dup: { id: dup.id, empresa: dup.empresa, albara: dup.albara, data: dup.data, import: dup.import, farm: dup.farm } } });
          if (ex) { if (!farmOk("gastos", ex.farm)) fail("forbidden_farm", 403); if (me.role === "granger" && ex.created.by !== me.id) fail("forbidden", 403); if (ex.validated && !P.validarGastos) fail("locked"); Object.assign(ex, v, { upd: stamp() }); return ex; }
          const n = { id: uid(), ...v, validated: null, photo: str(r.photo, 60) || null, ai: r.ai || null, created: stamp() }; rows.push(n); return n;
        });
        return json({ rec: res });
      }
      case "gastos.delete": {
        need("gastos", 2);
        let photo = null;
        await update("gastos", (rows) => { const i = rows.findIndex((x) => x.id === body.id); if (i < 0) fail("not_found", 404); needFarm(rows[i].farm, "gastos"); if (me.role === "granger" && rows[i].created.by !== me.id) fail("forbidden", 403); if (rows[i].validated) fail("locked"); photo = rows[i].photo; rows.splice(i, 1); });
        if (photo) await st().delete("photo/" + photo).catch(() => {});
        return json({ ok: true });
      }

      case "gastos.validate":
      case "gastos.factura": {
        need("gastos", 1); needFlag("validarGastos");
        const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
        const fac = str(body.factura, 60);
        let n = 0;
        await update("gastos", (rows) => { const s0 = stamp(); rows.forEach((x) => { if (!ids.has(x.id) || !farmOk("gastos", x.farm)) return; n++;
          if (action === "gastos.validate") x.validated = body.validated ? s0 : null; else { x.factura = fac; x.upd = s0; } }); });
        return json({ n });
      }

      /* ---- VEU: passa el que ha dit el granger a accions ---- */
      case "voice.parse": {
        needFlag("veu");
        const text = str(body.text, 600);
        if (!text) fail("fill");
        const c = body.ctx || {};
        const L = (a) => (Array.isArray(a) ? a.map((x) => str(x, 40)).filter(Boolean).slice(0, 40) : []);
        const prompt = `Ets l'assistent de veu d'una app de granges de porcs (PLUgranja). Un granger ha dit (dictat per veu, pot tenir errors de transcripció; pot parlar en català o castellà):
"""${text}"""
${Array.isArray(body.alts) && body.alts.length ? `Altres transcripcions possibles del reconeixement de veu (fes-les servir si la principal no té sentit): ${body.alts.slice(0, 4).map((x) => '"' + str(x, 200) + '"').join(", ")}\n` : ""}Errors habituals del reconeixement: "vaixes/baixos/bajas" = baixes; "carregat/càrrega/cargados/carregats" = carregats; "deslletats/destetados/destetats" = destetats; "sales/sala/salas" amb número = la sala; números poden venir en lletres o separats ("cent vint" = 120, "dos-cents" = 200).
Avui és ${str(c.today, 10)} (setmana ${+c.week || "?"}). Granja: ${str(c.farm, 80)}.
Funcions disponibles en aquesta pantalla: ${L(c.funcs).join(", ") || "destete"}.
Sales de la granja: ${L(c.sales).join(", ") || "(cap)"}. Lots d'aquesta setmana: ${L(c.lots).join(", ") || "(cap)"}. Contenidors d'hidròlisi: ${L(c.conts).join(", ") || "(cap)"}.
Causes de baixa possibles: aixafat, diarrea, resp (respiratori), debil (dèbil/petit), altres.
Converteix-ho en accions. Retorna NOMÉS JSON: {"actions":[...], "dubte": text curt en ${c.lang === "es" ? "castellà" : "català"} si no s'entén o falta alguna dada, si no null}
Tipus d'acció:
- {"type":"baixa","n":enter,"motiu":causa o null,"lot":lot o null,"sala":nom exacte de la sala o null,"data":"YYYY-MM-DD"}  (morts, baixes)
- {"type":"carrega","n":enter,"lot":..,"sala":..,"data":"YYYY-MM-DD"}  (animals carregats, sortides, camió)
- {"type":"destetats","n":enter,"lot":..,"sala":..}  (animals deslletats/destetats entrats)
- {"type":"escorxador","fem":enter o null,"masc":enter o null}  (femelles/mascles per a escorxador)
- {"type":"hidrolisi","cont":codi exacte del contenidor,"step":"ini"|"tanc"|"buid" o null,"pes":número kg o null}  (ini = començar a omplir, tanc = tancat, buid = buidat/retirat)
Regles: els números en lletres converteix-los a xifres ("cent vint" = 120). "ahir" = dia anterior a avui. Si no es diu el dia, posa avui. Fes correspondre sales i contenidors amb els noms de les llistes (p. ex. "sala dos" = "Sala 2"). No t'inventis quantitats.`;
        const o = await askClaudeContent([{ type: "text", text: prompt }], 700);
        const acts = (Array.isArray(o.actions) ? o.actions : []).slice(0, 10).filter((a) => a && ["baixa", "carrega", "destetats", "escorxador", "hidrolisi"].includes(a.type));
        return json({ actions: acts, dubte: o.dubte ? str(o.dubte, 300) : null });
      }

      /* ---- HIDRÒLISI ---- */
      case "hidrolisi.step": {
        need("hidrolisi", 2);
        const { farm, cont } = body;
        needFarm(farm, "hidrolisi");
        const f = farmsAll.find((x) => x.id === farm);
        if (!f || !(f.conts || []).some((c) => c.id === cont)) fail("not_found", 404);
        const when = new Date(body.when); if (isNaN(when)) fail("bad_date");
        const at = when.toISOString(); const pes = body.pes;
        const res = await update("hidrolisi", (rows) => {
          const cyc = rows.filter((x) => x.farm === farm && x.cont === cont).sort((a, b) => (a.ini < b.ini ? 1 : -1))[0];
          const step = !cyc || cyc.buid ? "ini" : !cyc.tanc ? "tanc" : "buid";
          if (body.step !== step) fail("wrong_step", 409);
          if (step === "ini") { const n = { id: uid(), farm, cont, ini: at, tanc: null, buid: null, pes: null, log: { ini: stamp() } }; rows.push(n); return n; }
          if (step === "tanc") { cyc.tanc = at; cyc.log.tanc = stamp(); return cyc; }
          const p = num(pes); if (p === null) fail("fill");
          cyc.buid = at; cyc.pes = p; cyc.log.buid = stamp(); return cyc;
        });
        return json({ rec: res });
      }
      case "hidrolisi.save": {
        need("hidrolisi", 2); needFlag("gestHidro");
        const r = body.rec || {};
        needFarm(r.farm, "hidrolisi");
        const d = (x) => { if (!x) return null; const t = new Date(x); if (isNaN(t)) fail("bad_date"); return t.toISOString(); };
        const v = { farm: r.farm, cont: str(r.cont, 60), ini: d(r.ini), tanc: d(r.tanc), buid: d(r.buid), pes: num(r.pes) };
        if (!v.ini) fail("fill");
        if ((v.tanc && v.tanc < v.ini) || (v.buid && (!v.tanc || v.buid < v.tanc))) fail("bad_order");
        const res = await update("hidrolisi", (rows) => {
          const ex = r.id ? rows.find((x) => x.id === r.id) : null;
          if (r.id && !ex) fail("not_found", 404);
          if (ex) { Object.assign(ex, v, { upd: stamp() }); return ex; }
          const n = { id: uid(), ...v, log: { manual: stamp() } }; rows.push(n); return n;
        });
        return json({ rec: res });
      }
      case "hidrolisi.delete": {
        need("hidrolisi", 2); needFlag("gestHidro");
        await update("hidrolisi", (rows) => { const i = rows.findIndex((x) => x.id === body.id); if (i < 0) fail("not_found", 404); needFarm(rows[i].farm, "hidrolisi"); rows.splice(i, 1); });
        return json({ ok: true });
      }

      /* ---- AIGUA ---- */
      case "aigua.save": {
        need("aigua", 2);
        const r = body.rec || {};
        const res = await update("aigua", (rows) => {
          const ex = r.id ? rows.find((x) => x.id === r.id) : null;
          if (r.id && !ex) fail("not_found", 404);
          const farm = ex ? ex.farm : r.farm; needFarm(farm, "aigua");
          const f = farmsAll.find((x) => x.id === farm);
          const meter = ex ? ex.meter : str(r.meter, 60);
          if (!(f.meters || []).some((m) => m.id === meter)) fail("not_found", 404);
          const year = ex ? ex.year : +r.year || nowM.y, month = ex ? ex.month : +r.month || nowM.m;
          if (!(month >= 1 && month <= 12)) fail("fill");
          if (me.role === "granger" && !(year === nowM.y && month === nowM.m)) fail("past_month");
          const lectura = num(r.lectura); if (lectura === null) fail("fill");
          const data = /^\d{4}-\d{2}-\d{2}$/.test(r.data || "") ? r.data : new Date().toISOString().slice(0, 10);
          if (!ex && UP) { const m = rows.find((x) => x.farm === farm && x.meter === meter && x.year === year && x.month === month); if (m) { Object.assign(m, { lectura, data, obs: str(r.obs, 200) }, str(r.photo, 60) ? { photo: str(r.photo, 60) } : {}, { upd: stamp() }); return m; } }
          if (!ex && rows.some((x) => x.farm === farm && x.meter === meter && x.year === year && x.month === month)) fail("dup");
          const v = { lectura, data, obs: str(r.obs, 200) };
          const photo = str(r.photo, 60);
          if (photo) v.photo = photo;
          if (!ex && !photo) fail("need_photo");
          if (ex) { Object.assign(ex, v, { upd: stamp() }); return ex; }
          const n = { id: uid(), farm, meter, year, month, ...v, created: stamp() }; rows.push(n); return n;
        });
        return json({ rec: res });
      }
      case "aigua.delete": {
        need("aigua", 2);
        if (me.role === "granger") fail("forbidden", 403);
        await update("aigua", (rows) => { const i = rows.findIndex((x) => x.id === body.id); if (i < 0) fail("not_found", 404); needFarm(rows[i].farm, "aigua"); rows.splice(i, 1); });
        return json({ ok: true });
      }

      /* ---- GRANGES ---- */
      case "farms.save": {
        need("granges", 2);
        const r = body.rec || {};
        const list = (a, key) => (Array.isArray(a) ? a : []).map((x) => ({ id: str(x.id, 40) || uid(), [key]: str(x[key], 80) })).filter((x) => x[key]);
        const v = { ref: str(r.ref, 40), name: str(r.name), rega: str(r.rega, 40), marca: str(r.marca, 40), address: str(r.address, 300), own: !!r.own, naus: list(r.naus, "name"), conts: list(r.conts, "code"), meters: list(r.meters, "code"), sales: list(r.sales, "name"), destCfg: { lot: !!(r.destCfg && r.destCfg.lot), sala: !!(r.destCfg && r.destCfg.sala) } };
        if (!v.name) fail("fill");
        const res = await update("farms", (rows) => {
          const ex = r.id ? rows.find((x) => x.id === r.id) : null;
          if (r.id && !ex) fail("not_found", 404);
          if (ex) { Object.assign(ex, v); return ex; }
          const n = { id: uid(), ...v, funcs: Object.fromEntries(FUNCS.map((m) => [m, true])) }; rows.push(n); return n;
        });
        return json({ rec: res });
      }
      case "farms.funcs": {
        if (!isAdmin) fail("forbidden", 403);
        const F = body.funcs || {};
        await update("farms", (rows) => rows.forEach((f) => { if (F[f.id]) f.funcs = Object.fromEntries(FUNCS.map((m) => [m, !!F[f.id][m]])); }));
        return json({ ok: true });
      }
      case "farms.delete": {
        if (!isAdmin) fail("forbidden", 403);
        await update("farms", (rows) => { const i = rows.findIndex((x) => x.id === body.id); if (i >= 0) rows.splice(i, 1); });
        await update("users", (us) => us.forEach((u) => (u.farms = (u.farms || []).filter((f) => f !== body.id))));
        return json({ ok: true });
      }

      /* ---- CONFIGURACIÓ (només admin) ---- */
      case "users.save": {
        if (!isAdmin) fail("forbidden", 403);
        const r = body.rec || {};
        const v = { login: str(r.login, 40).toLowerCase().replace(/\s+/g, ""), name: str(r.name), role: ROLES.includes(r.role) ? r.role : "granger", farms: (r.farms || []).filter((id) => farmsAll.some((f) => f.id === id)) };
        if (!v.login || !v.name) fail("fill");
        const pin = str(r.pin, 20);
        if (pin && !/^\d{4,8}$/.test(pin)) fail("pin_len");
        const res = await update("users", (us) => {
          if (us.some((u) => u.login === v.login && u.id !== r.id)) fail("login_taken");
          const ex = r.id ? us.find((u) => u.id === r.id) : null;
          if (r.id && !ex) fail("not_found", 404);
          if (ex && ex.role === "admin" && v.role !== "admin" && us.filter((u) => u.role === "admin").length < 2) fail("last_admin");
          if (!ex && !pin) fail("pin_len");
          const tgt = ex || { id: uid() };
          Object.assign(tgt, v);
          if (pin) { tgt.salt = crypto.randomBytes(8).toString("hex"); tgt.pin = hashPin(pin, tgt.salt); }
          if (!ex) us.push(tgt);
          return publicUser(tgt);
        });
        return json({ rec: res });
      }
      case "users.delete": {
        if (!isAdmin) fail("forbidden", 403);
        if (body.id === me.id) fail("self");
        await update("users", (us) => { const i = us.findIndex((u) => u.id === body.id); if (i >= 0) us.splice(i, 1); });
        return json({ ok: true });
      }
      case "perms.save": {
        if (!isAdmin) fail("forbidden", 403);
        const p = body.perms || {};
        await update("perms", (cur) => {
          for (const r of ROLES) {
            if (r === "admin") continue;
            cur[r] = {};
            for (const m of MODS) cur[r][m] = [0, 1, 2].includes(+p[r]?.[m]) ? +p[r][m] : DEF_PERMS[r][m];
            for (const f of FLAGS) cur[r][f] = !!p[r]?.[f];
          }
        });
        return json({ ok: true });
      }
      case "pin.change": {
        const pin = str(body.pin, 20);
        if (!/^\d{4,8}$/.test(pin)) fail("pin_len");
        if (me.pin !== hashPin(str(body.old, 20), me.salt)) fail("bad_login", 401);
        await update("users", (us) => { const u = us.find((x) => x.id === me.id); u.salt = crypto.randomBytes(8).toString("hex"); u.pin = hashPin(pin, u.salt); });
        return json({ ok: true });
      }
      default: fail("bad_action");
    }
    };
    const res = await act();
    if (opId && res.status === 200) { try { await st().setJSON(opId, await res.clone().json()); } catch (e) {} }
    return res;
  } catch (e) {
    if (e instanceof HttpErr) return json({ error: e.message, ...(e.extra || {}) }, e.status);
    console.error(e);
    return json({ error: "server" }, 500);
  }
};
