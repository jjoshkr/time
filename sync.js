'use strict';

// Optional account sync through Supabase. Without config.js values the app stays local-only.
//
// Model: every calendar, event and to-do is one row in `items`. This device keeps a "shadow"
// (what the server had when we last agreed) and a cursor (the newest server timestamp seen).
//   push: rows that differ from the shadow are upserted; rows missing locally become tombstones.
//   pull: rows newer than the cursor are applied, unless the local copy has unsent edits.
// Push runs before pull, so when two devices edit the same item the one that syncs last wins.
(() => {
  const cfg = window.HARU_CONFIG || {};
  const META_KEY = 'haru.sync';
  const PAGE = 1000;
  const OVERLAP_MS = 10000; // re-read a little behind the cursor to catch late commits
  const box = $('#syncBox');
  const configured = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);

  let client = null;
  let user = null;
  let status = 'idle'; // idle | syncing | ok | offline | error
  let lastError = '';
  let lastSynced = null;
  let timer = null;
  let running = false;
  let again = false;
  let channel = null;

  /* ---------- local bookkeeping ---------- */
  const emptyMeta = () => ({ userId: null, cursor: null, shadow: {} });
  function loadMeta() {
    try {
      const m = JSON.parse(localStorage.getItem(META_KEY));
      if (m && typeof m.shadow === 'object' && m.shadow) return { userId: m.userId || null, cursor: m.cursor || null, shadow: m.shadow };
    } catch { /* fall through */ }
    return emptyMeta();
  }
  function saveMeta(meta) {
    try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch { /* storage full: next sync re-sends */ }
  }

  // Stable text form of an item (without its id) so two copies can be compared.
  function ser(item) {
    const rest = { ...item };
    delete rest.id;
    return JSON.stringify(rest, Object.keys(rest).sort());
  }

  function localItems() {
    const out = new Map();
    for (const [kind, list] of [['calendar', state.calendars], ['event', state.events], ['todo', state.todos]]) {
      for (const item of list) out.set(item.id, { kind, json: ser(item) });
    }
    return out;
  }

  /* ---------- server ---------- */
  async function fetchSince(cursor) {
    const rows = [];
    const since = cursor ? new Date(Date.parse(cursor) - OVERLAP_MS).toISOString() : null;
    for (let from = 0; ; from += PAGE) {
      let q = client.from('items').select('id,kind,data,deleted,updated_at').eq('user_id', user.id);
      if (since) q = q.gt('updated_at', since);
      const { data, error } = await q.order('updated_at').order('id').range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...data);
      if (data.length < PAGE) break;
    }
    return rows;
  }

  async function push(meta) {
    const local = localItems();
    const rows = [];
    for (const [id, it] of local) {
      if (!meta.shadow[id] || meta.shadow[id].json !== it.json) {
        rows.push({ user_id: user.id, id, kind: it.kind, data: JSON.parse(it.json), deleted: false });
      }
    }
    for (const [id, sh] of Object.entries(meta.shadow)) {
      if (!local.has(id)) rows.push({ user_id: user.id, id, kind: sh.kind, data: {}, deleted: true });
    }
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      const { error } = await client.from('items').upsert(chunk, { onConflict: 'user_id,id' });
      if (error) throw error;
      for (const r of chunk) {
        if (r.deleted) delete meta.shadow[r.id];
        else meta.shadow[r.id] = { kind: r.kind, json: local.get(r.id).json };
      }
      saveMeta(meta);
    }
  }

  // Apply server rows to the in-memory state. With `force`, the server copy always wins.
  function apply(rows, meta, force) {
    const maps = {
      calendar: new Map(state.calendars.map((x) => [x.id, x])),
      event: new Map(state.events.map((x) => [x.id, x])),
      todo: new Map(state.todos.map((x) => [x.id, x])),
    };
    for (const r of rows) {
      const map = maps[r.kind];
      if (!map || typeof r.id !== 'string') continue;
      const local = map.get(r.id);
      const sh = meta.shadow[r.id];
      const unsent = local ? !sh || ser(local) !== sh.json : !!sh;
      if (unsent && !force) continue; // local edit is newer from this device's view; push will send it
      if (r.deleted) {
        map.delete(r.id);
        delete meta.shadow[r.id];
      } else {
        const item = { ...(r.data || {}), id: r.id };
        map.set(r.id, item);
        meta.shadow[r.id] = { kind: r.kind, json: ser(item) };
      }
    }
    const next = { calendars: [...maps.calendar.values()], events: [...maps.event.values()], todos: [...maps.todo.values()], settings: state.settings };
    // normalize() drops anything malformed or orphaned; those then look "deleted locally" and get cleaned up on the next push.
    state = normalize(next) || normalize({ ...next, events: [], calendars: [{ id: uid(), name: '개인', color: COLORS[5], visible: true, created: 0 }] });
  }

  const dialogsClosed = () => new Promise((resolve) => {
    const check = () => (document.querySelector('dialog[open]') ? setTimeout(check, 400) : resolve());
    check();
  });

  // First sync of this account on this device: bring the two sides together without losing either.
  async function firstSync() {
    const rows = await fetchSince(null);
    const meta = { userId: user.id, cursor: rows.length ? rows[rows.length - 1].updated_at : null, shadow: {} };
    const remoteCals = rows.filter((r) => !r.deleted && r.kind === 'calendar');
    await dialogsClosed();
    if (remoteCals.length) {
      if (!state.events.length && !state.todos.length) {
        // nothing of the user's own here yet: take the account's data as is
        state.calendars = [];
      } else {
        // fold same-named local calendars into the account's, so "개인" does not appear twice
        for (const c of [...state.calendars]) {
          const match = remoteCals.find((r) => r.id !== c.id && r.data && r.data.name === c.name);
          if (!match) continue;
          state.events.forEach((ev) => { if (ev.calId === c.id) ev.calId = match.id; });
          state.calendars = state.calendars.filter((x) => x !== c);
        }
      }
    }
    apply(rows, meta, true);
    persist();
    saveMeta(meta);
    render();
    return meta;
  }

  async function pull(meta) {
    const rows = await fetchSince(meta.cursor);
    if (!rows.length) return;
    await dialogsClosed(); // never swap the data out from under an open editor
    const before = JSON.stringify([state.calendars, state.events, state.todos]);
    apply(rows, meta, false);
    meta.cursor = rows[rows.length - 1].updated_at;
    saveMeta(meta);
    if (JSON.stringify([state.calendars, state.events, state.todos]) !== before) {
      persist();
      render();
    }
  }

  async function run() {
    if (!user) return;
    if (running) { again = true; return; }
    running = true;
    again = false;
    setStatus('syncing');
    try {
      let meta = loadMeta();
      if (meta.userId !== user.id) meta = await firstSync();
      await push(meta);
      await pull(meta);
      if (localItems().size !== Object.keys(meta.shadow).length) again = true; // pull dropped something; send the clean-up
      lastSynced = new Date();
      setStatus('ok');
    } catch (e) {
      lastError = (e && e.message) || String(e);
      setStatus(navigator.onLine === false || /fetch|network/i.test(lastError) ? 'offline' : 'error');
    } finally {
      running = false;
      if (again) schedule(300);
    }
  }

  function schedule(delay = 1500) {
    if (!user) return;
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }

  /* ---------- account ---------- */
  function listen() {
    if (channel) { client.removeChannel(channel); channel = null; }
    if (!user) return;
    channel = client.channel('items-' + user.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'items', filter: `user_id=eq.${user.id}` }, () => schedule(400))
      .subscribe();
  }

  function setUser(next) {
    const changed = (next && next.id) !== (user && user.id);
    user = next || null;
    if (!changed) return;
    listen();
    if (user) { setStatus('idle'); schedule(0); } else renderSync();
  }

  const AUTH_ERRORS = [
    [/invalid login credentials/i, '이메일 또는 비밀번호가 올바르지 않습니다.'],
    [/already registered|already been registered/i, '이미 가입된 이메일입니다. 로그인해 주세요.'],
    [/email not confirmed/i, '이메일 확인이 필요합니다. 받은 메일의 링크를 누른 뒤 다시 로그인하세요.'],
    [/password should be at least/i, '비밀번호는 6자 이상이어야 합니다.'],
    [/rate limit|too many/i, '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'],
    [/fetch|network/i, '서버에 연결할 수 없습니다. 인터넷 연결을 확인하세요.'],
  ];
  function authMessage(error) {
    const text = (error && error.message) || String(error);
    const hit = AUTH_ERRORS.find(([re]) => re.test(text));
    return hit ? hit[1] : text;
  }

  function showAuthMsg(text, ok) {
    const el = $('#authMsg');
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('ok', !!ok);
  }

  async function submitAuth(signUp) {
    const form = $('#authForm');
    if (!form.reportValidity()) return;
    const email = $('#authEmail').value.trim();
    const password = $('#authPass').value;
    const buttons = form.querySelectorAll('button');
    buttons.forEach((b) => { b.disabled = true; });
    showAuthMsg('');
    try {
      const { data, error } = signUp
        ? await client.auth.signUp({ email, password })
        : await client.auth.signInWithPassword({ email, password });
      if (error) throw error;
      if (data.session) {
        $('#authPass').value = '';
        $('#authDlg').close();
      } else {
        showAuthMsg('확인 메일을 보냈습니다. 메일의 링크를 누른 뒤 여기서 로그인하세요.', true);
      }
    } catch (e) {
      showAuthMsg(authMessage(e));
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  async function signOut() {
    if (!confirm('로그아웃할까요? 이 기기의 데이터는 그대로 남습니다.')) return;
    clearTimeout(timer);
    await client.auth.signOut({ scope: 'local' });
    saveMeta(emptyMeta());
  }

  /* ---------- sidebar ---------- */
  function setStatus(next) { status = next; renderSync(); }

  function renderSync() {
    if (!configured) {
      box.replaceChildren(h('p', { class: 'hint' }, '동기화가 설정되지 않았습니다. 설정 방법은 README를 참고하세요.'));
      return;
    }
    if (!user) {
      box.replaceChildren(
        h('button', { class: 'btn', type: 'button', onclick: () => { showAuthMsg(''); $('#authDlg').showModal(); } }, '로그인 / 가입'),
        h('p', { class: 'hint' }, '로그인하면 여러 기기에서 같은 일정과 할 일을 볼 수 있습니다.'));
      return;
    }
    const text = {
      idle: '동기화 준비 중…',
      syncing: '동기화 중…',
      ok: `동기화됨 · ${lastSynced ? hm(lastSynced) : ''}`,
      offline: '오프라인 — 연결되면 다시 동기화합니다',
      error: `동기화 오류: ${lastError}`,
    }[status];
    box.replaceChildren(
      h('div', { class: 'sync-user', title: user.email }, user.email),
      h('div', { class: `sync-status${status === 'error' ? ' bad' : ''}`, role: 'status' }, text),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', disabled: status === 'syncing', onclick: () => schedule(0) }, '지금 동기화'),
        h('button', { class: 'btn', type: 'button', onclick: signOut }, '로그아웃')));
  }

  /* ---------- start ---------- */
  window.haruSync = { changed: () => schedule(1500) };

  if (configured) {
    client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
    // Supabase asks that no other client call runs inside this callback, hence the timeout.
    client.auth.onAuthStateChange((_event, session) => setTimeout(() => setUser(session && session.user), 0));
    $('#authForm').addEventListener('submit', (e) => { e.preventDefault(); submitAuth(false); });
    $('#authSignUp').addEventListener('click', () => submitAuth(true));
    window.addEventListener('online', () => schedule(0));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(0); });
    setInterval(() => { if (!document.hidden) schedule(0); }, 60000); // fallback when realtime is unavailable
  }
  renderSync();
})();
