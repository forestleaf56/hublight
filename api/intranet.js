// api/intranet.js — Vercel serverless function for privileged admin actions.
// Uses the Supabase SERVICE ROLE key (env var) and plain fetch: no npm deps needed.
// Actions: approve_user, reject_user, delete_user, toggle_admin, broadcast, pin_post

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
