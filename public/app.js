// Flex Log — offline-first app.
// Shifts live in IndexedDB on the phone, so the app works free with no account.
// With an account and a subscription, every save is marked "dirty" and pushed to
// the Cloudflare Worker (D1) whenever there is a connection; changes made on the
// person's other devices are pulled back in the same round trip.
(() => {
"use strict";
const $ = (id) => document.getElementById(id);
const UKGAL = 4.54609;
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const SYNC_EVERY_MS = 2 * 60 * 1000;

let shifts = [];          // visible (not deleted)
let pendingCount = 0;
let range = pref("range", "all");
let metric = pref("metric", "parcels");
let editing = null;
let syncState = { busy: false, again: false, error: "", last: 0 };

function pref(k, d) { try { return localStorage.getItem("flexlog." + k) || d; } catch { return d; } }
function setPref(k, v) { try { localStorage.setItem("flexlog." + k, v); } catch {} }

// ---------- IndexedDB ----------
let dbp = null;
function openDB() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open("flexlog", 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains("shifts")) d.createObjectStore("shifts", { keyPath: "id" });
      if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta");
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await openDB();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const allShifts = () => tx("shifts", "readonly", (s) => s.getAll());
const getMeta = (k) => tx("meta", "readonly", (s) => s.get(k));
const setMeta = (k, v) => tx("meta", "readwrite", (s) => { s.put(v, k); });

async function load() {
  const all = await allShifts();
  shifts = all.filter((s) => !s.deleted);
  pendingCount = all.filter((s) => s.dirty).length;
  render();
  showSync();
}

async function saveLocal(doc) {
  doc.updatedAt = Math.max(Date.now(), (doc.updatedAt || 0) + 1);
  doc.dirty = 1;
  doc.deleted = doc.deleted ? 1 : 0;
  await tx("shifts", "readwrite", (s) => { s.put(doc); });
  await load();
  sync();
}

// ---------- Account ----------
// Free: no account, everything stays in IndexedDB on this phone.
// Signed in + subscribed (or the owner): changes sync with the cloud.
let account = null;               // {id, email, cloud, comped, status, periodEnd, canManage}
let config = { billing: false, priceLabel: "" };
try { account = JSON.parse(localStorage.getItem("flexlog.account") || "null"); } catch {}
const session = () => pref("session", "");
function setAccount(a) {
  account = a;
  try { a ? localStorage.setItem("flexlog.account", JSON.stringify(a)) : localStorage.removeItem("flexlog.account"); } catch {}
}
try { localStorage.removeItem("flexlog.token"); } catch {} // access code from the single-user version

// Cloud API address: same site by default, or the Worker's address when the app
// is hosted elsewhere (GitHub Pages). Set in config.js.
const API = String(window.FLEXLOG_API || "").replace(/\/+$/, "");
const APP_URL = location.origin + location.pathname.replace(/[^/]*$/, ""); // this page's folder

async function api(path, opts = {}) {
  const headers = { "content-type": "application/json" };
  if (session()) headers.authorization = "Bearer " + session();
  const res = await fetch(API + path, { method: opts.body ? "POST" : (opts.method || "GET"), headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data.message || "Something went wrong. Try again.");
    e.code = data.error || "http_" + res.status; e.status = res.status;
    if (res.status === 401 && path !== "/api/login" && path !== "/api/account/delete") signedOut();
    throw e;
  }
  return data;
}

// Session no longer valid: keep the shifts on this phone, ask to sign in again.
function signedOut() {
  try { localStorage.removeItem("flexlog.session"); } catch {}
  if (account) { account = { ...account, cloud: false, expired: true }; setAccount(account); }
  showSync(); renderAccount();
}

async function refreshAccount() {
  if (!session() || !navigator.onLine) return;
  try { const { user } = await api("/api/me"); setAccount(user); }
  catch (e) { /* offline or signed out: keep what we know */ }
  showSync(); renderAccount();
}

// Local shifts that came from a different account must not be uploaded to this one.
async function adoptLocalData(userId) {
  const owner = await getMeta("owner");
  if (owner && owner !== userId) {
    await tx("shifts", "readwrite", (s) => { s.clear(); });
  }
  if (owner !== userId) {
    // Everything still on the phone belongs to this account now; send it all once.
    const all = await allShifts();
    await tx("shifts", "readwrite", (s) => { for (const r of all) { r.dirty = 1; s.put(r); } });
    await setMeta("cursor", 0);
  }
  await setMeta("owner", userId);
}

// ---------- Sync ----------
const wire = ({ dirty, ...rest }) => rest;

async function sync() {
  if (syncState.busy) { syncState.again = true; return; }
  if (!session() || !account || !account.cloud || !navigator.onLine) { showSync(); return; }
  syncState.busy = true; syncState.error = ""; showSync();
  try {
    const dirty = (await allShifts()).filter((s) => s.dirty);
    const sent = new Map(dirty.map((s) => [s.id, s.updatedAt]));
    const since = (await getMeta("cursor")) || 0;
    let body;
    try {
      // The server takes up to 500 changes per request; send any extra next time round.
      body = await api("/api/sync", { body: { since, changes: dirty.slice(0, 500).map(wire) } });
      if (dirty.length > 500) syncState.again = true;
    } catch (e) {
      if (e.code === "subscription_required") { setAccount({ ...account, cloud: false }); refreshAccount(); return; }
      if (e.status === 401) return;
      throw e;
    }
    // Re-read: the driver may have saved something while the request was out.
    const local = new Map((await allShifts()).map((s) => [s.id, s]));
    await tx("shifts", "readwrite", (st) => {
      for (const [id, u] of sent) {
        const cur = local.get(id);
        if (cur && cur.updatedAt === u && dirty.slice(0, 500).some((d) => d.id === id)) { cur.dirty = 0; st.put(cur); }
      }
      for (const r of body.changes || []) {
        const cur = local.get(r.id);
        const editedSinceSend = cur && cur.dirty && cur.updatedAt !== sent.get(r.id);
        if (editedSinceSend && cur.updatedAt >= r.updatedAt) continue; // keep the newer local edit
        if (r.deleted) st.delete(r.id); else st.put({ ...r, dirty: 0 });
      }
    });
    await setMeta("cursor", body.cursor || since);
    syncState.last = Date.now();
    await setMeta("lastSync", syncState.last);
    await load();
  } catch (e) {
    syncState.error = navigator.onLine ? "failed" : "";
  } finally {
    syncState.busy = false;
    showSync();
    if (syncState.again) { syncState.again = false; sync(); }
  }
}

function showSync() {
  const b = $("syncBtn"), t = $("syncTxt");
  const time = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  let s = "ok", txt;
  if (!account) { s = "local"; txt = config.available === false ? "On this phone only" : "On this phone only · Back up"; }
  else if (!session()) { s = "error"; txt = "Signed out · tap to sign in"; }
  else if (!account.cloud) { s = "local"; txt = "Cloud backup off · tap to turn on"; }
  else if (syncState.busy) { s = "busy"; txt = "Syncing…"; }
  else if (!navigator.onLine) { s = "pending"; txt = pendingCount ? `Offline · ${pendingCount} to sync` : "Offline · saved on phone"; }
  else if (syncState.error) { s = "error"; txt = `Sync failed · retrying${pendingCount ? ` · ${pendingCount} waiting` : ""}`; }
  else if (pendingCount) { s = "pending"; txt = `${pendingCount} waiting to sync`; }
  else txt = syncState.last ? `Backed up ${time(syncState.last)}` : "Backed up";
  b.dataset.s = s; t.textContent = txt;
  $("sPending").textContent = account && account.cloud ? String(pendingCount) : `${pendingCount} (cloud backup off)`;
  $("sLast").textContent = syncState.last ? new Date(syncState.last).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "Never";
}

window.addEventListener("online", () => { showSync(); refreshAccount().then(sync); });
window.addEventListener("offline", showSync);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
setInterval(sync, SYNC_EVERY_MS);
$("syncBtn").addEventListener("click", () => {
  if (account && session() && account.cloud) sync(); else openSettings();
});

// ---------- App updates ----------
const hadController = "serviceWorker" in navigator && !!navigator.serviceWorker.controller;
let waitingWorker = null;
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data && e.data.type === "VERSION") {
      if (e.source === waitingWorker) {
        $("updVer").textContent = "· version " + e.data.version;
        $("updNotes").textContent = e.data.notes || "";
      } else {
        $("sVer").textContent = e.data.version;
      }
    }
  });
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) location.reload(); // new version took over after "Update now"
  });
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
    const offer = (w) => {
      if (!w || !navigator.serviceWorker.controller) return;
      waitingWorker = w;
      $("update").hidden = false;
      w.postMessage({ type: "GET_VERSION" });
    };
    const watch = (w) => w && w.addEventListener("statechange", () => { if (w.state === "installed") offer(w); });
    if (reg.waiting) offer(reg.waiting);
    watch(reg.installing);
    reg.addEventListener("updatefound", () => watch(reg.installing));
    const check = () => reg.update().catch(() => {});
    setInterval(check, 30 * 60 * 1000);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
    const ctl = navigator.serviceWorker.controller;
    if (ctl) ctl.postMessage({ type: "GET_VERSION" });
  }).catch(() => {});
}
$("updBtn").addEventListener("click", () => {
  if (!waitingWorker) return location.reload();
  $("updBtn").disabled = true; $("updBtn").textContent = "Updating…";
  waitingWorker.postMessage("SKIP_WAITING");
});

// ---------- Helpers ----------
const fmt = (n, d = 0) => n == null || isNaN(n) ? "–" : Number(n).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d });
const num = (v) => { if (v === "" || v == null) return null; const n = Number(String(v).replace(/,/g, "")); return isNaN(n) ? null : n; };
const miles = (s) => s.start != null && s.end != null && s.end >= s.start ? s.end - s.start : null;
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const pd = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
function toast(t) { const e = $("toast"); e.textContent = t; e.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (e.hidden = true), 2200); }

function inRange(s) {
  if (range === "all") return true;
  const d = pd(s.date), now = new Date();
  if (range === "month") return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  if (range === "year") return d.getFullYear() === now.getFullYear();
  return d >= new Date(now.getFullYear(), now.getMonth() - 2, 1);
}
const sorted = () => shifts.slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.start ?? 0) - (b.start ?? 0));

// ---------- Render ----------
function render() {
  document.querySelectorAll("#range .chip").forEach((c) => c.setAttribute("aria-pressed", c.dataset.r === range));
  document.querySelectorAll("#metric .chip").forEach((c) => c.setAttribute("aria-pressed", c.dataset.m === metric));
  const all = sorted(), list = all.filter(inRange);

  const open = all.filter((s) => s.start != null && s.end == null).pop();
  const readings = all.flatMap((s) => [s.start, s.end]).filter((v) => v != null);
  const last = readings.length ? Math.max(...readings) : null;
  $("odo").hidden = last == null;
  $("odoNum").textContent = last == null ? "" : String(last).padStart(6, "0");
  if (open) {
    $("odoLbl").textContent = "Shift in progress";
    $("odoTxt").textContent = `${open.station || ""} · started ${pd(open.date).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}`;
    $("odoBtn").hidden = false;
  } else {
    $("odoLbl").textContent = "Odometer"; $("odoTxt").textContent = "Last recorded reading"; $("odoBtn").hidden = true;
  }

  const P = list.reduce((a, s) => a + (s.parcels || 0), 0);
  const M = list.reduce((a, s) => a + (miles(s) || 0), 0);
  const F = list.reduce((a, s) => a + (s.fuel || 0), 0);
  const worked = list.filter((s) => s.parcels != null || miles(s) != null).length;
  const mpg = F > 0 ? M / (F / UKGAL) : null;
  const figs = [
    ["Parcels", fmt(P)], ["Miles", fmt(M)], ["Shifts", fmt(worked)], ["Parcels / shift", worked ? fmt(P / worked, 1) : "–"],
    ["Fuel litres", fmt(F, 1), "fuel"], ["MPG (UK)", mpg ? fmt(mpg, 1) : "–", "fuel"], ["Miles / parcel", P ? fmt(M / P, 2) : "–"],
    ["Miles / shift", worked ? fmt(M / worked) : "–"],
  ];
  const fg = $("figs"); fg.textContent = "";
  for (const [k, v, c] of figs) { const d = el("div", "fig" + (c ? " " + c : "")); d.append(el("div", "v", v), el("div", "k", k)); fg.append(d); }

  renderMoney(list, all); renderChart(list); renderStations(list); renderLog(list.slice().reverse());
  const dl = $("stnList"); dl.textContent = "";
  [...new Set(all.map((s) => s.station).filter(Boolean))].sort().forEach((s) => { const o = el("option"); o.value = s; dl.append(o); });
}

function renderChart(list) {
  const byM = new Map();
  for (const s of list) {
    const k = s.date.slice(0, 7), o = byM.get(k) || { parcels: 0, miles: 0, fuel: 0, pay: 0 };
    o.parcels += s.parcels || 0; o.miles += miles(s) || 0; o.fuel += s.fuel || 0; o.pay += s.pay || 0; byM.set(k, o);
  }
  const keys = [...byM.keys()].sort(), box = $("chart");
  if (!keys.length) { box.innerHTML = '<div class="empty">No shifts in this period.</div>'; return; }
  const vals = keys.map((k) => byM.get(k)[metric]);
  const max = Math.max(...vals, 1);
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const W = 640, H = 220, L = 44, R = 8, T = 14, B = 26, iw = W - L - R, ih = H - T - B, bw = iw / keys.length;
  const color = metric === "fuel" ? "var(--fuel)" : metric === "pay" ? "var(--good)" : "var(--accent)";
  const lab = (v, d = 0) => (metric === "pay" ? "£" : "") + fmt(v, d);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${metric} by month">`;
  for (let v = 0; v <= top; v += step) {
    const y = T + ih - ih * v / top;
    s += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="var(--line)"/><text x="${L - 6}" y="${y + 4}" text-anchor="end">${lab(v)}</text>`;
  }
  keys.forEach((k, i) => {
    const v = vals[i], h = ih * v / top, x = L + i * bw + bw * .18, y = T + ih - h, mo = MONTHS[+k.slice(5) - 1];
    s += `<rect x="${x}" y="${y}" width="${bw * .64}" height="${h}" rx="3" fill="${color}"><title>${mo} ${k.slice(0, 4)}: ${lab(v, metric === "fuel" ? 1 : metric === "pay" ? 2 : 0)}</title></rect>`;
    if (keys.length <= 14 || i % 2 === 0) s += `<text x="${L + i * bw + bw / 2}" y="${H - 8}" text-anchor="middle">${mo}</text>`;
    if (keys.length <= 8 && v > 0) s += `<text x="${L + i * bw + bw / 2}" y="${y - 4}" text-anchor="middle" style="fill:var(--fg);font-weight:600">${lab(v)}</text>`;
  });
  box.innerHTML = s + "</svg>";
}

function renderStations(list) {
  const m = new Map();
  for (const s of list) { const k = s.station || "—", o = m.get(k) || { n: 0, p: 0, mi: 0 }; o.n++; o.p += s.parcels || 0; o.mi += miles(s) || 0; m.set(k, o); }
  const arr = [...m.entries()].sort((a, b) => b[1].n - a[1].n), box = $("stations");
  box.textContent = "";
  if (!arr.length) { const e = el("div", "empty", "No shifts in this period."); e.style.gridColumn = "1/-1"; box.append(e); return; }
  const mx = arr[0][1].n;
  for (const [k, o] of arr) {
    const bar = el("div", "bar"), i = el("i"); i.style.width = (o.n / mx * 100) + "%"; bar.append(i);
    box.append(el("div", "name", k), el("div", "meta", `${o.n} shifts · ${fmt(o.p)} parcels · ${fmt(o.mi / o.n)} mi avg`), bar);
  }
}

function renderLog(list) {
  const box = $("log"); box.textContent = "";
  if (!list.length) { box.append(el("div", "empty", shifts.length ? "No shifts in this period." : "No shifts yet. Tap “+ Shift” to log your first one.")); return; }
  let cur = null, grp = null;
  for (const s of list) {
    const k = s.date.slice(0, 7);
    if (k !== cur) {
      cur = k; grp = el("div", "month");
      const ms = list.filter((x) => x.date.startsWith(k));
      const h = el("div", "mhead");
      h.append(el("b", null, `${MONTHS[+k.slice(5) - 1]} ${k.slice(0, 4)}`),
        el("span", null, `${ms.length} shifts · ${fmt(ms.reduce((a, x) => a + (x.parcels || 0), 0))} parcels · ${fmt(ms.reduce((a, x) => a + (miles(x) || 0), 0))} mi${ms.some((x) => x.pay != null) ? ` · £${fmt(ms.reduce((a, x) => a + (x.pay || 0), 0), 2)}` : ""}`));
      grp.append(h); box.append(grp);
    }
    const d = pd(s.date), r = el("button", "row"); r.type = "button";
    const dd = el("div", "d", String(d.getDate())); dd.append(el("span", null, d.toLocaleDateString("en-GB", { weekday: "short" })));
    const st = el("div", "s", s.station || "—");
    if (s.start != null && s.end == null) st.append(el("span", "pill", "In progress"));
    if (s.dirty && account && account.cloud) st.append(el("span", "pill wait", "Not synced"));
    const mid = el("div", "mid"); mid.append(st, el("div", "n", s.notes || (s.start != null ? `${fmt(s.start)} → ${s.end != null ? fmt(s.end) : "…"}` : "")));
    const rr = el("div", "r");
    rr.append(el("div", "p", (s.parcels ?? "–") + " parcels"));
    if (s.pay != null) rr.append(el("div", "pay", "£" + fmt(s.pay, 2)));
    rr.append(el("div", null, (miles(s) ?? "–") + " mi"));
    if (s.fuel || s.fuelCost) rr.append(el("div", "f", `Fuel ${s.fuel ? fmt(s.fuel, 1) + " L" : ""}${s.fuel && s.fuelCost ? " · " : ""}${s.fuelCost ? "£" + fmt(s.fuelCost, 2) : ""}`));
    r.append(dd, mid, rr); r.addEventListener("click", () => openForm(s)); grp.append(r);
  }
}

// ---------- Earnings & fuel ----------
// Fuel cost per mile = average price per litre ÷ miles per litre, so it works even
// though fill-ups don't line up with shifts.
function moneyStats(list, all) {
  const paid = list.filter((s) => s.pay != null);
  const pay = paid.reduce((a, s) => a + s.pay, 0);
  const paidParcels = paid.reduce((a, s) => a + (s.parcels || 0), 0);
  const paidMiles = paid.reduce((a, s) => a + (miles(s) || 0), 0);
  const spend = list.reduce((a, s) => a + (s.fuelCost || 0), 0);
  const priced = (l) => l.filter((s) => s.fuel > 0 && s.fuelCost > 0);
  const pricedFills = priced(list).length ? priced(list) : priced(all);
  const litresPriced = pricedFills.reduce((a, s) => a + s.fuel, 0);
  const ppl = litresPriced ? pricedFills.reduce((a, s) => a + s.fuelCost, 0) / litresPriced * 100 : null; // pence per litre
  const milesPer = (l) => { const f = l.reduce((a, s) => a + (s.fuel || 0), 0), m = l.reduce((a, s) => a + (miles(s) || 0), 0); return f > 0 && m > 0 ? m / f : null; };
  const mpl = milesPer(all);   // all-time economy: one month is too short, since fill-ups don't line up with shifts
  const perMile = ppl != null && mpl ? ppl / 100 / mpl : null;                           // £ per mile
  return { pay, paidCount: paid.length, shiftCount: list.length, paidParcels, paidMiles, spend, ppl, mpl, perMile,
    net: perMile != null && paid.length ? pay - paidMiles * perMile : null };
}

function renderMoney(list, all) {
  const m = moneyStats(list, all), box = $("money"), note = $("moneyNote");
  box.textContent = ""; note.textContent = "";
  if (!m.paidCount && !m.spend && m.ppl == null) {
    box.append(el("div", "empty", "Add the pay to each shift, and the price when you fill up, to see your earnings and fuel costs here."));
    return;
  }
  const gbp = (v, d = 2) => v == null || !isFinite(v) ? "–" : (v < 0 ? "−£" : "£") + fmt(Math.abs(v), d);
  const tiles = [
    ["Pay", m.paidCount ? gbp(m.pay) : "–"],
    ["After fuel (est.)", gbp(m.net), m.net != null && m.net < 0 ? "neg" : "net"],
    ["Fuel spend", m.spend ? gbp(m.spend) : "–", "cost"],
    ["Fuel cost / mile", m.perMile != null ? fmt(m.perMile * 100, 1) + "p" : "–", "cost"],
    ["Pay / shift", m.paidCount ? gbp(m.pay / m.paidCount) : "–"],
    ["Pay / parcel", m.paidParcels ? gbp(m.pay / m.paidParcels) : "–"],
    ["Pay / mile", m.paidMiles ? gbp(m.pay / m.paidMiles) : "–"],
    ["Avg fuel price", m.ppl != null ? fmt(m.ppl, 1) + "p/L" : "–", "cost"],
  ];
  for (const [k, v, c] of tiles) { const d = el("div", "m" + (c ? " " + c : "")); d.append(el("div", "v", v), el("div", "k", k)); box.append(d); }
  const bits = [];
  if (m.paidCount < m.shiftCount) bits.push(`Pay is recorded on ${m.paidCount} of ${m.shiftCount} shifts in this period; pay figures use those shifts only.`);
  if (m.perMile != null) bits.push(`Fuel cost per mile uses your average price of ${fmt(m.ppl, 1)}p a litre and ${fmt(m.mpl * UKGAL, 1)} mpg.`);
  else if (m.paidCount) bits.push("Add the price on a fill-up to estimate fuel cost per mile and pay after fuel.");
  note.textContent = bits.join(" ");
}

// Shift form: fuel litres × price = cost. Whichever box was left empty is worked out.
function fuelAuto(changed) {
  const L = $("fFuel"), P = $("fPrice"), C = $("fCost");
  if (changed) changed.classList.remove("auto");
  const isFree = (i) => i.value.trim() === "" || i.classList.contains("auto");
  const set = (i, v) => { i.value = v; i.classList.add("auto"); };
  const l = num(L.value), p = num(P.value), c = num(C.value);
  if (changed !== C && l > 0 && p > 0 && isFree(C)) set(C, (l * p / 100).toFixed(2));
  else if (changed !== P && l > 0 && c > 0 && isFree(P)) set(P, (c / l * 100).toFixed(1));
  else if (changed !== L && p > 0 && c > 0 && isFree(L)) set(L, (c / (p / 100)).toFixed(2));
  const l2 = num(L.value), c2 = num(C.value), p2 = num(P.value);
  $("fFuelCalc").textContent = l2 > 0 && c2 > 0 && p2 > 0
    ? `${fmt(l2, 2)} L at ${fmt(p2, 1)}p = £${fmt(c2, 2)}`
    : "Enter any two and the third is worked out.";
}
function payCalc() {
  const pay = num($("fPay").value), p = num($("fParcels").value);
  const a = num($("fStart").value), b = num($("fEnd").value), mi = a != null && b != null && b >= a ? b - a : null;
  const bits = [];
  if (pay > 0 && p > 0) bits.push(`£${fmt(pay / p, 2)} a parcel`);
  if (pay > 0 && mi) bits.push(`£${fmt(pay / mi, 2)} a mile`);
  $("fPayCalc").textContent = bits.join(" · ");
}
["fFuel", "fPrice", "fCost"].forEach((id) => $(id).addEventListener("input", (e) => fuelAuto(e.target)));
["fPay", "fParcels", "fStart", "fEnd"].forEach((id) => $(id).addEventListener("input", payCalc));

// Nice gridline steps for any metric (parcels, miles, litres, £).
function niceStep(max) {
  const raw = max / 4, pow = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  for (const f of [1, 2, 2.5, 5, 10]) if (f * pow >= raw) return f * pow;
  return 10 * pow;
}

// ---------- Shift form ----------
function openForm(s, finish) {
  editing = s || null; $("fErr").hidden = true;
  $("fTitle").textContent = s ? (finish ? "Finish shift" : "Edit shift") : "New shift";
  const all = sorted();
  const lastReading = all.flatMap((x) => [x.start, x.end]).filter((v) => v != null);
  $("fDate").value = s ? s.date : todayISO();
  $("fStation").value = s ? s.station || "" : (all.length ? all[all.length - 1].station : "");
  $("fStart").value = s ? s.start ?? "" : (lastReading.length ? Math.max(...lastReading) : "");
  $("fEnd").value = s ? s.end ?? "" : "";
  $("fParcels").value = s ? s.parcels ?? "" : "";
  $("fFuel").value = s ? s.fuel ?? "" : "";
  $("fCost").value = s ? s.fuelCost ?? "" : "";
  $("fPrice").value = s ? s.fuelPrice ?? "" : "";
  $("fPay").value = s ? s.pay ?? "" : "";
  ["fFuel", "fPrice", "fCost"].forEach((id) => $(id).classList.remove("auto"));
  const lastPrice = all.filter((x) => x.fuelPrice > 0).pop();
  $("fPrice").placeholder = lastPrice ? "e.g. " + fmt(lastPrice.fuelPrice, 1) : "e.g. 139.9";
  fuelAuto(null); payCalc();
  $("fNotes").value = s ? s.notes || "" : "";
  $("fDel").hidden = !s; $("fDel").textContent = "Delete"; $("fDel").dataset.armed = "";
  calc(); $("scrim").hidden = false;
  setTimeout(() => (finish ? $("fEnd") : $("fDate")).focus(), 50);
}
const closeForm = () => { $("scrim").hidden = true; editing = null; };
function calc() {
  const a = num($("fStart").value), b = num($("fEnd").value), p = num($("fParcels").value);
  $("fCalc").textContent = a != null && b != null ? (b < a ? "End is below start" : `${b - a} miles${p ? ` · ${((b - a) / p).toFixed(2)} mi/parcel` : ""}`) : "";
}
["fStart", "fEnd", "fParcels"].forEach((id) => $(id).addEventListener("input", calc));
$("fCancel").addEventListener("click", closeForm);
$("scrim").addEventListener("click", (e) => { if (e.target === $("scrim")) closeForm(); });
$("addBtn").addEventListener("click", () => openForm(null));
$("odoBtn").addEventListener("click", () => { const o = sorted().filter((s) => s.start != null && s.end == null).pop(); if (o) openForm(o, true); });

$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = (m) => { $("fErr").textContent = m; $("fErr").hidden = false; };
  const doc = editing ? { ...editing } : { id: crypto.randomUUID() };
  doc.date = $("fDate").value; doc.station = $("fStation").value.trim(); doc.notes = $("fNotes").value.trim();
  if (!doc.date) return err("Pick the shift date.");
  if (!doc.station) return err("Enter the station you collected from.");
  const f = { start: "fStart", end: "fEnd", parcels: "fParcels", pay: "fPay", fuel: "fFuel", fuelPrice: "fPrice", fuelCost: "fCost" };
  const names = { fuelCost: "fuel cost", fuelPrice: "fuel price", fuel: "litres", start: "start miles", end: "end miles" };
  for (const k in f) {
    const raw = $(f[k]).value.trim();
    if (raw === "") { doc[k] = null; continue; }
    const n = num(raw);
    if (n == null || n < 0) return err(`Check the ${names[k] || k} value: it must be a number.`);
    doc[k] = n;
  }
  if (doc.start != null && doc.end != null && doc.end < doc.start) return err("End miles is lower than start miles.");
  if (doc.fuelPrice != null && (doc.fuelPrice < 50 || doc.fuelPrice > 400)) return err("Enter the fuel price in pence per litre, for example 139.9.");
  const wasEdit = !!editing;
  try { await saveLocal(doc); closeForm(); toast(wasEdit ? "Shift updated" : "Shift saved"); }
  catch { err("Could not save on this phone. Check storage space and try again."); }
});
$("fDel").addEventListener("click", async () => {
  const b = $("fDel");
  if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Tap again to delete"; return; }
  await saveLocal({ ...editing, deleted: 1 }); closeForm(); toast("Shift deleted");
});

// ---------- Account sheet ----------
let authMode = "new";
const showErr = (id, msg) => { $(id).textContent = msg || ""; $(id).hidden = !msg; };
const longDate = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

function renderAccount() {
  const signedIn = !!(account && session());
  const noCloud = config.available === false && !signedIn;
  $("noCloud").hidden = !noCloud;
  $("authForm").hidden = signedIn || noCloud;
  $("acctBox").hidden = !signedIn;
  $("outBtn").hidden = !signedIn;
  $("delBox").hidden = !signedIn;
  $("accTitle").textContent = signedIn ? "Account" : "Cloud backup";
  $("priceLbl").textContent = config.priceLabel || "";
  $("tabNew").setAttribute("aria-selected", authMode === "new");
  $("tabIn").setAttribute("aria-selected", authMode === "in");
  $("aSubmit").textContent = authMode === "new" ? "Create account" : "Sign in";
  $("aPass").autocomplete = authMode === "new" ? "new-password" : "current-password";
  $("aHint").textContent = authMode === "new"
    ? "At least 8 characters. Shifts already on this phone are added to your account."
    : (account && account.expired ? "Your sign-in has expired. Sign in again to keep backing up." : "Shifts already on this phone are added to your account.");
  if (!signedIn && account && account.email && !$("aEmail").value) $("aEmail").value = account.email;
  if (!signedIn) return;

  $("accEmail").textContent = account.email;
  const card = $("cloudCard"), sub = $("subBtn");
  sub.hidden = false; sub.disabled = false;
  if (account.comped) {
    card.dataset.s = "on"; $("cloudTitle").textContent = "Cloud backup on";
    $("cloudSub").textContent = "Owner account, no subscription needed."; sub.hidden = true;
  } else if (account.cloud) {
    card.dataset.s = account.status === "past_due" ? "warn" : "on";
    $("cloudTitle").textContent = account.status === "past_due" ? "Payment problem" : "Cloud backup on";
    $("cloudSub").textContent = account.status === "past_due"
      ? "Your last payment didn't go through. Update your card to keep backing up."
      : account.periodEnd ? `Renews ${longDate(account.periodEnd)}` : "Subscription active";
    sub.textContent = account.status === "past_due" ? "Update card" : "Manage";
    sub.dataset.act = "portal";
  } else {
    card.dataset.s = "off"; $("cloudTitle").textContent = "Cloud backup off";
    $("cloudSub").textContent = account.status === "canceled"
      ? "Your subscription has ended. Shifts are kept on this phone; your cloud copy is kept but not updated."
      : `Shifts are kept on this phone only.${config.priceLabel ? " Back them up for " + config.priceLabel + "." : ""}`;
    if (config.billing) { sub.textContent = "Subscribe"; sub.dataset.act = "checkout"; }
    else { sub.hidden = true; $("cloudSub").textContent += " Subscriptions aren't available yet."; }
  }
}

async function openSettings() {
  showErr("aErr"); showErr("bErr"); showErr("outErr"); showErr("dErr");
  $("outBtn").textContent = "Sign out"; $("outBtn").dataset.armed = "";
  showSync(); renderAccount(); $("setScrim").hidden = false;
  refreshAccount();
}
$("setBtn").addEventListener("click", openSettings);
$("sClose").addEventListener("click", () => { $("setScrim").hidden = true; });
$("setScrim").addEventListener("click", (e) => { if (e.target === $("setScrim")) $("setScrim").hidden = true; });
$("tabNew").addEventListener("click", () => { authMode = "new"; showErr("aErr"); renderAccount(); });
$("tabIn").addEventListener("click", () => { authMode = "in"; showErr("aErr"); renderAccount(); });

$("authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("aEmail").value.trim(), password = $("aPass").value;
  if (!email) return showErr("aErr", "Enter your email address.");
  if (authMode === "new" && password.length < 8) return showErr("aErr", "Use a password of at least 8 characters.");
  if (!navigator.onLine) return showErr("aErr", "You're offline. Connect to the internet to " + (authMode === "new" ? "create an account." : "sign in."));
  $("aSubmit").disabled = true; showErr("aErr");
  try {
    const r = await api(authMode === "new" ? "/api/register" : "/api/login", { body: { email, password } });
    setPref("session", r.token);
    await adoptLocalData(r.user.id);
    setAccount(r.user); $("aPass").value = "";
    await load(); renderAccount();
    toast(authMode === "new" ? "Account created" : "Signed in");
    sync();
  } catch (err) { showErr("aErr", err.message); }
  finally { $("aSubmit").disabled = false; }
});

$("subBtn").addEventListener("click", async () => {
  const b = $("subBtn"); b.disabled = true; showErr("bErr");
  try {
    const { url } = await api(b.dataset.act === "portal" ? "/api/billing/portal" : "/api/billing/checkout", { body: { returnUrl: APP_URL } });
    location.href = url;
  } catch (err) { showErr("bErr", navigator.onLine ? err.message : "You're offline. Connect to the internet to continue."); b.disabled = false; }
});

$("outBtn").addEventListener("click", async () => {
  const b = $("outBtn");
  const unsynced = (await allShifts()).filter((s) => s.dirty && !s.deleted).length;
  if (!b.dataset.armed) {
    b.dataset.armed = "1"; b.textContent = "Tap again to sign out";
    showErr("outErr", unsynced
      ? `${unsynced} shift${unsynced === 1 ? " isn't" : "s aren't"} in the cloud. Signing out removes ${unsynced === 1 ? "it" : "them"} from this phone for good. Export CSV first if you want to keep a copy.`
      : "Signing out removes your shifts from this phone. Your cloud copy stays safe.");
    return;
  }
  try { await api("/api/logout", { body: {} }); } catch {}
  try { localStorage.removeItem("flexlog.session"); } catch {}
  await tx("shifts", "readwrite", (s) => { s.clear(); });
  await setMeta("owner", null); await setMeta("cursor", 0); await setMeta("lastSync", 0);
  syncState.last = 0; setAccount(null);
  await load(); $("setScrim").hidden = true; toast("Signed out");
});

$("delForm").addEventListener("submit", async (e) => {
  e.preventDefault(); showErr("dErr");
  try {
    await api("/api/account/delete", { body: { password: $("dPass").value } });
    try { localStorage.removeItem("flexlog.session"); } catch {}
    await setMeta("owner", null); await setMeta("cursor", 0);
    // Keep the shifts on this phone, as free local data.
    const all = await allShifts();
    await tx("shifts", "readwrite", (s) => { for (const r of all) { r.dirty = 1; s.put(r); } });
    setAccount(null); $("dPass").value = ""; $("delBox").open = false;
    await load(); renderAccount(); toast("Account deleted");
  } catch (err) { showErr("dErr", err.message); }
});

$("sCsv").addEventListener("click", () => {
  const q = (v) => { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const rows = [["date","station","start_miles","end_miles","miles","parcels","pay_gbp","fuel_litres","fuel_price_ppl","fuel_cost_gbp","notes"]];
  for (const s of sorted()) rows.push([s.date, s.station, s.start, s.end, miles(s), s.parcels, s.pay, s.fuel, s.fuelPrice, s.fuelCost, s.notes]);
  const url = URL.createObjectURL(new Blob([rows.map((r) => r.map(q).join(",")).join("\n")], { type: "text/csv" }));
  const a = el("a"); a.href = url; a.download = `flex-log-${todayISO()}.csv`; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

document.getElementById("range").addEventListener("click", (e) => { const c = e.target.closest(".chip"); if (c) { range = c.dataset.r; setPref("range", range); render(); } });
document.getElementById("metric").addEventListener("click", (e) => { const c = e.target.closest(".chip"); if (c) { metric = c.dataset.m; setPref("metric", metric); render(); } });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeForm(); $("setScrim").hidden = true; } });

// ---------- Start ----------
(async () => {
  syncState.last = (await getMeta("lastSync")) || 0;
  await load();
  try { config = JSON.parse(localStorage.getItem("flexlog.config")) || config; } catch {}
  try {
    const res = await fetch(API + "/api/config");
    let c = null;
    try { c = res.ok ? await res.json() : null; } catch {}
    // A reply that isn't the API's means this site has no cloud API
    // (e.g. GitHub Pages with no Worker address set).
    config = c && typeof c.billing === "boolean" ? { ...c, available: true } : { billing: false, priceLabel: "", available: false };
    try { localStorage.setItem("flexlog.config", JSON.stringify(config)); } catch {}
  } catch { /* offline: keep what we knew */ }
  showSync();
  const params = new URLSearchParams(location.search);
  const back = params.get("checkout");
  if (back) history.replaceState(null, "", location.pathname);
  await refreshAccount();
  if (back === "success") {
    toast("Thanks! Turning on cloud backup…");
    // Stripe confirms the payment by webhook; give it a few seconds to arrive.
    for (let i = 0; i < 10 && account && !account.cloud; i++) { await new Promise((r) => setTimeout(r, 1500)); await refreshAccount(); }
    if (account && account.cloud) toast("Cloud backup is on");
  }
  sync();
})();
})();
