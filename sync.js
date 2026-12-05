// sync.js - مزامنة آمنة مع Supabase: صلاحيات + دمج تعارضات + طابور تعديلات ما بيضيعش
// لازم يتحمّل بعد سكربت الصفحة الأساسي وبعد cloud.js
(function () {
  if (typeof Cloud === "undefined" || !Cloud.sb) { console.warn("sync: ظبّط SUPABASE_URL و SUPABASE_KEY في cloud.js"); return; }
  var sb = Cloud.sb, KINDS = ["assets", "records", "maintenance", "faults", "settings"], DK = "ac_fleet_data";
  var QK = "ac-sync-queue", RK = "ac-sync-revs", FK = "ac-sync-failed", CK = "ac-sync-conflicts", PK = "ac-sync-role";
  var PERM = { "42501": 1, "22023": 1, "23514": 1, "22P02": 1, "23502": 1 }; // أخطاء دايمة: مفيش فايدة من إعادة المحاولة
  var lastErr = "", busy = false, applying = false, user = null, role = null, subscribed = false, err = false;
  var _set = Storage.prototype.setItem;
  function put(k, v) { _set.call(localStorage, k, JSON.stringify(v)); }
  function jp(s, d) { try { var v = JSON.parse(s); return v == null ? d : v; } catch (e) { return d; } }
  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
  function sj(o) { return JSON.stringify(o, function (k, v) { if (v && typeof v === "object" && !Array.isArray(v)) { var s = {}; Object.keys(v).sort().forEach(function (x) { s[x] = v[x]; }); return s; } return v; }); }
  function note(m) { try { toast(m); } catch (e) {} }
  var queue = jp(localStorage.getItem(QK), []), revs = jp(localStorage.getItem(RK), {}), failed = jp(localStorage.getItem(FK), []), conflicts = jp(localStorage.getItem(CK), []);
  queue.forEach(function (j) { j.k = j.k || (j.kind + "|" + j.id); j.sending = false; });
  function persist() { put(QK, queue); }
  function toMap(d) { var m = {}; KINDS.forEach(function (k) { (d[k] || []).forEach(function (x) { m[k + "|" + x.id] = x; }); }); return m; }
  // لازم نسخ مستقلة: الواجهة بتعدّل العناصر في مكانها، ولو شاركنا نفس الكائنات التعديل ما يتلقطش
  function snap(d) { var m = toMap(d), o = {}; Object.keys(m).forEach(function (k) { o[k] = clone(m[k]); }); return o; }
  var lastMap = snap(data), synced = {}; // synced = آخر نسخة معروف إنها متطابقة مع السحابة (أساس الدمج)
  (function () { var qk = {}; queue.forEach(function (j) { qk[j.k] = 1; }); var tm = toMap(data); Object.keys(tm).forEach(function (k) { if (!qk[k]) synced[k] = clone(tm[k]); }); })();

  // ----- تجميع التعديلات في الطابور (آخر تعديل لكل عنصر بس، من غير تكرار) -----
  function enq(op, key, payload) {
    var cut = key.indexOf("|"), kind = key.slice(0, cut), id = key.slice(cut + 1), e = null, i;
    for (i = 0; i < queue.length; i++) if (queue[i].k === key) { e = queue[i]; break; }
    if (e) {
      e.v = (e.v || 0) + 1;
      if (op === "up") { if (e.op === "del") e.base = clone(synced[key]) || null; e.op = "up"; e.payload = payload; }
      else if (e.op === "up" && !e.sending && revs[key] == null && !e.base && !synced[key]) queue.splice(i, 1); // اتعمل واتحذف قبل ما يوصل للسحابة
      else { e.op = "del"; delete e.payload; }
    } else queue.push(op === "up" ? { k: key, op: "up", kind: kind, id: id, payload: payload, base: clone(synced[key]) || null, v: 0 } : { k: key, op: "del", kind: kind, id: id, v: 0 });
  }
  Storage.prototype.setItem = function (k, v) {
    _set.apply(this, arguments);
    if (k === DK && !applying) { try { track(JSON.parse(v)); } catch (e) {} }
  };
  function track(d) {
    var n = toMap(d), k;
    for (k in n) if (!lastMap[k] || sj(lastMap[k]) !== sj(n[k])) enq("up", k, clone(n[k]));
    for (k in lastMap) if (!n[k]) enq("del", k);
    lastMap = n; persist(); setBadge(); flush();
  }

  // ----- دمج التعارضات على مستوى الخانة -----
  function merge(base, mine, theirs) {
    var ks = {}, out = {}, c = [];
    [base, mine, theirs].forEach(function (o) { if (o) Object.keys(o).forEach(function (k) { ks[k] = 1; }); });
    Object.keys(ks).forEach(function (k) {
      var b = base ? base[k] : undefined, m = mine ? mine[k] : undefined, t = theirs ? theirs[k] : undefined, mc = sj(m) !== sj(b), tc = sj(t) !== sj(b), v;
      if (!tc) v = m; else if (!mc) v = t; else if (sj(m) === sj(t)) v = m;
      else if (k === "hours" && typeof m === "number" && typeof t === "number") v = Math.max(m, t); // ساعات التشغيل ما بترجعش لورا
      else { v = m; c.push(k); }
      if (v !== undefined) out[k] = v;
    });
    return { v: out, c: c };
  }
  function logC(j, fields) { conflicts.push({ ts: Date.now(), k: j.k, f: fields }); conflicts = conflicts.slice(-30); put(CK, conflicts); }
  function applyLocal(kind, id, p) {
    var arr = data[kind] || (data[kind] = []), o = arr.find(function (x) { return String(x.id) === id; });
    if (o) { Object.keys(o).forEach(function (k) { delete o[k]; }); Object.assign(o, clone(p)); } else arr.push(clone(p));
    applying = true; _set.call(localStorage, DK, JSON.stringify(data)); applying = false;
    lastMap = snap(data); try { renderAll(); } catch (e) {}
  }

  // ----- شريط الحالة -----
  var st = document.createElement("style");
  st.textContent = "#syncb{position:fixed;bottom:10px;inset-inline-start:10px;z-index:50;background:var(--cd);color:var(--mu);border:1px solid var(--ln);border-radius:20px;padding:5px 12px;font-size:11px;display:flex;gap:10px;align-items:center;max-width:calc(100vw - 20px)}@media(max-width:700px){#syncb{bottom:calc(78px + env(safe-area-inset-bottom))}}";
  document.head.appendChild(st);
  var badge = document.createElement("div"); badge.id = "syncb"; document.body.appendChild(badge);
  function setBadge() {
    var c = "var(--ok)", t;
    if (!user) { c = "var(--wa)"; t = "غير مسجّل دخول"; }
    else if (!role) { c = "var(--wa)"; t = lastErr ? "تعذر تحديد الصلاحية (" + lastErr.slice(0, 40) + ")" : "حسابك مش مضاف لفريق العمل، اطلب من المدير"; }
    else if (!navigator.onLine) { c = "var(--wa)"; t = "بدون إنترنت" + (queue.length ? " · " + queue.length + " تعديل منتظر" : ""); }
    else if (err) { c = "var(--ac)"; t = "خطأ في المزامنة" + (lastErr ? " (" + lastErr.slice(0, 40) + ")" : ""); }
    else if (failed.length) { c = "var(--wa)"; t = failed.length + " تعديل مرفوض (راجع الإعدادات)"; }
    else if (queue.length) { c = "var(--wa)"; t = "جارٍ المزامنة (" + queue.length + ")"; }
    else t = "متزامن";
    badge.innerHTML = '<span style="color:' + c + '">●</span><span>' + t + "</span>" + (user ? '<a href="#" id="so" style="color:var(--pr)">خروج</a>' : "");
    var so = document.getElementById("so"); if (so) so.onclick = function (e) { e.preventDefault(); sb.auth.signOut().then(function () { location.reload(); }); };
  }

  // ----- شاشة تسجيل الدخول -----
  var ov = document.createElement("div"); ov.className = "mb"; ov.style.zIndex = 60;
  ov.innerHTML = '<div class="md" style="width:min(380px,100%)"><h3>تسجيل الدخول · Login</h3><p class="mu" style="margin:0 0 12px">سجّل دخولك مرة واحدة وهتفضل مسجّل على الجهاز ده.</p><form class="fg" id="sl"><label class="w">Email<input name="e" type="email" inputmode="email" autocapitalize="off" autocomplete="username" required></label><label class="w">Password<input name="p" type="password" autocomplete="current-password" required></label><label class="w chk"><input type="checkbox" id="sp"> إظهار الباسورد</label><div class="w" id="sm" style="color:var(--ac);font-size:12px"></div><button class="b p w" type="submit">دخول</button></form></div>';
  try { var le = localStorage.getItem("ac-last-email"); if (le) ov.querySelector("[name=e]").value = le; } catch (e) {} // الإيميل بيتفتكر على الجهاز بس، مش مكتوب في الكود
  ov.querySelector("#sp").onchange = function () { ov.querySelector("[name=p]").type = this.checked ? "text" : "password"; };
  ov.querySelector("#sl").onsubmit = function (e) {
    e.preventDefault(); var f = e.target, m = ov.querySelector("#sm"); m.textContent = "";
    sb.auth.signInWithPassword({ email: f.e.value.trim(), password: f.p.value }).then(function (r) {
      if (r.error) m.textContent = /invalid/i.test(r.error.message || "") ? "الإيميل أو الباسورد غلط" : "تعذر الدخول: " + (r.error.message || "");
      else { try { _set.call(localStorage, "ac-last-email", f.e.value.trim()); } catch (x) {} }
    });
  };

  // ----- الرفع -----
  function dead(j, e) { failed.push({ k: j.k, op: j.op, kind: j.kind, id: j.id, payload: j.payload, msg: String((e && e.message) || e), ts: Date.now() }); failed = failed.slice(-100); put(FK, failed); }
  async function send(j) {
    j.sending = true; var v0 = j.v || 0;
    try {
      if (j.op === "del") {
        var d = await sb.rpc("delete_item", { p_kind: j.kind, p_id: j.id });
        if (d.error) { if (PERM[d.error.code]) { dead(j, d.error); return "done"; } throw d.error; }
        if ((j.v || 0) !== v0) return "again";
        delete revs[j.k]; delete synced[j.k]; put(RK, revs); return "done";
      }
      if (j.kind === "assets" && role === "operator") { // المشغّل بيحدّث ساعات التشغيل والحالة بس (عن طريق دالة مخصوصة)
        var o = await sb.rpc("ops_update_asset", { p_id: j.id, p_hours: (j.payload.hours === "" || j.payload.hours == null) ? null : Number(j.payload.hours), p_status: j.payload.status || null });
        if (o.error) { if (PERM[o.error.code]) { dead(j, o.error); return "done"; } throw o.error; }
        if ((j.v || 0) !== v0) return "again";
        revs[j.k] = o.data.rev; synced[j.k] = clone(o.data.payload); put(RK, revs); return "done";
      }
      for (var n = 0; n < 5; n++) {
        var rv = revs[j.k], r = await sb.rpc("save_item", { p_kind: j.kind, p_id: j.id, p_payload: j.payload, p_base_rev: rv == null ? null : rv, p_force: !!j.force });
        if (r.error) { if (PERM[r.error.code]) { dead(j, r.error); return "done"; } throw r.error; }
        var x = r.data;
        if ((j.v || 0) !== v0) { if (x.ok) { revs[j.k] = x.rev; put(RK, revs); } return "again"; } // اتعدّل أثناء الإرسال: ابعته تاني
        if (x.ok) { revs[j.k] = x.rev; synced[j.k] = clone(j.payload); delete j.force; put(RK, revs); return "done"; }
        var m = merge(j.base, j.payload, x.payload);
        j.payload = m.v; j.base = clone(x.payload); revs[j.k] = x.rev; put(RK, revs);
        if (m.c.length) { logC(j, m.c); note("تعارض في " + j.id + ": اتدمج تلقائيًا وتعديلك هو اللي اتحفظ في الخانات المتعارضة"); } else note("تم دمج تعديلات من جهاز تاني في " + j.id);
        applyLocal(j.kind, j.id, m.v); persist();
      }
      throw new Error("conflict loop");
    } finally { j.sending = false; }
  }
  async function flush() {
    if (busy || !user || !role || !navigator.onLine) return;
    busy = true;
    try {
      while (queue.length) { var j = queue[0], r = await send(j); if (r === "done") { var ix = queue.indexOf(j); if (ix >= 0) queue.splice(ix, 1); persist(); } }
      err = false; lastErr = "";
    } catch (e) { err = true; lastErr = String((e && e.message) || e); console.warn("sync flush", e); }
    busy = false; setBadge();
  }

  // ----- التنزيل -----
  async function pull() {
    if (!user || !role || queue.length || !navigator.onLine) return;
    if (document.querySelector(".mb")) { setTimeout(pull, 3000); return; } // ما نبدّلش البيانات والمستخدم بيعدّل
    try {
      var r = await sb.from("fleet_items").select("kind,id,payload,rev");
      if (r.error) throw r.error;
      if (queue.length) return; // حصل تعديل أثناء التحميل: ما نكتبش فوقه
      if (!r.data.length) { // سحابة فاضية: المدير يرفع بياناته
        if (role === "admin") { KINDS.forEach(function (k) { (data[k] || []).forEach(function (x) { enq("up", k + "|" + x.id, clone(x)); }); }); persist(); flush(); }
        return;
      }
      var nd = { assets: [], records: [], maintenance: [], faults: [], settings: [] }, rv = {};
      r.data.forEach(function (x) { if (nd[x.kind]) { nd[x.kind].push(x.payload); rv[x.kind + "|" + x.id] = x.rev; } });
      revs = rv; put(RK, revs);
      if (!nd.assets.length) nd.assets = data.assets;
      if (!nd.settings.length) { nd.settings = data.settings || []; if (role === "admin") nd.settings.forEach(function (x) { enq("up", "settings|" + x.id, clone(x)); }); persist(); setTimeout(flush, 0); }
      nd.assets.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
      var tm = toMap(nd); synced = {}; Object.keys(tm).forEach(function (k) { synced[k] = clone(tm[k]); });
      if (sj(tm) !== sj(toMap(data))) {
        applying = true; data = nd; _set.call(localStorage, DK, JSON.stringify(nd)); applying = false;
        lastMap = snap(nd); renderAll();
      }
      err = false; lastErr = "";
    } catch (e) { err = true; lastErr = String((e && e.message) || e); console.warn("sync pull", e); }
    setBadge();
  }
  var tmr; function later() { clearTimeout(tmr); tmr = setTimeout(pull, 600); }
  function subscribe() {
    if (subscribed) return; subscribed = true;
    sb.channel("fleet-items").on("postgres_changes", { event: "*", schema: "public", table: "fleet_items" }, later).subscribe();
  }
  async function start() {
    var s = await sb.auth.getSession(); user = s.data.session && s.data.session.user;
    if (!user) { document.body.appendChild(ov); setBadge(); setTimeout(function () { var f = ov.querySelector('[name=e]'); (f.value ? ov.querySelector('[name=p]') : f).focus(); }, 60); return; }
    if (ov.parentNode) ov.remove();
    var rr = await sb.rpc("my_role");
    if (rr.error) { lastErr = String(rr.error.message || rr.error); var c = jp(localStorage.getItem(PK), null); role = c && c.e === user.email ? c.r : null; }
    else { role = rr.data || null; lastErr = ""; put(PK, { e: user.email, r: role }); }
    setBadge(); try { renderAll(); } catch (e) {}
    await flush(); await pull(); subscribe();
  }
  sb.auth.onAuthStateChange(function (ev) { if (ev === "SIGNED_IN" && !user) start(); });
  window.addEventListener("online", function () { setBadge(); flush().then(pull); });
  window.addEventListener("offline", setBadge);
  window.addEventListener("beforeunload", function (e) { if (queue.length) { e.preventDefault(); e.returnValue = ""; } });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) flush().then(pull); });
  setInterval(function () { flush().then(pull); }, 45000);
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}

  window.SyncTools = {
    role: function () { return role; },
    info: function () { return { email: user && user.email, role: role, queue: queue.length, failed: failed.length, conflicts: conflicts.length, err: err ? lastErr : "", online: navigator.onLine }; },
    conflictList: function () { return conflicts.slice(-5).reverse(); },
    retryFailed: function () { var f = failed; failed = []; put(FK, failed); f.forEach(function (x) { if (x.op === "up") enq("up", x.k, x.payload); else enq("del", x.k); }); persist(); setBadge(); return flush(); },
    clearFailed: function () { failed = []; put(FK, failed); setBadge(); },
    // يخلّي السحابة نسخة طبق الأصل من بيانات الجهاز ده (للمدير فقط)
    pushAll: async function () {
      if (!user || role !== "admin" || !navigator.onLine) return false;
      KINDS.forEach(function (k) { (data[k] || []).forEach(function (x) { var key = k + "|" + x.id; enq("up", key, clone(x)); queue.forEach(function (j) { if (j.k === key) j.force = true; }); }); });
      var r = await sb.from("fleet_items").select("kind,id"), lm = toMap(data);
      if (!r.error) r.data.forEach(function (x) { var key = x.kind + "|" + x.id; if (!lm[key]) enq("del", key); });
      persist(); setBadge(); await flush(); return queue.length === 0;
    },
    pullNow: async function () { await flush(); await pull(); },
    // تحقق حقيقي من باسورد حساب المستخدم الحالي (للعمليات الحساسة زي حذف كمبريسور)
    verifyPassword: async function (pw) { if (!user || !navigator.onLine) return null; var r = await sb.auth.signInWithPassword({ email: user.email, password: pw }); return !r.error; }
  };
  setBadge(); start();
})();
