'use strict';

const KEY = 'haru.v1';
const COLORS = ['#c62f4b', '#c2500e', '#a16207', '#15803d', '#0f766e', '#2f5fd0', '#7040c9', '#b02a7a', '#51606f'];
const WD = ['일', '월', '화', '수', '목', '금', '토'];
const HOUR = 48; // px per hour in week view
const DAY_MS = 864e5;

const $ = (s) => document.querySelector(s);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : String(kid));
  }
  return el;
}

/* ---------- dates ---------- */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dtStr = (d) => `${ymd(d)}T${hm(d)}`;
function parseDT(s) {
  const [date, time] = s.split('T');
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time ? time.split(':').map(Number) : [0, 0];
  return new Date(y, m - 1, d, hh, mm);
}
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
const dayDiff = (a, b) => Math.round((startOfDay(b) - startOfDay(a)) / DAY_MS);
const sameDay = (a, b) => dayDiff(a, b) === 0;
const today = () => startOfDay(new Date());
function startOfWeek(d) {
  const off = (d.getDay() - state.settings.weekStart + 7) % 7;
  return addDays(startOfDay(d), -off);
}

/* ---------- state ---------- */
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

function defaults() {
  return {
    calendars: [
      { id: uid(), name: '개인', color: COLORS[5], visible: true, created: 0 },
      { id: uid(), name: '업무', color: COLORS[1], visible: true, created: 1 },
      { id: uid(), name: '가족', color: COLORS[3], visible: true, created: 2 },
    ],
    events: [],
    todos: [],
    settings: { view: 'month', weekStart: 0, todoFilter: 'active' },
  };
}

function normalize(d) {
  if (!d || !Array.isArray(d.calendars) || !d.calendars.length || !Array.isArray(d.events) || !Array.isArray(d.todos)) return null;
  const base = defaults();
  const str = (v) => typeof v === 'string';
  const calendars = d.calendars.filter((c) => c && str(c.id) && str(c.name))
    .map((c) => ({ id: c.id, name: c.name, color: /^#[0-9a-f]{6}$/i.test(c.color) ? c.color : COLORS[0], visible: c.visible !== false, created: Number(c.created) || 0 }))
    .sort((a, b) => a.created - b.created);
  if (!calendars.length) return null;
  const ids = new Set(calendars.map((c) => c.id));
  const dateRe = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;
  const events = d.events.filter((e) => e && str(e.id) && str(e.title) && dateRe.test(e.start) && dateRe.test(e.end) && ids.has(e.calId))
    .map((e) => ({
      id: e.id, title: e.title, calId: e.calId, allDay: !e.start.includes('T'), start: e.start,
      end: e.end.includes('T') === e.start.includes('T') ? e.end : e.start,
      repeat: ['daily', 'weekly', 'monthly', 'yearly'].includes(e.repeat) ? e.repeat : 'none',
      until: dateRe.test(e.until || '') ? e.until.slice(0, 10) : '',
      location: str(e.location) ? e.location : '', note: str(e.note) ? e.note : '',
    }));
  const todos = d.todos.filter((t) => t && str(t.id) && str(t.title))
    .map((t) => ({ id: t.id, title: t.title, done: !!t.done, due: dateRe.test(t.due || '') ? t.due.slice(0, 10) : '', note: str(t.note) ? t.note : '', created: Number(t.created) || Date.now() }));
  const s = d.settings || {};
  return {
    calendars, events, todos,
    settings: {
      view: s.view === 'week' ? 'week' : 'month',
      weekStart: s.weekStart === 1 ? 1 : 0,
      todoFilter: ['active', 'done', 'all'].includes(s.todoFilter) ? s.todoFilter : base.settings.todoFilter,
    },
  };
}

function load() {
  try { return normalize(JSON.parse(localStorage.getItem(KEY))) || defaults(); } catch { return defaults(); }
}
// Write to this browser only. save() also tells the sync layer something changed.
function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { alert('저장 공간이 부족해 변경 사항을 저장하지 못했습니다.'); }
}
function save() {
  persist();
  if (window.haruSync) window.haruSync.changed();
}

let state = load();
let selected = today();
let cursor = today();
let weekScrolled = false;

const calById = (id) => state.calendars.find((c) => c.id === id);

/* ---------- occurrences ---------- */
function shift(d, repeat, n) {
  return new Date(
    d.getFullYear() + (repeat === 'yearly' ? n : 0),
    d.getMonth() + (repeat === 'monthly' ? n : 0),
    d.getDate() + (repeat === 'daily' ? n : repeat === 'weekly' ? 7 * n : 0),
    d.getHours(), d.getMinutes());
}

// Occurrences of one event overlapping [from, to). End is exclusive.
function expand(ev, from, to) {
  const s0 = parseDT(ev.start);
  const e0 = ev.allDay ? addDays(parseDT(ev.end), 1) : parseDT(ev.end);
  const out = [];
  const push = (s, e) => { if (s < to && e > from) out.push({ ev, s, e, allDay: ev.allDay, color: calById(ev.calId).color }); };
  if (ev.repeat === 'none') { push(s0, e0); return out; }

  const until = ev.until ? addDays(parseDT(ev.until), 1) : null;
  const durDays = Math.ceil((e0 - s0) / DAY_MS);
  const unitDays = { daily: 1, weekly: 7, monthly: 28, yearly: 365 }[ev.repeat];
  let i = Math.max(0, Math.floor((from - s0) / (unitDays * DAY_MS) * (ev.repeat === 'monthly' ? 28 / 31 : ev.repeat === 'yearly' ? 365 / 366 : 1)) - Math.ceil(durDays / unitDays) - 1);
  for (let guard = 0; guard < 800; guard++, i++) {
    const s = shift(s0, ev.repeat, i);
    if (s >= to || (until && s >= until)) break;
    // skip months/years where the day does not exist (e.g. the 31st, Feb 29)
    if ((ev.repeat === 'monthly' || ev.repeat === 'yearly') && s.getDate() !== s0.getDate()) continue;
    push(s, new Date(s.getFullYear(), s.getMonth(), s.getDate() + dayDiff(s0, e0), e0.getHours(), e0.getMinutes()));
  }
  return out;
}

function collect(from, to, withTodos = true) {
  const out = [];
  for (const ev of state.events) {
    if (calById(ev.calId).visible) out.push(...expand(ev, from, to));
  }
  if (withTodos) {
    for (const todo of state.todos) {
      if (!todo.due) continue;
      const s = parseDT(todo.due);
      if (s < to && s >= from) out.push({ todo, s, e: addDays(s, 1), allDay: true });
    }
  }
  return out;
}

/* ---------- rendering ---------- */
function render() {
  renderTop();
  renderCalList();
  renderCalendar();
  renderPanel();
}

function renderTop() {
  let title;
  if (state.settings.view === 'month') {
    title = `${cursor.getFullYear()}년 ${cursor.getMonth() + 1}월`;
  } else {
    const a = startOfWeek(cursor), b = addDays(a, 6);
    title = `${a.getFullYear()}년 ${a.getMonth() + 1}월 ${a.getDate()}일 – ${a.getMonth() === b.getMonth() ? '' : `${b.getMonth() + 1}월 `}${b.getDate()}일`;
  }
  $('#title').textContent = title;
  document.querySelectorAll('.seg button').forEach((b) => {
    const on = b.dataset.view === state.settings.view;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on);
  });
  $('#weekStart').value = state.settings.weekStart;
}

function renderCalList() {
  $('#calList').replaceChildren(...state.calendars.map((c) =>
    h('li', { style: `--c:${c.color}` },
      h('label', null,
        h('input', { type: 'checkbox', checked: c.visible, onchange: (e) => { c.visible = e.target.checked; save(); render(); } }),
        h('span', null, c.name)),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': `${c.name} 편집`, onclick: () => openCal(c) }, '⋯'))));
}

function chip(o, extra = '') {
  if (o.todo) {
    return h('button', {
      class: `chip todo${o.todo.done ? ' done' : ''}`, type: 'button', title: o.todo.title,
      onclick: (e) => { e.stopPropagation(); openTodo(o.todo); },
    }, `${o.todo.done ? '☑' : '☐'} ${o.todo.title}`);
  }
  const bar = extra.includes('bar');
  return h('button', {
    class: `chip ${extra}`, type: 'button', style: `--c:${o.color}`, title: o.ev.title,
    onclick: (e) => { e.stopPropagation(); openEvent(o.ev); },
  }, !bar && !o.allDay && h('span', { class: 't' }, hm(o.s)), o.ev.title);
}

function renderCalendar() {
  const root = $('#calendar');
  if (state.settings.view === 'month') renderMonth(root); else renderWeek(root);
}

function dowClass(d) { return d.getDay() === 0 ? ' sun' : d.getDay() === 6 ? ' sat' : ''; }

function renderMonth(root) {
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const gridStart = startOfWeek(first);
  const occs = collect(gridStart, addDays(gridStart, 42));
  const now = today();

  const dow = h('div', { class: 'dow' }, [...Array(7)].map((_, i) => {
    const d = addDays(gridStart, i);
    return h('div', { class: dowClass(d).trim() }, WD[d.getDay()]);
  }));
  const weeks = h('div', { class: 'weeks' });
  root.replaceChildren(dow, weeks);
  const avail = Math.max(1, Math.floor((weeks.clientHeight / 6 - 32) / 22));

  for (let w = 0; w < 6; w++) {
    const ws = addDays(gridStart, w * 7), we = addDays(ws, 7);
    const segs = occs.filter((o) => o.s < we && o.e > ws).map((o) => {
      const last = new Date(o.e.getTime() - 1);
      const multi = !sameDay(o.s, last);
      return {
        o, bar: !o.todo && (o.allDay || multi),
        c0: Math.max(0, dayDiff(ws, o.s)), c1: Math.min(6, dayDiff(ws, last)),
        cl: o.s < ws, cr: o.e > we,
      };
    }).sort((a, b) => a.c0 - b.c0 || (b.c1 - b.c0) - (a.c1 - a.c0) || b.bar - a.bar || !!a.o.todo - !!b.o.todo || a.o.s - b.o.s);

    const lanes = [];
    for (const seg of segs) {
      let l = 0;
      while (lanes[l] && lanes[l].slice(seg.c0, seg.c1 + 1).some(Boolean)) l++;
      lanes[l] = lanes[l] || Array(7).fill(false);
      for (let c = seg.c0; c <= seg.c1; c++) lanes[l][c] = true;
      seg.lane = l;
    }
    const visible = lanes.length <= avail ? avail : avail - 1;
    const hidden = Array(7).fill(0);

    const evLayer = h('div', { class: 'week-ev' });
    for (const seg of segs) {
      if (seg.lane >= visible) { for (let c = seg.c0; c <= seg.c1; c++) hidden[c]++; continue; }
      const el = chip(seg.o, seg.bar ? `bar${seg.cl ? ' cl' : ''}${seg.cr ? ' cr' : ''}` : 'dot');
      el.style.gridColumn = `${seg.c0 + 1} / span ${seg.c1 - seg.c0 + 1}`;
      el.style.gridRow = seg.lane + 1;
      evLayer.append(el);
    }
    hidden.forEach((n, c) => {
      if (!n) return;
      const d = addDays(ws, c);
      evLayer.append(h('button', {
        class: 'more', type: 'button', style: `grid-column:${c + 1};grid-row:${visible + 1}`,
        onclick: () => selectDay(d, true),
      }, `+${n}개`));
    });

    const bg = h('div', { class: 'week-bg' }, [...Array(7)].map((_, i) => {
      const d = addDays(ws, i);
      const cls = `day${d.getMonth() !== cursor.getMonth() ? ' other' : ''}${sameDay(d, now) ? ' today' : ''}${sameDay(d, selected) ? ' sel' : ''}`;
      return h('button', {
        class: cls, type: 'button', 'aria-label': `${d.getMonth() + 1}월 ${d.getDate()}일`,
        onclick: () => selectDay(d), ondblclick: () => openEvent(null, { date: d }),
      }, h('span', { class: `num${dowClass(d)}` }, d.getDate()));
    }));
    weeks.append(h('div', { class: 'week' }, bg, evLayer));
  }
}

function layoutDay(items) {
  items.sort((a, b) => a.a - b.a || b.b - a.b);
  const groups = [];
  let cur = [], curEnd = -1;
  for (const it of items) {
    if (cur.length && it.a >= curEnd) { groups.push(cur); cur = []; curEnd = -1; }
    cur.push(it);
    curEnd = Math.max(curEnd, it.b);
  }
  if (cur.length) groups.push(cur);
  for (const g of groups) {
    const cols = [];
    for (const it of g) {
      let c = cols.findIndex((end) => end <= it.a);
      if (c < 0) { c = cols.length; cols.push(0); }
      cols[c] = it.b;
      it.col = c;
    }
    g.forEach((it) => { it.n = cols.length; });
  }
}

function renderWeek(root) {
  const ws = startOfWeek(cursor);
  const days = [...Array(7)].map((_, i) => addDays(ws, i));
  const occs = collect(ws, addDays(ws, 7));
  const now = new Date();

  const head = h('div', { class: 'wk-head' },
    h('div', { class: 'wk-row' }, h('div', { class: 'gut' }), days.map((d) =>
      h('button', {
        class: `wk-day${sameDay(d, now) ? ' today' : ''}${sameDay(d, selected) ? ' sel' : ''}`, type: 'button',
        onclick: () => selectDay(d),
      }, h('span', { class: `wd${dowClass(d)}` }, WD[d.getDay()]), h('span', { class: 'num' }, d.getDate())))),
    h('div', { class: 'wk-row allday' }, h('div', { class: 'gut' }, '종일'), days.map((d) => {
      const de = addDays(d, 1);
      return h('div', { class: 'ad-cell' }, occs.filter((o) => o.allDay && o.s < de && o.e > d).map((o) => chip(o, 'bar')));
    })));

  const gutter = h('div', { class: 'gut' }, [...Array(23)].map((_, i) =>
    h('span', { style: `top:${(i + 1) * HOUR}px` }, `${pad(i + 1)}:00`)));

  const cols = days.map((d) => {
    const de = addDays(d, 1);
    const items = occs.filter((o) => !o.allDay && o.s < de && o.e > d).map((o) => {
      const a = Math.max(0, (o.s - d) / 6e4), b = Math.min(1440, (o.e - d) / 6e4);
      return { o, a, b: Math.max(b, a + 22) };
    });
    layoutDay(items);
    const col = h('div', {
      class: 'wk-col',
      onclick: (e) => {
        if (e.target !== col) return;
        const mins = Math.min(1410, Math.floor(e.offsetY / HOUR * 2) * 30);
        openEvent(null, { date: d, time: `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}` });
      },
    }, items.map((it) => h('button', {
      class: 'wk-ev', type: 'button', title: it.o.ev.title,
      style: `--c:${it.o.color};top:${it.a / 60 * HOUR}px;height:${(it.b - it.a) / 60 * HOUR - 1}px;left:calc(${it.col / it.n * 100}% + 1px);width:calc(${100 / it.n}% - 3px)`,
      onclick: (e) => { e.stopPropagation(); openEvent(it.o.ev); },
    }, h('b', null, it.o.ev.title), h('span', null, `${hm(it.o.s)}–${hm(it.o.e)}`))));
    if (sameDay(d, now)) col.append(h('div', { class: 'now-line', style: `top:${(now - d) / 36e5 * HOUR}px` }));
    return col;
  });

  const wk = h('div', { class: 'wk' }, head, h('div', { class: 'wk-row wk-body', style: `height:${24 * HOUR}px` }, gutter, cols));
  const prevScroll = root.querySelector('.wk')?.scrollTop;
  root.replaceChildren(wk);
  if (weekScrolled && prevScroll != null) wk.scrollTop = prevScroll;
  else { wk.scrollTop = Math.max(0, (now.getHours() - 2) * HOUR); weekScrolled = true; }
}

function fmtDay(d) { return `${d.getMonth() + 1}월 ${d.getDate()}일 ${WD[d.getDay()]}요일`; }

function occTime(o, day) {
  if (o.allDay) {
    const last = addDays(o.e, -1);
    return sameDay(o.s, last) ? '종일' : `종일 · ${o.s.getMonth() + 1}/${o.s.getDate()} – ${last.getMonth() + 1}/${last.getDate()}`;
  }
  const md = (d) => (sameDay(d, day) ? '' : `${d.getMonth() + 1}/${d.getDate()} `);
  return `${md(o.s)}${hm(o.s)} – ${md(new Date(o.e - 1))}${hm(o.e)}`;
}

function renderPanel() {
  const day = selected;
  const occs = collect(day, addDays(day, 1), false).sort((a, b) => b.allDay - a.allDay || a.s - b.s);
  $('#dayPanel').replaceChildren(
    h('div', { class: 'p-head' },
      h('h2', null, fmtDay(day), sameDay(day, today()) && h('small', null, '오늘')),
      h('button', { class: 'btn', type: 'button', onclick: () => openEvent(null, { date: day }) }, '+ 일정')),
    h('div', { class: 'p-list' }, occs.length
      ? occs.map((o) => h('button', { class: 'ev-item', type: 'button', style: `--c:${o.color}`, onclick: () => openEvent(o.ev) },
        h('i'), h('div', null,
          h('b', null, o.ev.title),
          h('span', null, [occTime(o, day), o.ev.repeat !== 'none' && '반복', o.ev.location].filter(Boolean).join(' · ')))))
      : h('p', { class: 'empty' }, '일정이 없습니다.')));

  const filter = state.settings.todoFilter;
  const left = state.todos.filter((t) => !t.done).length;
  const list = state.todos
    .filter((t) => filter === 'all' || (filter === 'done') === t.done)
    .sort((a, b) => a.done - b.done || (a.due || '9') .localeCompare(b.due || '9') || a.created - b.created);
  const title = h('input', { type: 'text', placeholder: '할 일 추가 후 Enter', maxlength: 200, 'aria-label': '새 할 일' });
  const due = h('input', { type: 'date', 'aria-label': '마감일' });
  const add = (e) => {
    e.preventDefault();
    const text = title.value.trim();
    if (!text) return;
    state.todos.push({ id: uid(), title: text, done: false, due: due.value, note: '', created: Date.now() });
    if (filter === 'done') state.settings.todoFilter = 'active';
    save(); render();
    $('.todo-add input').focus();
  };
  const filterBtn = (key, label) => h('button', {
    type: 'button', class: filter === key ? 'on' : '',
    onclick: () => { state.settings.todoFilter = key; save(); renderPanel(); },
  }, label);

  $('#todoPanel').replaceChildren(
    h('div', { class: 'p-head' }, h('h2', null, '할 일', h('small', null, `${left}개 남음`))),
    h('form', { class: 'todo-add', onsubmit: add }, title, due),
    h('div', { class: 'filters' }, filterBtn('active', '진행 중'), filterBtn('done', '완료'), filterBtn('all', '전체')),
    h('ul', { class: 'p-list' }, list.length ? list.map(todoItem) : h('p', { class: 'empty' },
      filter === 'done' ? '완료한 할 일이 없습니다.' : '할 일이 없습니다.')));
}

function dueBadge(t) {
  if (!t.due) return null;
  const d = parseDT(t.due), diff = dayDiff(today(), d);
  let text = `${d.getMonth() + 1}/${d.getDate()}`, cls = 'due';
  if (diff === 0) { text = '오늘'; cls += ' now'; }
  else if (diff === 1) text = '내일';
  else if (diff < 0 && !t.done) { text = `${-diff}일 지남`; cls += ' over'; }
  return h('span', { class: cls }, text);
}

function todoItem(t) {
  return h('li', { class: `todo${t.done ? ' done' : ''}` },
    h('input', { type: 'checkbox', checked: t.done, 'aria-label': `${t.title} 완료`, onchange: (e) => { t.done = e.target.checked; save(); render(); } }),
    h('button', { class: 'tt', type: 'button', title: t.title, onclick: () => openTodo(t) }, t.title),
    dueBadge(t),
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': `${t.title} 삭제`, onclick: () => { state.todos = state.todos.filter((x) => x !== t); save(); render(); } }, '×'));
}

/* ---------- navigation ---------- */
function selectDay(d, scrollToPanel) {
  selected = startOfDay(d);
  if (state.settings.view === 'week') cursor = selected;
  render();
  if (scrollToPanel) $('#dayPanel').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function move(dir) {
  if (state.settings.view === 'month') {
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + dir, 1);
  } else {
    cursor = addDays(cursor, 7 * dir);
    selected = addDays(selected, 7 * dir);
  }
  render();
}

function goToday() { cursor = today(); selected = today(); weekScrolled = false; render(); }

function setView(v) {
  state.settings.view = v;
  cursor = selected;
  weekScrolled = false;
  save(); render();
}

/* ---------- event dialog ---------- */
let editingEvent = null;

function syncEventForm() {
  const allDay = $('#evAllDay').checked;
  document.querySelectorAll('#eventForm .time-field').forEach((el) => { el.hidden = allDay; });
  $('#evUntilWrap').hidden = $('#evRepeat').value === 'none';
}

function openEvent(ev, init = {}) {
  editingEvent = ev;
  $('#eventDlgTitle').textContent = ev ? '일정 편집' : '새 일정';
  $('#evCal').replaceChildren(...state.calendars.map((c) => h('option', { value: c.id }, c.name)));
  $('#evDelete').hidden = !ev;
  if (ev) {
    const s = parseDT(ev.start), e = parseDT(ev.end);
    $('#evTitle').value = ev.title;
    $('#evAllDay').checked = ev.allDay;
    $('#evStartDate').value = ymd(s); $('#evEndDate').value = ymd(e);
    $('#evStartTime').value = ev.allDay ? '09:00' : hm(s);
    $('#evEndTime').value = ev.allDay ? '10:00' : hm(e);
    $('#evCal').value = ev.calId;
    $('#evRepeat').value = ev.repeat;
    $('#evUntil').value = ev.until;
    $('#evLoc').value = ev.location;
    $('#evNote').value = ev.note;
  } else {
    const date = init.date || selected;
    const s = parseDT(`${ymd(date)}T${init.time || '09:00'}`);
    const e = new Date(s.getTime() + 36e5);
    $('#eventForm').reset();
    $('#evStartDate').value = ymd(s); $('#evEndDate').value = ymd(e);
    $('#evStartTime').value = hm(s); $('#evEndTime').value = hm(e);
    $('#evCal').value = (state.calendars.find((c) => c.visible) || state.calendars[0]).id;
  }
  prevStartDate = $('#evStartDate').value;
  syncEventForm();
  $('#eventDlg').showModal();
}

$('#evAllDay').addEventListener('change', syncEventForm);
$('#evRepeat').addEventListener('change', syncEventForm);
let prevStartDate = '';
$('#evStartDate').addEventListener('change', () => {
  // keep the event's length when the start date moves
  const sd = $('#evStartDate').value, ed = $('#evEndDate').value;
  if (sd && ed && prevStartDate) $('#evEndDate').value = ymd(addDays(parseDT(ed), dayDiff(parseDT(prevStartDate), parseDT(sd))));
  else if (sd && ed < sd) $('#evEndDate').value = sd;
  if (sd) prevStartDate = sd;
});

$('#eventForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = $('#evTitle').value.trim();
  if (!title) { $('#evTitle').focus(); return; }
  const allDay = $('#evAllDay').checked;
  const sd = $('#evStartDate').value;
  let ed = $('#evEndDate').value || sd;
  if (ed < sd) ed = sd;
  let start = sd, end = ed;
  if (!allDay) {
    start = `${sd}T${$('#evStartTime').value || '09:00'}`;
    end = `${ed}T${$('#evEndTime').value || '10:00'}`;
    if (end <= start) end = dtStr(new Date(parseDT(start).getTime() + 36e5));
  }
  const repeat = $('#evRepeat').value;
  let until = repeat === 'none' ? '' : $('#evUntil').value;
  if (until && until < sd) until = sd;
  const data = { title, calId: $('#evCal').value, allDay, start, end, repeat, until, location: $('#evLoc').value.trim(), note: $('#evNote').value.trim() };
  if (editingEvent) Object.assign(editingEvent, data);
  else state.events.push({ id: uid(), ...data });
  selected = startOfDay(parseDT(start));
  if (!(state.settings.view === 'month' && editingEvent)) cursor = selected;
  save(); $('#eventDlg').close(); render();
});

$('#evDelete').addEventListener('click', () => {
  if (!editingEvent) return;
  const msg = editingEvent.repeat === 'none' ? '이 일정을 삭제할까요?' : '반복되는 모든 일정이 삭제됩니다. 삭제할까요?';
  if (!confirm(msg)) return;
  state.events = state.events.filter((x) => x !== editingEvent);
  save(); $('#eventDlg').close(); render();
});

/* ---------- todo dialog ---------- */
let editingTodo = null;

function openTodo(t) {
  editingTodo = t;
  $('#tdTitle').value = t.title;
  $('#tdDue').value = t.due;
  $('#tdNote').value = t.note;
  $('#todoDlg').showModal();
}

$('#todoForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = $('#tdTitle').value.trim();
  if (!title) { $('#tdTitle').focus(); return; }
  Object.assign(editingTodo, { title, due: $('#tdDue').value, note: $('#tdNote').value.trim() });
  save(); $('#todoDlg').close(); render();
});

$('#tdDelete').addEventListener('click', () => {
  state.todos = state.todos.filter((x) => x !== editingTodo);
  save(); $('#todoDlg').close(); render();
});

/* ---------- calendar dialog ---------- */
let editingCal = null;

function openCal(c) {
  editingCal = c;
  $('#calDlgTitle').textContent = c ? '캘린더 편집' : '새 캘린더';
  $('#calName').value = c ? c.name : '';
  const used = new Set(state.calendars.map((x) => x.color));
  const current = c ? c.color : COLORS.find((x) => !used.has(x)) || COLORS[0];
  $('#calColors').replaceChildren(...COLORS.map((color) =>
    h('label', { style: `--c:${color}` },
      h('input', { type: 'radio', name: 'calColor', value: color, checked: color === current, 'aria-label': color }),
      h('span'))));
  $('#calDelete').hidden = !c || state.calendars.length < 2;
  $('#calDlg').showModal();
}

$('#calForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#calName').value.trim();
  if (!name) { $('#calName').focus(); return; }
  const color = document.querySelector('input[name=calColor]:checked')?.value || COLORS[0];
  if (editingCal) Object.assign(editingCal, { name, color });
  else state.calendars.push({ id: uid(), name, color, visible: true, created: Date.now() });
  save(); $('#calDlg').close(); render();
});

$('#calDelete').addEventListener('click', () => {
  const n = state.events.filter((ev) => ev.calId === editingCal.id).length;
  if (!confirm(`'${editingCal.name}' 캘린더${n ? `와 여기에 속한 일정 ${n}개` : ''}를 삭제할까요?`)) return;
  state.events = state.events.filter((ev) => ev.calId !== editingCal.id);
  state.calendars = state.calendars.filter((c) => c !== editingCal);
  save(); $('#calDlg').close(); render();
});

/* ---------- wiring ---------- */
document.querySelectorAll('dialog').forEach((dlg) => {
  dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-close]')) dlg.close(); });
});

$('#prevBtn').addEventListener('click', () => move(-1));
$('#nextBtn').addEventListener('click', () => move(1));
$('#todayBtn').addEventListener('click', goToday);
$('#newBtn').addEventListener('click', () => openEvent(null, { date: selected }));
$('#addCal').addEventListener('click', () => openCal(null));
document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
$('#weekStart').addEventListener('change', (e) => { state.settings.weekStart = Number(e.target.value); save(); render(); });
$('#menuBtn').addEventListener('click', () => document.body.classList.toggle('menu-open'));
$('#scrim').addEventListener('click', () => document.body.classList.remove('menu-open'));

$('#exportBtn').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
  h('a', { href: url, download: `haru-${ymd(new Date())}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('#importBtn').addEventListener('click', () => $('#importFile').click());
$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let data = null;
  try { data = normalize(JSON.parse(await file.text())); } catch { /* handled below */ }
  if (!data) { alert('가져올 수 없는 파일입니다.'); return; }
  if (!confirm(`현재 데이터를 지우고 파일의 내용(일정 ${data.events.length}개, 할 일 ${data.todos.length}개)으로 바꿀까요?`)) return;
  state = data;
  save(); render();
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
  if (e.target.closest('input, textarea, select')) return;
  const k = e.key.toLowerCase();
  if (k === 'arrowleft') move(-1);
  else if (k === 'arrowright') move(1);
  else if (k === 't') goToday();
  else if (k === 'm') setView('month');
  else if (k === 'w') setView('week');
  else if (k === 'n') { e.preventDefault(); openEvent(null, { date: selected }); }
});

let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderCalendar, 120); });
// keep "today" and the current-time line fresh
setInterval(() => { if (!document.querySelector('dialog[open]') && !document.hidden) renderCalendar(); }, 60000);
window.addEventListener('storage', (e) => { if (e.key === KEY) { state = load(); render(); } });

render();
