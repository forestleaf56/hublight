// api/intranet.js — two jobs in one file, no npm dependencies:
//
//  1. ONLINE (Vercel): serverless function for privileged admin actions against Supabase,
//     using the SERVICE ROLE key from env vars.
//     Actions: approve_user, reject_user, delete_user, toggle_admin, broadcast, pin_post
//
//  2. LOCAL NETWORK (offline): run `node api/intranet.js` on any computer on the LAN.
//     It becomes a complete Hublight server: serves index.html, accounts, data, uploads and
//     live updates, stored in ./hublight-data. Everyone opens http://<that-computer>:8080.
//     No internet needed. See readme.txt → "LOCAL NETWORK MODE".

const URLBASE = process.env.SUPABASE_URL;
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;

async function sb(path, opts = {}) {
  const res = await fetch(`${URLBASE}${path}`, {
    ...opts,
    headers: {
      apikey: SERVICE,
      Authorization: `Bearer ${SERVICE}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(typeof data === "string" ? data : (data && (data.message || data.msg)) || `HTTP ${res.status}`);
  return data;
}

async function getCaller(token) {
  // Validate the caller's JWT and load their profile.
  const res = await fetch(`${URLBASE}/auth/v1/user`, {
    headers: { apikey: SERVICE, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const user = await res.json();
  if (!user || !user.id) return null;
  const rows = await sb(`/rest/v1/profiles?id=eq.${user.id}&select=id,is_admin,approved,name`);
  return rows && rows[0] ? rows[0] : null;
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  if (!URLBASE || !SERVICE) {
    return res.status(500).json({ error: "Server not configured: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Vercel environment variables." });
  }

  try {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token) return res.status(401).json({ error: "Missing auth token" });

    const caller = await getCaller(token);
    if (!caller) return res.status(401).json({ error: "Invalid session" });
    if (!caller.is_admin) return res.status(403).json({ error: "Admin only" });

    const body = typeof req.body === "object" && req.body ? req.body : JSON.parse(req.body || "{}");
    const { action, user_id, message, post_id, pinned } = body;
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (user_id && !UUID.test(user_id)) throw new Error("Invalid user_id");
    if (post_id && !UUID.test(post_id)) throw new Error("Invalid post_id");

    if (action === "pin_post") {
      if (!post_id) throw new Error("post_id required");
      await sb(`/rest/v1/posts?id=eq.${post_id}`, { method: "PATCH", body: JSON.stringify({ pinned: !!pinned }) });
      return res.json({ ok: true, pinned: !!pinned });
    }

    if (action === "approve_user") {
      if (!user_id) throw new Error("user_id required");
      await sb(`/rest/v1/profiles?id=eq.${user_id}`, { method: "PATCH", body: JSON.stringify({ approved: true }) });
      await sb(`/rest/v1/notifications`, {
        method: "POST",
        body: JSON.stringify({ user_id, actor: caller.id, type: "approved", body: "Your account was approved. Welcome aboard!", link: "#/home" }),
      });
      return res.json({ ok: true });
    }

    if (action === "reject_user" || action === "delete_user") {
      if (!user_id) throw new Error("user_id required");
      if (user_id === caller.id) throw new Error("You can't remove your own admin account.");
      // Deleting the auth user cascades to the profile and all their content.
      const del = await fetch(`${URLBASE}/auth/v1/admin/users/${user_id}`, {
        method: "DELETE",
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` },
      });
      if (!del.ok) throw new Error(`Could not delete user (HTTP ${del.status})`);
      return res.json({ ok: true });
    }

    if (action === "toggle_admin") {
      if (!user_id) throw new Error("user_id required");
      if (user_id === caller.id) throw new Error("You can't change your own admin flag.");
      const rows = await sb(`/rest/v1/profiles?id=eq.${user_id}&select=is_admin`);
      if (!rows[0]) throw new Error("User not found");
      await sb(`/rest/v1/profiles?id=eq.${user_id}`, { method: "PATCH", body: JSON.stringify({ is_admin: !rows[0].is_admin }) });
      return res.json({ ok: true, is_admin: !rows[0].is_admin });
    }

    if (action === "broadcast") {
      if (!message || !message.trim()) throw new Error("message required");
      const members = await sb(`/rest/v1/profiles?approved=eq.true&select=id`);
      const rows = members
        .filter((m) => m.id !== caller.id)
        .map((m) => ({ user_id: m.id, actor: caller.id, type: "announce", body: `📢 ${message.trim()}`, link: "#/home" }));
      if (rows.length) await sb(`/rest/v1/notifications`, { method: "POST", body: JSON.stringify(rows) });
      return res.json({ ok: true, sent: rows.length });
    }

    throw new Error(`Unknown action: ${action}`);
  } catch (err) {
    return res.status(400).json({ error: err.message || String(err) });
  }
};

/* =====================================================================================
   LOCAL NETWORK MODE — `node api/intranet.js [--port 8080]`
   Mirrors the Supabase schema and the row-level security policies from readme.txt,
   so the same index.html behaves identically. Data: ./hublight-data (or HUBLIGHT_DATA).
   ===================================================================================== */
if (require.main === module) startLan();

function startLan() {
  const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), os = require("os");
  const argPort = process.argv.indexOf("--port");
  const PORT = +(argPort > -1 ? process.argv[argPort + 1] : process.env.PORT || 8080);
  const DATA = path.resolve(process.env.HUBLIGHT_DATA || "hublight-data");
  const DB_FILE = path.join(DATA, "db.json"), FILES = path.join(DATA, "files");
  const INDEX = path.join(__dirname, "..", "index.html");
  fs.mkdirSync(FILES, { recursive: true });

  /* ---------------- schema (mirrors readme SQL incl. v2) ---------------- */
  const COLS = {
    profiles: "id,email,name,avatar_url,bio,status,is_admin,approved,created_at,title,birthday",
    posts: "id,author,content,image_url,file_url,file_name,created_at,pinned,edited_at",
    comments: "id,post_id,author,content,created_at",
    reactions: "id,target_type,target_id,user_id,emoji,created_at",
    messages: "id,sender,recipient,content,file_url,file_name,read,created_at",
    events: "id,creator,title,description,location,starts_at,ends_at,created_at",
    event_rsvps: "event_id,user_id,response",
    polls: "id,creator,question,options,closed,created_at",
    poll_votes: "poll_id,user_id,option_index",
    notifications: "id,user_id,actor,type,body,link,read,created_at",
    gallery_items: "id,uploader,image_url,caption,created_at",
    game_scores: "id,user_id,game,score,updated_at",
    kudos: "id,from_user,to_user,emoji,message,created_at",
    lounge_messages: "id,author,content,image_url,created_at",
  };
  for (const t in COLS) COLS[t] = COLS[t].split(",");
  const DEFAULTS = {
    profiles: { name: "New member", avatar_url: null, bio: "", status: "", is_admin: false, approved: false, title: "", birthday: null },
    posts: { content: "", image_url: null, file_url: null, file_name: null, pinned: false, edited_at: null },
    messages: { content: "", file_url: null, file_name: null, read: false },
    events: { description: "", location: "", ends_at: null },
    polls: { closed: false },
    notifications: { actor: null, type: "info", link: "", read: false },
    gallery_items: { caption: "" },
    game_scores: { score: 0 },
    kudos: { emoji: "🌟" },
    lounge_messages: { content: "", image_url: null },
  };
  const A = (u) => !!(u && u.approved), ADM = (u) => !!(u && u.is_admin);
  const own = (k) => (u, r) => r[k] === u.id;
  const ownOrAdm = (k) => (u, r) => r[k] === u.id || ADM(u);
  const ins = (k) => (u, r) => A(u) && r[k] === u.id;
  const NO = () => false;
  // sel/ins/upd/del = row-level policies; cols = columns users may UPDATE; key = conflict target
  const TD = {
    profiles:      { sel: (u, r) => r.id === u.id || A(u), ins: NO, upd: (u, r) => r.id === u.id, del: NO, cols: ["name","avatar_url","bio","status","title","birthday"] },
    posts:         { sel: A, ins: (u, r) => A(u) && r.author === u.id && (!r.pinned || ADM(u)), upd: own("author"), del: ownOrAdm("author"), cols: ["content","edited_at"], req: ["author"] },
    comments:      { sel: A, ins: ins("author"), upd: NO, del: ownOrAdm("author"), req: ["post_id","author","content"], fk: { post_id: "posts" } },
    reactions:     { sel: A, ins: ins("user_id"), upd: NO, del: own("user_id"), req: ["target_type","target_id","user_id","emoji"], uniq: ["target_type","target_id","user_id","emoji"], enums: { target_type: ["post","comment"] } },
    messages:      { sel: (u, r) => r.sender === u.id || r.recipient === u.id, ins: ins("sender"), upd: own("recipient"), del: own("sender"), cols: ["read"], req: ["sender","recipient"], fk: { recipient: "profiles" } },
    events:        { sel: A, ins: ins("creator"), upd: ownOrAdm("creator"), del: ownOrAdm("creator"), cols: ["title","description","location","starts_at","ends_at"], req: ["creator","title","starts_at"] },
    event_rsvps:   { sel: A, ins: ins("user_id"), upd: own("user_id"), del: own("user_id"), cols: ["response"], req: ["event_id","user_id","response"], key: ["event_id","user_id"], enums: { response: ["yes","maybe","no"] }, fk: { event_id: "events" } },
    polls:         { sel: A, ins: ins("creator"), upd: ownOrAdm("creator"), del: ownOrAdm("creator"), cols: ["question","options","closed"], req: ["creator","question","options"] },
    poll_votes:    { sel: A, ins: ins("user_id"), upd: own("user_id"), del: NO, cols: ["option_index"], req: ["poll_id","user_id","option_index"], key: ["poll_id","user_id"], fk: { poll_id: "polls" } },
    notifications: { sel: own("user_id"), ins: (u) => A(u), upd: own("user_id"), del: own("user_id"), cols: ["read"], req: ["user_id","body"], fk: { user_id: "profiles" } },
    gallery_items: { sel: A, ins: ins("uploader"), upd: NO, del: ownOrAdm("uploader"), req: ["uploader","image_url"] },
    game_scores:   { sel: A, ins: ins("user_id"), upd: own("user_id"), del: NO, cols: ["score","updated_at"], req: ["user_id","game"], uniq: ["user_id","game"] },
    kudos:         { sel: A, ins: (u, r) => A(u) && r.from_user === u.id && r.from_user !== r.to_user, upd: NO, del: ownOrAdm("from_user"), req: ["from_user","to_user","message"], fk: { to_user: "profiles" } },
    lounge_messages:{ sel: A, ins: ins("author"), upd: NO, del: ownOrAdm("author"), req: ["author"] },
  };
  const CASCADE = {
    profiles: [["posts","author"],["comments","author"],["reactions","user_id"],["messages","sender"],["messages","recipient"],["events","creator"],["event_rsvps","user_id"],["polls","creator"],["poll_votes","user_id"],["notifications","user_id"],["gallery_items","uploader"],["game_scores","user_id"],["kudos","from_user"],["kudos","to_user"],["lounge_messages","author"]],
    posts: [["comments","post_id"],["reactions","target_id"]], comments: [["reactions","target_id"]],
    events: [["event_rsvps","event_id"]], polls: [["poll_votes","poll_id"]],
  };

  /* ---------------- storage (JSON file, atomic writes) ---------------- */
  let db;
  try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch (e) {
    if (fs.existsSync(DB_FILE)) { console.error(`Can't read ${DB_FILE}: ${e.message}. Fix or move it, then start again.`); process.exit(1); }
    db = { v: 1, auth: [], sessions: {}, t: {} };
  }
  for (const t in COLS) db.t[t] = db.t[t] || [];
  let saveT = null;
  const flush = () => { clearTimeout(saveT); saveT = null; const tmp = DB_FILE + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DB_FILE); };
  const save = () => { if (!saveT) saveT = setTimeout(flush, 250); };
  for (const sig of ["SIGINT","SIGTERM"]) process.on(sig, () => { try { if (saveT) flush(); } finally { process.exit(0); } });

  /* ---------------- helpers ---------------- */
  const now = () => new Date().toISOString();
  const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
  const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
  const send = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
  const readBody = (req, limit) => new Promise((ok, bad) => {
    const chunks = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > limit) { bad(Object.assign(new Error("Too large (max " + Math.round(limit / 1048576) + " MB)"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => ok(Buffer.concat(chunks))); req.on("error", bad);
  });
  const readJson = async (req) => { const b = await readBody(req, 2 * 1048576); try { return b.length ? JSON.parse(b) : {}; } catch { fail("Invalid JSON"); } };
  const profile = (id) => db.t.profiles.find((p) => p.id === id) || null;
  function userFromToken(tok) {
    if (!tok) return null;
    const s = db.sessions[sha(tok)]; if (!s) return null;
    return profile(s.uid);
  }
  const bearer = (req) => (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
  function newSession(uid) { const tok = crypto.randomBytes(32).toString("hex"); db.sessions[sha(tok)] = { uid, at: now() }; save(); return tok; }

  /* ---------------- filters (PostgREST semantics for what the app uses) ---------------- */
  function likeRe(pat, flags) {
    let re = "", i = 0; pat = String(pat);
    while (i < pat.length) { const ch = pat[i++];
      if (ch === "\\" && i < pat.length) re += pat[i++].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      else if (ch === "%") re += ".*"; else if (ch === "_") re += ".";
      else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
    return new RegExp("^" + re + "$", flags + "s");
  }
  function cmp(rv, op, v) {
    if (op.startsWith("not.")) return !cmp(rv, op.slice(4), v);
    const num = typeof rv === "number" && v !== null && v !== "" && !isNaN(v) ? Number(v) : v;
    switch (op) {
      case "eq": return rv === v || (rv != null && v != null && String(rv) === String(v));
      case "neq": return !cmp(rv, "eq", v);
      case "gt": return rv != null && rv > num; case "gte": return rv != null && rv >= num;
      case "lt": return rv != null && rv < num; case "lte": return rv != null && rv <= num;
      case "in": return (Array.isArray(v) ? v : String(v).replace(/^\(|\)$/g, "").split(",")).some((x) => cmp(rv, "eq", x));
      case "is": return v === null || v === "null" ? rv == null : String(rv) === String(v);
      case "ilike": return likeRe(v, "i").test(String(rv ?? ""));
      case "like": return likeRe(v, "").test(String(rv ?? ""));
    }
    fail(`Unsupported filter operator: ${op}`);
  }
  function splitTop(s) { const out = []; let d = 0, cur = ""; for (const ch of s) { if (ch === "(") d++; if (ch === ")") d--; if (ch === "," && d === 0) { out.push(cur); cur = ""; } else cur += ch; } if (cur) out.push(cur); return out; }
  function evalCond(r, c, table) {
    c = c.trim(); const m = c.match(/^(and|or)\((.*)\)$/s);
    if (m) { const parts = splitTop(m[2]); return m[1] === "and" ? parts.every((x) => evalCond(r, x, table)) : parts.some((x) => evalCond(r, x, table)); }
    const i = c.indexOf("."), j = c.indexOf(".", i + 1);
    const col = c.slice(0, i); let op = c.slice(i + 1, j), val = c.slice(j + 1);
    if (!COLS[table].includes(col)) fail(`column ${table}.${col} does not exist`);
    if (op === "not") { const k = val.indexOf("."); op = "not." + val.slice(0, k); val = val.slice(k + 1); }
    return cmp(r[col], op, val);
  }
  function sortRows(rows, order) {
    if (!order || !order.length) return rows;
    return rows.sort((a, b) => {
      for (const [c, asc] of order) {
        const x = a[c], y = b[c]; if (x === y) continue;
        if (x == null) return asc ? 1 : -1; if (y == null) return asc ? -1 : 1;   // nulls last asc, first desc
        return (x < y ? -1 : 1) * (asc ? 1 : -1);
      }
      return 0;
    });
  }
  const project = (r, cols) => { if (!cols || cols === "*") return { ...r }; const o = {}; for (const c of cols) o[c] = r[c] === undefined ? null : r[c]; return o; };

  /* ---------------- realtime (Server-Sent Events) ---------------- */
  const conns = new Set();
  const presence = new Map();   // channel -> Set(uid)
  const hasConn = (uid) => [...conns].some((c) => c.uid === uid);
  function emit(table, event, row, old) {
    const msg = JSON.stringify({ kind: "change", table, event, new: row || null, old: old || null });
    for (const c of conns) { const u = profile(c.uid); try { if (u && TD[table].sel(u, row || old)) c.write(msg); } catch {} }
  }
  function presenceMsg(ch) { return JSON.stringify({ kind: "presence", channel: ch, keys: [...(presence.get(ch) || [])].filter(hasConn) }); }
  function pushPresence(ch) { const m = presenceMsg(ch); for (const c of conns) if (A(profile(c.uid))) c.write(m); }
  setInterval(() => { for (const c of conns) c.res.write(": hb\n\n"); }, 25000).unref();

  /* ---------------- query engine with row-level security ---------------- */
  function checkCols(table, obj) { for (const k of Object.keys(obj)) if (!COLS[table].includes(k)) fail(`column ${table}.${k} does not exist`); }
  function validate(table, r) {
    const T = TD[table];
    for (const k of T.req || []) if (r[k] == null || r[k] === "") fail(`null value in column "${k}" of relation "${table}" violates not-null constraint`);
    for (const [k, vals] of Object.entries(T.enums || {})) if (!vals.includes(r[k])) fail(`invalid value for ${table}.${k}`);
    for (const [k, ref] of Object.entries(T.fk || {})) if (r[k] != null && !db.t[ref].some((x) => x.id === r[k])) fail(`insert on ${table} violates foreign key (${k})`);
    for (const [k, v] of Object.entries(r)) if (typeof v === "string" && v.length > 100000) fail(`value too long for ${table}.${k}`);
    if (table === "polls" && (!Array.isArray(r.options) || r.options.some((o) => typeof o !== "string"))) fail("options must be a list of text");
  }
  const keyOf = (table) => TD[table].key || TD[table].uniq || ["id"];
  function insertRow(table, u, row, bypass) {
    checkCols(table, row);
    const full = { ...(DEFAULTS[table] || {}), ...row };
    if (COLS[table].includes("id") && !full.id) full.id = crypto.randomUUID();
    if (COLS[table].includes("created_at") && !full.created_at) full.created_at = now();
    if (COLS[table].includes("updated_at") && !full.updated_at) full.updated_at = now();
    validate(table, full);
    if (!bypass && !TD[table].ins(u, full)) fail(`new row violates row-level security policy for table "${table}"`, 403);
    const k = keyOf(table);
    if (db.t[table].some((x) => k.every((c) => x[c] === full[c]))) fail(`duplicate key value violates unique constraint on ${table}`, 409);
    db.t[table].push(full); emit(table, "INSERT", full); return full;
  }
  function removeRows(table, victims) {
    if (!victims.length) return;
    const set = new Set(victims);
    db.t[table] = db.t[table].filter((r) => !set.has(r));
    for (const r of victims) emit(table, "DELETE", null, r);
    for (const [t, col] of CASCADE[table] || []) {
      const ids = new Set(victims.map((r) => r.id));
      removeRows(t, db.t[t].filter((x) => ids.has(x[col]) && (t !== "reactions" || col !== "target_id" || x.target_type === (table === "posts" ? "post" : "comment"))));
    }
    if (table === "profiles") { const ids = new Set(victims.map((r) => r.id)); db.t.notifications.forEach((n) => { if (ids.has(n.actor)) n.actor = null; }); }
  }
  function runQuery(u, s) {
    const table = s.table, T = TD[table];
    if (!T) return { data: null, error: { message: `relation "public.${table}" does not exist`, code: "42P01" } };
    if (!u) return s.op === "select" ? { data: [], error: null, count: 0 } : { data: null, error: { message: "Not signed in" } };
    const match = (r) => (s.filters || []).every(([c, op, v]) => { if (!COLS[table].includes(c)) fail(`column ${table}.${c} does not exist`); return cmp(r[c], op, v); })
      && (s.or || []).every((o) => splitTop(o).some((x) => evalCond(r, x, table)));
    const cols = s.cols && s.cols !== "*" ? s.cols.split(",").map((c) => c.trim()).filter(Boolean) : "*";
    if (cols !== "*") for (const c of cols) if (!COLS[table].includes(c)) fail(`column ${table}.${c} does not exist`);
    let out, changed = false;
    if (s.op === "select") {
      out = sortRows(db.t[table].filter((r) => T.sel(u, r) && match(r)), s.order);
    } else if (s.op === "insert") {
      out = (s.rows || []).map((r) => insertRow(table, u, r)); changed = true;
    } else if (s.op === "upsert") {
      out = (s.rows || []).map((r) => {
        checkCols(table, r);
        const k = keyOf(table), ex = db.t[table].find((x) => k.every((c) => x[c] === r[c]));
        if (!ex) return insertRow(table, u, r);
        if (!T.sel(u, ex) || !T.upd(u, ex) || !T.ins(u, { ...ex, ...r })) fail(`new row violates row-level security policy for table "${table}"`, 403);
        for (const c of Object.keys(r)) if (!k.includes(c) && !(T.cols || []).includes(c)) fail(`permission denied for column ${c}`, 403);
        const old = { ...ex }; Object.assign(ex, r); validate(table, ex); emit(table, "UPDATE", ex, old); return ex;
      });
      changed = true;
    } else if (s.op === "update") {
      checkCols(table, s.patch || {});
      for (const c of Object.keys(s.patch || {})) if (!(T.cols || []).includes(c)) fail(`permission denied for column ${c} of table ${table}`, 403);
      out = db.t[table].filter((r) => T.sel(u, r) && match(r) && T.upd(u, r));
      for (const r of out) { const old = { ...r }; Object.assign(r, s.patch); validate(table, r); emit(table, "UPDATE", r, old); }
      changed = out.length > 0;
    } else if (s.op === "delete") {
      out = db.t[table].filter((r) => T.sel(u, r) && match(r) && T.del(u, r));
      removeRows(table, out); changed = out.length > 0;
    } else fail("Unknown operation");
    if (changed) save();
    if (s.op !== "select" && !s.returning) return { data: null, error: null };
    const count = out.length;
    if (s.range) out = out.slice(s.range[0], s.range[1] + 1);
    if (s.limit != null) out = out.slice(0, s.limit);
    if (s.head) return { data: null, error: null, count };
    const data = out.map((r) => project(r, cols));
    if (s.single) {
      if (data.length === 1) return { data: data[0], error: null, count };
      if (data.length === 0 && s.maybe) return { data: null, error: null, count };
      return { data: null, error: { message: `JSON object requested, multiple (or no) rows returned`, code: "PGRST116" }, count };
    }
    return { data, error: null, count: s.count ? count : null };
  }

  /* ---------------- admin actions (same contract as the Vercel function) ---------------- */
  function deleteUser(id) {
    db.auth = db.auth.filter((a) => a.id !== id);
    for (const [k, v] of Object.entries(db.sessions)) if (v.uid === id) delete db.sessions[k];
    removeRows("profiles", db.t.profiles.filter((p) => p.id === id));
    for (const c of [...conns]) if (c.uid === id) { c.res.end(); conns.delete(c); }
    presence.forEach((set, ch) => { if (set.delete(id)) pushPresence(ch); });
  }
  function adminAction(caller, b) {
    if (!caller) fail("Invalid session", 401);
    if (!caller.is_admin || !caller.approved) fail("Admin only", 403);
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const { action, user_id, post_id, message, pinned, password } = b;
    if (user_id && !UUID.test(user_id)) fail("Invalid user_id");
    if (post_id && !UUID.test(post_id)) fail("Invalid post_id");
    const target = user_id ? profile(user_id) : null;
    if (user_id && !target) fail("User not found");
    switch (action) {
      case "approve_user":
        target.approved = true;
        insertRow("notifications", caller, { user_id, actor: caller.id, type: "approved", body: "Your account was approved. Welcome aboard!", link: "#/home" }, true);
        save(); return { ok: true };
      case "reject_user": case "delete_user":
        if (user_id === caller.id) fail("You can't remove your own admin account.");
        deleteUser(user_id); save(); return { ok: true };
      case "toggle_admin":
        if (user_id === caller.id) fail("You can't change your own admin flag.");
        target.is_admin = !target.is_admin; save(); return { ok: true, is_admin: target.is_admin };
      case "broadcast": {
        if (!message || !String(message).trim()) fail("message required");
        const rows = db.t.profiles.filter((p) => p.approved && p.id !== caller.id);
        rows.forEach((p) => insertRow("notifications", caller, { user_id: p.id, actor: caller.id, type: "announce", body: `📢 ${String(message).trim()}`, link: "#/home" }, true));
        save(); return { ok: true, sent: rows.length };
      }
      case "pin_post": {
        const p = db.t.posts.find((x) => x.id === post_id); if (!p) fail("Post not found");
        const old = { ...p }; p.pinned = !!pinned; emit("posts", "UPDATE", p, old); save(); return { ok: true, pinned: p.pinned };
      }
      case "reset_password": {   // local-network only: there is no e-mail to send a reset link
        if (!password || String(password).length < 6) fail("Password must be at least 6 characters.");
        const a = db.auth.find((x) => x.id === user_id); if (!a) fail("User not found");
        a.salt = crypto.randomBytes(16).toString("hex"); a.hash = hashPw(String(password), a.salt);
        for (const [k, v] of Object.entries(db.sessions)) if (v.uid === user_id) delete db.sessions[k];
        save(); return { ok: true };
      }
    }
    fail(`Unknown action: ${action}`);
  }

  /* ---------------- login throttling ---------------- */
  const fails = new Map();
  const throttled = (ip) => { const f = fails.get(ip); return f && f.n >= 10 && Date.now() - f.t < 10 * 60e3; };
  const noteFail = (ip) => { const f = fails.get(ip); fails.set(ip, f && Date.now() - f.t < 10 * 60e3 ? { n: f.n + 1, t: f.t } : { n: 1, t: Date.now() }); };

  /* ---------------- addresses to share ---------------- */
  const addresses = () => {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === "IPv4" && !a.internal) out.push(`http://${a.address}:${PORT}`);
    return out;
  };
  // ?download=<name> → save with the original file name (same parameter Supabase Storage uses)
  const dispo = (name) => { name = String(name || "").replace(/[\r\n"\\/]/g, "_").slice(0, 200); return name ? `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}` : "attachment"; };
  const IMG = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml" };

  /* ---------------- HTTP server ---------------- */
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://lan"), p = url.pathname, M = req.method;
    const ip = req.socket.remoteAddress || "";
    try {
      if (M === "GET" && (p === "/" || p === "/index.html")) {
        let html;
        try { html = fs.readFileSync(INDEX, "utf8"); } catch { return send(res, 500, { error: "index.html not found next to the api folder" }); }
        const inject = `<script>window.HUBLIGHT_LAN=${JSON.stringify({ addresses: addresses() }).replace(/</g, "\\u003c")};</script>`;
        html = html.replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase[^"]*"><\/script>/, inject);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        return res.end(html);
      }
      if (p === "/favicon.ico") { res.writeHead(204); return res.end(); }

      if (p === "/lan/q" && M === "POST") {
        const u = userFromToken(bearer(req)), s = await readJson(req);
        try { return send(res, 200, runQuery(u, s)); }
        catch (e) { return send(res, 200, { data: null, error: { message: e.message, status: e.status || 400 } }); }
      }

      if (p === "/lan/auth/signup" && M === "POST") {
        const { email, password, name } = await readJson(req);
        const em = String(email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+$/.test(em)) fail("Enter a valid e-mail address.");
        if (String(password || "").length < 6) fail("Password must be at least 6 characters.");
        if (db.auth.some((a) => a.email === em)) fail("User already registered");
        const id = crypto.randomUUID(), salt = crypto.randomBytes(16).toString("hex");
        db.auth.push({ id, email: em, salt, hash: hashPw(String(password), salt), created_at: now() });
        const first = db.t.profiles.length === 0;   // same rule as the SQL trigger: first user is the admin
        db.t.profiles.push({ id, email: em, ...DEFAULTS.profiles, name: String(name || "").trim().slice(0, 60) || em.split("@")[0], is_admin: first, approved: first, created_at: now() });
        const tok = newSession(id); save();
        return send(res, 200, { data: { session: { access_token: tok, user: { id, email: em } } } });
      }
      if (p === "/lan/auth/login" && M === "POST") {
        if (throttled(ip)) fail("Too many attempts — wait 10 minutes.", 429);
        const { email, password } = await readJson(req);
        const a = db.auth.find((x) => x.email === String(email || "").trim().toLowerCase());
        const ok = a && crypto.timingSafeEqual(Buffer.from(hashPw(String(password || ""), a.salt), "hex"), Buffer.from(a.hash, "hex"));
        if (!ok) { noteFail(ip); fail("Invalid login credentials", 400); }
        return send(res, 200, { data: { session: { access_token: newSession(a.id), user: { id: a.id, email: a.email } } } });
      }
      if (p === "/lan/auth/user" && M === "GET") {
        const u = userFromToken(bearer(req)); if (!u) fail("Invalid session", 401);
        return send(res, 200, { data: { id: u.id, email: u.email } });
      }
      if (p === "/lan/auth/logout" && M === "POST") { delete db.sessions[sha(bearer(req))]; save(); return send(res, 200, { data: null }); }
      if (p === "/lan/auth/password" && M === "POST") {
        const u = userFromToken(bearer(req)); if (!u) fail("Invalid session", 401);
        const { password } = await readJson(req);
        if (String(password || "").length < 6) fail("Password must be at least 6 characters.");
        const a = db.auth.find((x) => x.id === u.id); a.salt = crypto.randomBytes(16).toString("hex"); a.hash = hashPw(String(password), a.salt); save();
        return send(res, 200, { data: null });
      }

      let m;
      if ((m = p.match(/^\/lan\/upload\/(avatars|uploads)\/(.+)$/)) && M === "POST") {
        const u = userFromToken(bearer(req)); if (!u) fail("Not signed in", 401);
        const segs = m[2].split("/");
        if (segs.some((x) => !/^[A-Za-z0-9._-]+$/.test(x) || x === "." || x === "..") || segs[0] !== u.id) fail("Invalid file path", 403);
        const dest = path.join(FILES, m[1], ...segs);
        if (fs.existsSync(dest)) fail("The resource already exists", 409);
        const buf = await readBody(req, 25 * 1048576);
        fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, buf);
        return send(res, 200, { data: { path: m[2] } });
      }
      if ((m = p.match(/^\/lan\/files\/(avatars|uploads)\/(.+)$/)) && M === "GET") {
        const segs = decodeURIComponent(m[2]).split("/");
        if (segs.some((x) => !/^[A-Za-z0-9._-]+$/.test(x) || x === "." || x === "..")) { res.writeHead(404); return res.end(); }
        const f = path.join(FILES, m[1], ...segs);
        if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
        const ext = (segs[segs.length - 1].split(".").pop() || "").toLowerCase(), type = IMG[ext];
        res.writeHead(200, { "Content-Type": type || "application/octet-stream", "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
          ...(type && !url.searchParams.has("download") ? {} : { "Content-Disposition": dispo(url.searchParams.get("download")) }), "Cache-Control": "public, max-age=31536000, immutable" });
        return fs.createReadStream(f).pipe(res);
      }

      if (p === "/lan/stream" && M === "GET") {
        const u = userFromToken(url.searchParams.get("token")); if (!u) fail("Invalid session", 401);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        res.write("retry: 3000\n\n");
        const c = { uid: u.id, res, write: (msg) => res.write(`data: ${msg}\n\n`) };
        conns.add(c);
        c.write(JSON.stringify({ kind: "hello" }));
        presence.forEach((set, ch) => { if (set.has(u.id)) pushPresence(ch); else c.write(presenceMsg(ch)); });
        req.on("close", () => { conns.delete(c); if (!hasConn(c.uid)) presence.forEach((set, ch) => { if (set.has(c.uid)) pushPresence(ch); }); });
        return;
      }
      if (p === "/lan/presence" && M === "POST") {
        const u = userFromToken(bearer(req)); if (!A(u)) fail("Not allowed", 403);
        const { channel, track } = await readJson(req); const ch = String(channel || "").slice(0, 100);
        if (!presence.has(ch)) presence.set(ch, new Set());
        if (track) presence.get(ch).add(u.id); else presence.get(ch).delete(u.id);
        pushPresence(ch); return send(res, 200, { data: null });
      }
      if (p === "/lan/broadcast" && M === "POST") {
        const u = userFromToken(bearer(req)); if (!A(u)) fail("Not allowed", 403);
        const { channel, event, payload } = await readJson(req); const ch = String(channel || "");
        const msg = JSON.stringify({ kind: "broadcast", channel: ch, event, payload: { ...(payload || {}), from: u.id } });
        const target = ch.startsWith("typing:") ? ch.slice(7) : null;   // typing goes only to that person
        for (const c of conns) if (c.uid !== u.id && (!target || c.uid === target) && A(profile(c.uid))) c.write(msg);
        return send(res, 200, { data: null });
      }

      if (p === "/api/intranet" && M === "POST") {
        const b = await readJson(req);
        try { return send(res, 200, adminAction(userFromToken(bearer(req)), b)); }
        catch (e) { return send(res, e.status || 400, { error: e.message }); }
      }
      send(res, 404, { error: "Not found" });
    } catch (e) {
      if (!res.headersSent) send(res, e.status || 400, { error: e.message || String(e) });
    }
  });
  server.keepAliveTimeout = 65000;
  server.on("error", (e) => { console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is already in use. Try: node api/intranet.js --port 8090` : e.message); process.exit(1); });
  server.listen(PORT, "0.0.0.0", () => {
    const a = addresses();
    console.log(`\n  Hublight is running on your local network.\n`);
    console.log(`  On this computer:   http://localhost:${PORT}`);
    console.log(a.length ? `  On other devices:   ${a.join("\n                      ")}` : "  (No network address found — connect this computer to the network.)");
    console.log(`\n  Data is stored in:  ${DATA}   (back this folder up)`);
    console.log(`  ${db.t.profiles.length ? db.t.profiles.length + " member(s) registered." : "The first person to register becomes the admin."}  Stop with Ctrl+C.\n`);
  });
}
