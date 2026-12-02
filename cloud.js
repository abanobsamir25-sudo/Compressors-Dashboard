// cloud.js - الاتصال بقاعدة البيانات المشتركة (Supabase) + طابور أوفلاين للقراءات
const SUPABASE_URL = "https://ikzwgzgqxvytxnxofimn.supabase.co";
const SUPABASE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlrendnemdxeHZ5dHhueG9maW1uIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxODQyMDcsImV4cCI6MjExMTc2MDIwN30.2MU7O6TDFer7qwFardRhSDiqkDtN1qbn95k2TaPBKAc";
const Cloud = (() => {
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
  const QK = "ac-queue-v1";
  const rq = () => { try { return JSON.parse(localStorage.getItem(QK) || "[]"); } catch (e) { return []; } };
  const wq = a => localStorage.setItem(QK, JSON.stringify(a));
  async function flush() {
    const a = rq(); if (!a.length || !navigator.onLine) return a.length;
    const rest = [];
    for (const j of a) { const { error } = await sb.from(j.t).insert(j.row); if (error && error.code !== "23505") rest.push(j); }
    wq(rest); return rest.length;
  }
  window.addEventListener("online", flush);
  return {
    sb, flush, pending: () => rq().length,
    session: async () => (await sb.auth.getSession()).data.session,
    signIn: (email, password) => sb.auth.signInWithPassword({ email, password }),
    signOut: () => sb.auth.signOut(),
    list: async (t, col = "created_at") => { const { data, error } = await sb.from(t).select("*").order(col, { ascending: true }); if (error) throw error; return data; },
    // الإضافة بتشتغل أوفلاين: لو مفيش نت القراءة بتتحفظ على الجهاز وتتبعت لوحدها لما النت يرجع
    add: async (t, row) => {
      row = { ...row, id: row.id || crypto.randomUUID() };
      const { error } = await sb.from(t).insert(row);
      if (error) { if (error.code === "23505") return { row, queued: false }; const a = rq(); a.push({ t, row }); wq(a); return { row, queued: true }; }
      return { row, queued: false };
    },
    upd: (t, id, patch) => sb.from(t).update(patch).eq("id", id),
    del: (t, id) => sb.from(t).delete().eq("id", id),
    watch: (t, cb) => sb.channel("w-" + t).on("postgres_changes", { event: "*", schema: "public", table: t }, cb).subscribe(),
  };
})();
