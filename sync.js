// sync.js - بيربط index.html الحالي بقاعدة Supabase المشتركة من غير تغيير كود الواجهة.
// لازم يتحمّل بعد سكربت الصفحة الأساسي وبعد cloud.js
(function () {
  if (typeof Cloud === "undefined" || !Cloud.sb) { console.warn("sync: ظبّط SUPABASE_URL و SUPABASE_KEY في cloud.js"); return; }
  var sb = Cloud.sb, KINDS = ["assets", "records", "maintenance", "faults", "settings"], DK = "ac_fleet_data", QK = "ac-sync-queue";
  var lastErr = "", busy = false, applying = false, user = null, subscribed = false, err = false;
  function sj(o) { return JSON.stringify(o, function (k, v) { if (v && typeof v === "object" && !Array.isArray(v)) { var s = {}; Object.keys(v).sort().forEach(function (x) { s[x] = v[x]; }); return s; } return v; }); }
  function jp(s, d) { try { var v = JSON.parse(s); return v == null ? d : v; } catch (e) { return d; } }
  var queue = jp(localStorage.getItem(QK), []);
  var _set = Storage.prototype.setItem;
  function persist() { _set.call(localStorage, QK, JSON.stringify(queue)); }
  function toMap(d) { var m = {}; KINDS.forEach(function (k) { (d[k] || []).forEach(function (x) { m[k + "|" + x.id] = x; }); }); return m; }
  var lastMap = toMap(data);

  // أي حفظ بتعمله الصفحة في المتصفح بيتحول لطابور مزامنة
  Storage.prototype.setItem = function (k, v) {
    _set.apply(this, arguments);
    if (k === DK && !applying) { try { track(JSON.parse(v)); } catch (e) {} }
  };
  function kindOf(k) { return k.slice(0, k.indexOf("|")); }
  function track(d) {
    var n = toMap(d), k;
    for (k in n) if (!lastMap[k] || sj(lastMap[k]) !== sj(n[k])) queue.push({ op: "up", kind: kindOf(k), id: String(n[k].id), payload: n[k] });
    for (k in lastMap) if (!n[k]) queue.push({ op: "del", kind: kindOf(k), id: String(lastMap[k].id) });
    lastMap = n; persist(); setBadge(); flush();
  }

  // ----- شريط الحالة -----
  var badge = document.createElement("div");
  badge.style.cssText = "position:fixed;bottom:10px;left:10px;z-index:50;background:var(--panel);color:var(--muted);border:1px solid var(--border);border-radius:20px;padding:5px 12px;font-size:11px;display:flex;gap:10px;align-items:center";
  document.body.appendChild(badge);
  function setBadge() {
    var c = "var(--green)", t;
    if (!user) { c = "var(--amber)"; t = "غير مسجّل دخول"; }
    else if (!navigator.onLine) { c = "var(--amber)"; t = "بدون إنترنت" + (queue.length ? " · " + queue.length + " تعديل منتظر" : ""); }
    else if (err) { c = "var(--red)"; t = "خطأ في المزامنة" + (lastErr ? " (" + lastErr.slice(0, 40) + ")" : ""); }
    else if (queue.length) { c = "var(--amber)"; t = "جارٍ المزامنة (" + queue.length + ")"; }
    else t = "متزامن";
    badge.innerHTML = '<span style="color:' + c + '">●</span><span>' + t + "</span>" + (user ? '<a href="#" id="so" style="color:var(--blue)">خروج</a>' : "");
    var so = document.getElementById("so"); if (so) so.onclick = function (e) { e.preventDefault(); sb.auth.signOut().then(function () { location.reload(); }); };
  }

  // ----- شاشة تسجيل الدخول -----
  var ov = document.createElement("div"); ov.className = "mb"; ov.style.zIndex = 60;
  ov.innerHTML = '<div class="md" style="width:min(380px,100%)"><h3>تسجيل الدخول · Login</h3><form class="fg" id="sl"><label class="w">Email<input name="e" type="email" required autocomplete="username"></label><label class="w">Password<input name="p" type="password" required autocomplete="current-password"></label><div class="w" id="sm" style="color:var(--ac);font-size:12px"></div><button class="b p w" type="submit">دخول</button></form></div>';
  ov.querySelector("#sl").onsubmit = function (e) {
    e.preventDefault(); var f = e.target, m = ov.querySelector("#sm"); m.textContent = "";
    sb.auth.signInWithPassword({ email: f.e.value.trim(), password: f.p.value }).then(function (r) { if (r.error) m.textContent = "الإيميل أو الباسورد غلط"; });
  };

  // ----- الرفع والتنزيل -----
  async function flush() {
    if (busy || !user || !navigator.onLine) return;
    busy = true;
    try {
      while (queue.length) {
        var j = queue[0], r;
        if (j.op === "up") r = await sb.from("fleet_items").upsert({ kind: j.kind, id: j.id, payload: j.payload, updated_at: new Date().toISOString() });
        else r = await sb.from("fleet_items").delete().eq("kind", j.kind).eq("id", j.id);
        if (r.error) throw r.error;
        queue.shift(); persist();
      }
      err = false;
    } catch (e) { err = true; lastErr = String((e && e.message) || e); console.warn("sync flush", e); }
    busy = false; setBadge();
  }
  async function pull() {
    if (!user || queue.length || !navigator.onLine) return;
    if (document.querySelector(".mb")) { setTimeout(pull, 3000); return; } // ما نبدّلش البيانات والمستخدم بيعدّل
    try {
      var r = await sb.from("fleet_items").select("kind,id,payload");
      if (r.error) throw r.error;
      if (!r.data.length) { // أول تشغيل: ارفع الماكينات الموجودة
        KINDS.forEach(function (k) { (data[k] || []).forEach(function (x) { queue.push({ op: "up", kind: k, id: String(x.id), payload: x }); }); });
        persist(); flush(); return;
      }
      var nd = { assets: [], records: [], maintenance: [], faults: [], settings: [] };
      r.data.forEach(function (x) { if (nd[x.kind]) nd[x.kind].push(x.payload); });
      if (!nd.assets.length) nd.assets = data.assets;
      if (!nd.settings.length) { nd.settings = data.settings || []; nd.settings.forEach(function (x) { queue.push({ op: "up", kind: "settings", id: String(x.id), payload: x }); }); persist(); setTimeout(flush, 0); }
      nd.assets.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
      if (sj(toMap(nd)) !== sj(toMap(data))) {
        applying = true; data = nd; localStorage.setItem(DK, JSON.stringify(nd)); applying = false;
        lastMap = toMap(nd); renderAll();
      }
      err = false;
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
    if (!user) { document.body.appendChild(ov); setBadge(); return; }
    if (ov.parentNode) ov.remove();
    setBadge(); await flush(); await pull(); subscribe();
  }
  sb.auth.onAuthStateChange(function (ev) { if (ev === "SIGNED_IN" && !user) start(); });
  window.addEventListener("online", function () { setBadge(); flush().then(pull); });
  window.addEventListener("offline", setBadge);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) flush().then(pull); });
  setInterval(function () { flush().then(pull); }, 45000);

  try { // تحديث نصوص «تخزين محلي» في الواجهة
    I18N.en.sideText = "Shared cloud data · works offline"; I18N.en.localNote = "Data synced across all team devices";
    I18N.ar.sideText = "بيانات مشتركة · تعمل بدون إنترنت"; I18N.ar.localNote = "البيانات متزامنة بين كل أجهزة الفريق";
    translateUI();
  } catch (e) {}
  window.SyncTools = {
    info: function () { return { email: user && user.email, queue: queue.length, err: err ? lastErr : "", online: navigator.onLine }; },
    // يخلّي السحابة نسخة طبق الأصل من بيانات الجهاز ده (بما فيها حذف اللي مش موجود عندك)
    pushAll: async function () {
      if (!user || !navigator.onLine) return false;
      KINDS.forEach(function (k) { (data[k] || []).forEach(function (x) { queue.push({ op: "up", kind: k, id: String(x.id), payload: x }); }); });
      var r = await sb.from("fleet_items").select("kind,id"), lm = toMap(data);
      if (!r.error) r.data.forEach(function (x) { if (!lm[x.kind + "|" + x.id]) queue.push({ op: "del", kind: x.kind, id: x.id }); });
      persist(); setBadge(); await flush(); return queue.length === 0;
    },
    pullNow: async function () { await flush(); await pull(); }
  };
  start();
})();
