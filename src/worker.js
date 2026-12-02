// Flex Log — Cloudflare Worker
// Serves the app from ./public and runs the account, billing and sync API on D1.
//
// Anyone can use the app without an account (data stays on their phone).
// Cloud storage needs an account plus an active subscription (Stripe), except
// the OWNER_EMAIL account, which is free and inherits the original shifts.
//
//   GET  /api/config                     public: price label, whether billing is set up
//   POST /api/register   {email,password} -> {token, user}
//   POST /api/login      {email,password} -> {token, user}
//   POST /api/logout
//   GET  /api/me                          -> {user}
//   POST /api/billing/checkout            -> {url}   Stripe Checkout for the subscription
//   POST /api/billing/portal              -> {url}   Stripe portal to change card / cancel
//   POST /api/billing/webhook             Stripe events (signature checked)
//   POST /api/account/delete {password}   deletes the account, its shifts and subscription
//   POST /api/sync   {since, changes}     -> {cursor, changes}   (subscribers only)
//
// Secrets:  STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET
// Vars:     STRIPE_PRICE_ID, PRICE_LABEL, OWNER_EMAIL, ALLOWED_ORIGINS   (see wrangler.toml)
//
// The app can also be hosted elsewhere (GitHub Pages) and call this API across
// sites. Those sites must be listed in ALLOWED_ORIGINS.

const MAX_CHANGES = 500;
const OVERLAP_MS = 5 * 60 * 1000;
const SESSION_DAYS = 180;
const PBKDF2_ITERATIONS = 100000;            // the most Workers allows
const LOCK_AFTER = 10, LOCK_MS = 15 * 60 * 1000;
const PAST_DUE_GRACE_MS = 7 * 86400000;      // keep syncing for a week while a card payment is retried

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    let res;
    try {
      const route = ROUTES[`${request.method} ${url.pathname}`];
      if (!route) throw new HttpError(404, "not_found");
      res = await route(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) res = json({ error: err.code, message: err.message }, err.status);
      else {
        console.error(err);
        res = json({ error: "server_error", message: "Something went wrong on the server. Try again shortly." }, 500);
      }
    }
    if (cors) for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
};

const ROUTES = {
  "GET /api/config": async (req, env) => json({
    billing: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_ID),
    priceLabel: env.PRICE_LABEL || "",
  }),

  "POST /api/register": async (req, env) => {
    const { email, password } = await body(req);
    const e = cleanEmail(email);
    if (!e) throw new HttpError(400, "bad_email", "Enter a valid email address.");
    if (typeof password !== "string" || password.length < 8) throw new HttpError(400, "weak_password", "Use a password of at least 8 characters.");
    if (password.length > 200) throw new HttpError(400, "weak_password", "That password is too long.");
    const exists = await env.DB.prepare("SELECT 1 FROM users WHERE email = ?1").bind(e).first();
    if (exists) throw new HttpError(409, "email_taken", "There's already an account for that email. Sign in instead.");

    const id = crypto.randomUUID();
    const owner = env.OWNER_EMAIL && e === cleanEmail(env.OWNER_EMAIL);
    const stmts = [
      env.DB.prepare("INSERT INTO users (id, email, password, created_at, comped) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind(id, e, await hashPassword(password), Date.now(), owner ? 1 : 0),
    ];
    if (owner) stmts.push(env.DB.prepare("UPDATE shifts SET user_id = ?1, synced_at = ?2 WHERE user_id = 'legacy'").bind(id, Date.now()));
    await env.DB.batch(stmts);
    return json({ token: await newSession(env, id), user: await publicUser(env, id) });
  },

  "POST /api/login": async (req, env) => {
    const { email, password } = await body(req);
    const e = cleanEmail(email);
    const bad = new HttpError(401, "bad_login", "Email or password is wrong.");
    if (!e || typeof password !== "string") throw bad;
    const u = await env.DB.prepare("SELECT * FROM users WHERE email = ?1").bind(e).first();
    if (!u) { await hashPassword(password); throw bad; } // same work either way
    const now = Date.now();
    if (u.locked_until > now) throw new HttpError(429, "locked", "Too many wrong passwords. Try again in 15 minutes.");
    if (!(await checkPassword(password, u.password))) {
      const fails = u.failed_logins + 1;
      await env.DB.prepare("UPDATE users SET failed_logins = ?2, locked_until = ?3 WHERE id = ?1")
        .bind(u.id, fails >= LOCK_AFTER ? 0 : fails, fails >= LOCK_AFTER ? now + LOCK_MS : 0).run();
      throw bad;
    }
    if (u.failed_logins) await env.DB.prepare("UPDATE users SET failed_logins = 0 WHERE id = ?1").bind(u.id).run();
    return json({ token: await newSession(env, u.id), user: await publicUser(env, u.id) });
  },

  "POST /api/logout": async (req, env) => {
    const t = bearer(req);
    if (t) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(await sha256(t)).run();
    return json({ ok: true });
  },

  "GET /api/me": async (req, env) => {
    const u = await requireUser(req, env);
    return json({ user: await publicUser(env, u.id) });
  },

  "POST /api/billing/checkout": async (req, env, url) => {
    const u = await requireUser(req, env);
    if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_ID) throw new HttpError(503, "billing_off", "Subscriptions aren't set up yet.");
    if (hasCloud(u)) throw new HttpError(409, "already_subscribed", "Cloud storage is already on for this account.");
    const back = returnUrl((await body(req)).returnUrl, url, env);
    const params = {
      mode: "subscription",
      "line_items[0][price]": env.STRIPE_PRICE_ID,
      "line_items[0][quantity]": "1",
      client_reference_id: u.id,
      "subscription_data[metadata][user_id]": u.id,
      success_url: `${back}?checkout=success`,
      cancel_url: `${back}?checkout=cancel`,
      allow_promotion_codes: "true",
    };
    if (u.stripe_customer) params.customer = u.stripe_customer; else params.customer_email = u.email;
    const s = await stripe(env, "POST", "/v1/checkout/sessions", params);
    return json({ url: s.url });
  },

  "POST /api/billing/portal": async (req, env, url) => {
    const u = await requireUser(req, env);
    if (!u.stripe_customer) throw new HttpError(409, "no_customer", "There's no subscription to manage yet.");
    const back = returnUrl((await body(req)).returnUrl, url, env);
    const s = await stripe(env, "POST", "/v1/billing_portal/sessions", { customer: u.stripe_customer, return_url: back });
    return json({ url: s.url });
  },

  "POST /api/billing/webhook": async (req, env) => {
    const raw = await req.text();
    if (!(await verifyStripe(raw, req.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET))) {
      throw new HttpError(400, "bad_signature");
    }
    const ev = JSON.parse(raw);
    const o = ev.data && ev.data.object;
    const at = (ev.created || 0) * 1000;

    if (ev.type === "checkout.session.completed" && o.client_reference_id) {
      await env.DB.prepare("UPDATE users SET stripe_customer = ?2, sub_id = COALESCE(?3, sub_id) WHERE id = ?1")
        .bind(o.client_reference_id, o.customer, o.subscription || null).run();
    }
    if (ev.type.startsWith("customer.subscription.")) {
      let userId = o.metadata && o.metadata.user_id;
      if (!userId) {
        const row = await env.DB.prepare("SELECT id FROM users WHERE stripe_customer = ?1").bind(o.customer).first();
        userId = row && row.id;
      }
      if (userId) {
        const end = o.current_period_end || (o.items && o.items.data && o.items.data[0] && o.items.data[0].current_period_end) || null;
        const status = ev.type === "customer.subscription.deleted" ? "canceled" : o.status;
        await env.DB.prepare(`UPDATE users SET stripe_customer = ?2, sub_id = ?3, sub_status = ?4, sub_period_end = ?5, sub_event_at = ?6
                              WHERE id = ?1 AND sub_event_at <= ?6`)
          .bind(userId, o.customer, o.id, status, end ? end * 1000 : null, at).run();
      }
    }
    return json({ received: true });
  },

  "POST /api/account/delete": async (req, env) => {
    const u = await requireUser(req, env);
    const { password } = await body(req);
    if (typeof password !== "string" || !(await checkPassword(password, u.password))) {
      throw new HttpError(401, "bad_password", "That password is wrong.");
    }
    if (u.sub_id && ["active", "trialing", "past_due", "unpaid"].includes(u.sub_status) && env.STRIPE_SECRET_KEY) {
      await stripe(env, "DELETE", `/v1/subscriptions/${encodeURIComponent(u.sub_id)}`);
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM shifts WHERE user_id = ?1").bind(u.id),
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(u.id),
      env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(u.id),
    ]);
    return json({ ok: true });
  },

  "POST /api/sync": async (req, env) => {
    const u = await requireUser(req, env);
    if (!hasCloud(u)) throw new HttpError(402, "subscription_required", "Cloud storage needs a subscription.");
    const b = await body(req);
    const since = Number.isFinite(b.since) ? b.since : 0;
    const changes = Array.isArray(b.changes) ? b.changes : [];
    if (changes.length > MAX_CHANGES) throw new HttpError(413, "too_many", `Send at most ${MAX_CHANGES} changes at a time.`);

    const now = Date.now();
    const rows = [], rejected = [];
    for (const c of changes) { const r = cleanShift(c, now); if (r) rows.push(r); else rejected.push(c && c.id); }

    if (rows.length) {
      const stmt = env.DB.prepare(`
        INSERT INTO shifts (user_id, id, date, station, start_miles, end_miles, parcels, fuel_litres, fuel_cost, notes, deleted, updated_at, synced_at, pay, fuel_price)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
        ON CONFLICT(user_id, id) DO UPDATE SET
          date = excluded.date, station = excluded.station,
          start_miles = excluded.start_miles, end_miles = excluded.end_miles,
          parcels = excluded.parcels, fuel_litres = excluded.fuel_litres, fuel_cost = excluded.fuel_cost,
          notes = excluded.notes, deleted = excluded.deleted,
          updated_at = excluded.updated_at, synced_at = excluded.synced_at,
          pay = CASE WHEN ?16 THEN excluded.pay ELSE shifts.pay END,
          fuel_price = CASE WHEN ?17 THEN excluded.fuel_price ELSE shifts.fuel_price END
        WHERE excluded.updated_at >= shifts.updated_at`);
      await env.DB.batch(rows.map((r) => stmt.bind(
        u.id, r.id, r.date, r.station, r.start, r.end, r.parcels, r.fuel, r.fuelCost, r.notes, r.deleted, r.updatedAt, now,
        r.pay, r.fuelPrice, r.hasPay ? 1 : 0, r.hasFuelPrice ? 1 : 0,
      )));
    }

    const { results } = await env.DB
      .prepare("SELECT * FROM shifts WHERE user_id = ?1 AND synced_at > ?2 ORDER BY synced_at LIMIT 20000")
      .bind(u.id, Math.max(0, since - OVERLAP_MS)).all();
    const cursor = results.reduce((m, r) => Math.max(m, r.synced_at), since);
    return json({ cursor, changes: results.map(toApi), rejected });
  },
};

// ---------- other sites (GitHub Pages) ----------
function allowedOrigins(env, url) {
  const list = String(env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean);
  if (url) list.push(url.origin);
  return list;
}

// Lets a listed site call the API from the browser. Sign-in uses a bearer token, not cookies.
function corsHeaders(request, env) {
  const origin = request.headers.get("origin");
  if (!origin || !allowedOrigins(env).includes(origin)) return null;
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

// Where Stripe sends the driver back to: the page they came from, if that site is
// this Worker or a listed one; otherwise this Worker's own app.
function returnUrl(asked, url, env) {
  try {
    const u = new URL(asked);
    if (allowedOrigins(env, url).includes(u.origin) && (u.protocol === "https:" || u.hostname === "localhost")) {
      return u.origin + u.pathname.replace(/[^/]*$/, "");
    }
  } catch {}
  return `${url.origin}/`;
}

// ---------- accounts ----------
function hasCloud(u) {
  if (u.comped) return true;
  if (u.sub_status === "active" || u.sub_status === "trialing") return true;
  return u.sub_status === "past_due" && (u.sub_period_end || 0) + PAST_DUE_GRACE_MS > Date.now();
}

async function publicUser(env, id) {
  const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?1").bind(id).first();
  return {
    id: u.id, email: u.email, cloud: hasCloud(u), comped: !!u.comped,
    status: u.sub_status || null, periodEnd: u.sub_period_end || null, canManage: !!u.stripe_customer,
  };
}

async function requireUser(req, env) {
  const t = bearer(req);
  if (t) {
    const u = await env.DB.prepare(
      "SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ?1 AND sessions.expires_at > ?2",
    ).bind(await sha256(t), Date.now()).first();
    if (u) return u;
  }
  throw new HttpError(401, "signed_out", "Sign in again to continue.");
}

async function newSession(env, userId) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1 AND expires_at < ?2").bind(userId, now),
    env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(await sha256(token), userId, now, now + SESSION_DAYS * 86400000),
  ]);
  return token;
}

const bearer = (req) => { const h = req.headers.get("authorization") || ""; return h.startsWith("Bearer ") ? h.slice(7) : ""; };
function cleanEmail(e) {
  if (typeof e !== "string") return null;
  e = e.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

async function hashPassword(pw, saltB64, iterations = PBKDF2_ITERATIONS) {
  const salt = saltB64 ? unb64url(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return `pbkdf2$${iterations}$${b64url(salt)}$${b64url(new Uint8Array(bits))}`;
}
async function checkPassword(pw, stored) {
  const [kind, iter, salt, hash] = String(stored).split("$");
  if (kind !== "pbkdf2") return false;
  const again = (await hashPassword(pw, salt, Number(iter))).split("$")[3];
  return safeEqual(again, hash);
}

// ---------- Stripe ----------
async function stripe(env, method, path, params) {
  const res = await fetch((env.STRIPE_API || "https://api.stripe.com") + path, {
    method,
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("Stripe", res.status, data.error && data.error.message);
    throw new HttpError(502, "billing_error", "The payment service didn't respond as expected. Try again shortly.");
  }
  return data;
}

async function verifyStripe(raw, header, secret) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")).filter((p) => p.length === 2 && p[0] === "t"));
  const t = Number(parts.t);
  const sigs = header.split(",").filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => safeEqual(s, hex));
}

// ---------- shifts ----------
function cleanShift(c, now) {
  if (!c || typeof c !== "object") return null;
  if (typeof c.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(c.id)) return null;
  if (typeof c.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(c.date)) return null;
  const n = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : NaN);
  const r = {
    id: c.id, date: c.date,
    station: String(c.station ?? "").slice(0, 80),
    start: n(c.start), end: n(c.end), parcels: n(c.parcels), fuel: n(c.fuel), fuelCost: n(c.fuelCost),
    pay: n(c.pay), fuelPrice: n(c.fuelPrice), hasPay: "pay" in c, hasFuelPrice: "fuelPrice" in c,
    notes: String(c.notes ?? "").slice(0, 4000),
    deleted: c.deleted ? 1 : 0,
    updatedAt: Number.isFinite(c.updatedAt) ? Math.min(c.updatedAt, now + 86400000) : now,
  };
  for (const k of ["start", "end", "parcels", "fuel", "fuelCost", "pay", "fuelPrice"]) if (Number.isNaN(r[k])) return null;
  return r;
}

const toApi = (r) => ({
  id: r.id, date: r.date, station: r.station,
  start: r.start_miles, end: r.end_miles, parcels: r.parcels,
  fuel: r.fuel_litres, fuelCost: r.fuel_cost, fuelPrice: r.fuel_price, pay: r.pay, notes: r.notes,
  deleted: r.deleted, updatedAt: r.updated_at,
});

// ---------- helpers ----------
async function body(req) { try { const b = await req.json(); return b && typeof b === "object" ? b : {}; } catch { return {}; } }
async function sha256(s) { return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))); }
function b64url(bytes) { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function unb64url(s) { const b = atob(s.replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(b, (c) => c.charCodeAt(0)); }
function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
