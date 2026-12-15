const invoke = window.__TAURI__?.core?.invoke;
const listen = window.__TAURI__?.event?.listen;
const getCurrentWindow = window.__TAURI__?.window?.getCurrentWindow;

const PLAY_SVG = '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor"></polygon>';
const PAUSE_SVG = '<rect x="6" y="4" width="4" height="16" fill="currentColor"></rect><rect x="14" y="4" width="4" height="16" fill="currentColor"></rect>';
const TRASH_SVG = '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>';

const DEFAULT_STATE = {
  theme: 'dark',
  quietMode: false,
  pillDockEdge: 'top',
  cornerFlashEnabled: true,
  cornerFlashColor: '#4ade80',
  alarmTone: 'zen',
  customAlarmPath: '',
  customAlarmName: '',
  customWallpaperDataUrl: '',
  studyUrl: 'https://www.ncert.nic.in',
  studyMode: 'link',
  autoStart: true,
  geminiApiKey: '',
  dailyGoalHours: 8,
  goalTitle: 'Arc.',
  goalSub: 'Focus timer, syllabus & smart alarms • Tap "+ AI Plan" to load your plan',
  subjectConfig: [
    { key: 'bio', name: 'Biology', maxMarks: 360 },
    { key: 'phy', name: 'Physics', maxMarks: 180 },
    { key: 'chem', name: 'Chemistry', maxMarks: 180 }
  ],
  scheduleSlots: [],
  targets: [],
  completed: {},
  completedChapters: {},
  weeklyKey: '',
  weeklyCompleted: {},
  roadmap: { exams: [], deadlines: [], priorities: { first: [], secondary: [], optional: [] }, phases: [] },
  mocks: [],
  studyLogs: {},
  chapterSections: {},
  alarms: [],
  routine: [],
  weeks: [],
  catalog: {}
};

let state = structuredClone(DEFAULT_STATE);
let weekIdx = 0;
let slotOffset = 0;
let rangeMode = '7d';
let manualTimer = false;
let isPlaying = false;
let manualMediaOverrideUntil = 0;
let expSub = null, expCls = null, expChap = null, expSec = null;
let lastApp = '';
function todayISO() { return new Date().toISOString().slice(0, 10); }

function getCurrentMondayKey() {
  const d = new Date();
  const day = d.getDay(); // 0=Sun, 1=Mon, ...
  const diff = (day === 0 ? -6 : 1 - day);
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function checkMondayWeeklyReset() {
  const curMon = getCurrentMondayKey();
  if (state.weeklyKey !== curMon) {
    state.weeklyKey = curMon;
    state.weeklyCompleted = {};
    saveState();
  }
}

function fmtHMS(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sc = s % 60;
  return `${h}h ${String(m).padStart(2,'0')}m ${String(sc).padStart(2,'0')}s`;
}

function setPlayingState(playing, syncPill = true) {
  isPlaying = !!playing;
  const svg = document.getElementById('home-play-svg');
  if (svg) svg.innerHTML = isPlaying ? PAUSE_SVG : PLAY_SVG;
  if (syncPill) {
    const iso = todayISO();
    const log = state.studyLogs[iso] || { autoSec: 0, manualSec: 0 };
    const tot = (log.autoSec || 0) + (log.manualSec || 0);
    invoke?.('sync_pill_state', {
      timeText: `${Math.floor(tot/3600)}h ${String(Math.floor((tot%3600)/60)).padStart(2,'0')}m`,
      playing: isPlaying,
      dockEdge: state.pillDockEdge || 'top',
      mediaTitle: '',
      mediaArtist: ''
    });
  }
}

function playChime() {
  if (state.quietMode) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [784, 1047].forEach((freq, i) => {
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.type = 'sine'; osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.08, ctx.currentTime + i * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.09 + 0.18);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.09); osc.stop(ctx.currentTime + i * 0.09 + 0.2);
    });
  } catch {}
}

let activeAudioEl = null;

function stopAlarmAudio() {
  if (activeAudioEl) {
    try { activeAudioEl.pause(); activeAudioEl.currentTime = 0; } catch {}
    activeAudioEl = null;
  }
  invoke?.('stop_native_wav');
}

async function playWebAudioFallback() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') await ctx.resume();
    const notes = [523.25, 659.25, 783.99, 1046.5, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.24, ctx.currentTime + i * 0.22);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.22 + 0.36);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.22);
      osc.stop(ctx.currentTime + i * 0.22 + 0.38);
    });
  } catch {}
}

async function playAlarmMelody() {
  if (state.quietMode) return;
  stopAlarmAudio();
  let nativeOk = false;
  try {
    nativeOk = !!(await invoke?.('play_builtin_or_custom_wav', {
      tone: state.alarmTone || 'zen',
      customPath: state.customAlarmPath || ''
    }));
  } catch {}
  if (nativeOk) return;

  // Fallback for non-WAV custom audio (.mp3/.ogg/.m4a) or if PlaySoundW returned false
  try {
    if (state.alarmTone === 'custom' && state.customAlarmPath) {
      const bytes = await invoke?.('read_file_bytes', { filePath: state.customAlarmPath });
      if (bytes && bytes.length) {
        activeAudioEl = new Audio(URL.createObjectURL(new Blob([new Uint8Array(bytes)])));
        activeAudioEl.volume = 1.0;
        await activeAudioEl.play();
        return;
      }
    }
    const toneMap = { zen: 'assets/alarm_zen.wav', pulse: 'assets/alarm_pulse.wav', bell: 'assets/alarm_bell.wav', lullaby: 'assets/alarm_lullaby.wav', sunrise: 'assets/alarm_sunrise.wav', crystal: 'assets/alarm_crystal.wav' };
    activeAudioEl = new Audio(toneMap[state.alarmTone] || toneMap.zen);
    activeAudioEl.volume = 1.0;
    await activeAudioEl.play();
  } catch {
    await playWebAudioFallback();
  }
}

function fireAlarm(alarmObj) {
  playAlarmMelody();
  invoke?.('trigger_pill_alarm', {
    label: alarmObj.label,
    kind: alarmObj.kind || 'study',
    flashColor: state.cornerFlashColor || '#4ade80',
    flashEnabled: state.cornerFlashEnabled !== false
  });
  openModal(`
    <div style="display:flex; align-items:center; gap:10px; margin-bottom:8px;">
      <span class="svc-chip" style="background:var(--accent);color:var(--accent-fg);">${alarmObj.time}</span>
      <h2>Scheduled Alarm</h2>
    </div>
    <p style="font-size:16px; font-weight:700; margin:12px 0;">${alarmObj.label}</p>
    <div class="kpi-sub" style="margin-bottom:14px;">Type: ${alarmObj.kind}</div>
    <button class="btn-pill primary" id="btn-modal-dismiss-alarm">Dismiss Alarm & Stop Flash</button>
  `);
  document.getElementById('btn-modal-dismiss-alarm').onclick = () => {
    stopAlarmAudio();
    invoke?.('hide_corner_flash');
    document.getElementById('modal').classList.remove('open');
  };
}

async function saveState() {
  try { await invoke?.('save_user_data', { jsonStr: JSON.stringify(state) }); } catch {}
}

async function loadState() {
  try {
    const raw = await invoke?.('load_user_data');
    if (raw && raw !== '{}') {
      const parsed = JSON.parse(raw);
      state = { ...DEFAULT_STATE, ...parsed };
      if (!state.catalog || typeof state.catalog !== 'object') state.catalog = {};
      if (!state.chapterSections) state.chapterSections = {};
      if (!state.subjectConfig || !state.subjectConfig.length) state.subjectConfig = structuredClone(DEFAULT_STATE.subjectConfig);
      if (!Array.isArray(state.scheduleSlots)) state.scheduleSlots = [];
      if (!Array.isArray(state.targets)) state.targets = [];
      if (!Array.isArray(state.weeks)) state.weeks = [];
      if (!Array.isArray(state.routine)) state.routine = [];
      if (!Array.isArray(state.alarms)) state.alarms = [];
      if (!state.completedChapters || typeof state.completedChapters !== 'object') state.completedChapters = {};
      if (!state.weeklyCompleted || typeof state.weeklyCompleted !== 'object') state.weeklyCompleted = {};
      if (!state.roadmap || typeof state.roadmap !== 'object') {
        state.roadmap = { exams: [], deadlines: [], priorities: { first: [], secondary: [], optional: [] }, phases: [] };
      }
      if (!state.roadmap.priorities) state.roadmap.priorities = { first: [], secondary: [], optional: [] };
    } else {
      saveState();
    }
    checkMondayWeeklyReset();
  } catch {}
  applyTheme(state.theme);
  document.getElementById('goal-title').textContent = state.goalTitle || DEFAULT_STATE.goalTitle;
  const cleanSub = (state.goalSub === 'Study Workspace • Alt + A') ? '' : (state.goalSub || '');
  document.getElementById('goal-sub').textContent = cleanSub;
  document.getElementById('analytics-heading').textContent = `Progress & Study Analytics (${state.dailyGoalHours || 8}h Target)`;
  document.getElementById('inp-study-url').value = state.studyUrl;
  syncLaunchModeUI(state.studyMode || 'link');
  document.getElementById('chk-autostart').checked = state.autoStart !== false;
  document.getElementById('inp-gemini-key').value = state.geminiApiKey || '';
  document.getElementById('chk-quiet').checked = !!state.quietMode;
  document.getElementById('chk-corner-flash').checked = state.cornerFlashEnabled !== false;
  document.getElementById('inp-custom-flash-col').value = state.cornerFlashColor || '#4ade80';
  updateFlashSwatches(state.cornerFlashColor || '#4ade80');
  updateDockButtons(state.pillDockEdge || 'top');
  invoke?.('snap_pill_dock', { edge: state.pillDockEdge || 'top' });

  const selTone = document.getElementById('sel-alarm-tone');
  const optCustom = document.getElementById('opt-custom-tone');
  if (state.customAlarmName) {
    optCustom.style.display = 'block';
    optCustom.textContent = `Custom: ${state.customAlarmName}`;
  }
  selTone.value = state.alarmTone || 'zen';
  refreshCustomBgBtn();
  renderAll();
}

function applyTheme(t) {
  state.theme = t;
  document.body.classList.remove('theme-leafy', 'theme-plain');
  document.body.style.backgroundImage = '';
  if (t === 'leafy') {
    document.body.classList.add('theme-leafy');
  } else if (t === 'plain') {
    document.body.classList.add('theme-plain');
  } else if (t === 'custom' && state.customWallpaperDataUrl) {
    document.body.style.backgroundImage = `url('${state.customWallpaperDataUrl}')`;
    document.body.style.backgroundSize = 'cover';
    document.body.style.backgroundPosition = 'center';
  }
  document.querySelectorAll('[data-theme]').forEach(el => el.classList.toggle('active', el.dataset.theme === t));
  const cPanel = document.getElementById('custom-theme-panel');
  if (cPanel) cPanel.style.display = (t === 'custom') ? 'block' : 'none';
  saveState();
}

function renderCarousel(dir = 0) {
  const events = state.scheduleSlots || [];
  const strip = document.getElementById('carousel-strip');
  if (!events.length) {
    strip.innerHTML = `<div class="slot-card center" style="grid-column:1/-1; text-align:center;"><div class="slot-title">No Schedule Loaded Yet</div><div class="slot-detail">Click "+ AI Plan" at the top right to drop your study plan JSON and populate your daily schedule.</div></div>`;
    return;
  }
  const hr = new Date().getHours();
  let live = events.findIndex(ev => {
    const s = Number(ev.startHour ?? 0), e = Number(ev.endHour ?? 24);
    return s <= e ? (hr >= s && hr < e) : (hr >= s || hr < e);
  });
  const isLiveNow = live >= 0;
  if (!isLiveNow) {
    // Pick the next upcoming session after the current hour instead of falsely showing "NOW"
    const nextIdx = events.findIndex(ev => Number(ev.startHour ?? 0) > hr);
    live = nextIdx >= 0 ? nextIdx : 0;
  }

  const c = (live + slotOffset + events.length * 10) % events.length;
  const p = (c - 1 + events.length) % events.length;
  const n = (c + 1) % events.length;
  const centerTag = slotOffset !== 0 ? 'SELECTED' : (isLiveNow ? 'NOW' : 'NEXT UP');
  const slots = [
    { ev: events[p], tag: 'PREVIOUS', cls: '', delta: -1 },
    { ev: events[c], tag: centerTag, cls: 'center', delta: 0 },
    { ev: events[n], tag: 'UPCOMING', cls: '', delta: 1 }
  ];
  strip.innerHTML = slots.map((x, idx) => `
    <div class="slot-card ${x.cls}" data-delta="${x.delta}" data-slot-idx="${idx}">
      <div class="slot-tag">${x.tag} • ${x.ev.window}</div>
      <div class="slot-title">${x.ev.title}</div>
    </div>
  `).join('');
  strip.classList.remove('slide-next', 'slide-prev');
  if (dir !== 0) {
    void strip.offsetWidth;
    strip.classList.add(dir > 0 ? 'slide-next' : 'slide-prev');
  }
  strip.querySelectorAll('.slot-card').forEach(el => {
    const d = Number(el.dataset.delta);
    if (d !== 0) {
      el.onclick = () => { slotOffset += d; renderCarousel(d); };
    } else {
      el.onclick = () => {
        const cur = events[c];
        if (!cur) return;
        openModal(`
          <div class="kpi-label" style="margin-bottom:4px;">${cur.window}</div>
          <h2 style="margin-bottom:10px;">${cur.title}</h2>
          <div style="font-size:14px; line-height:1.6; color:var(--text);">${cur.detail || 'Stay focused on this session.'}</div>
        `);
      };
    }
  });
}

function renderChecklist() {
  const box = document.getElementById('week-checklist');
  if (!state.weeks || !state.weeks.length) {
    document.getElementById('wk-title').textContent = 'No Weekly Plan Yet';
    updateProgressBars();
    box.innerHTML = '<div class="kpi-sub" style="padding:12px 0;">Drop a JSON study plan via <strong>+ AI Plan</strong> to generate your weekly checklist.</div>';
    return;
  }
  const wk = state.weeks[weekIdx % state.weeks.length];
  document.getElementById('wk-title').textContent = wk.title;
  const startDt = new Date((wk.start || todayISO()) + 'T00:00:00');
  const today = new Date(); today.setHours(0,0,0,0);
  box.innerHTML = '';

  updateProgressBars();

  const activeDays = [];
  const pastDays = [];

  wk.days.forEach((d, di) => {
    const dayDt = d.date ? new Date(d.date + 'T00:00:00') : new Date(startDt);
    if (!d.date) dayDt.setDate(startDt.getDate() + di);
    dayDt.setHours(0, 0, 0, 0);
    const isPast = dayDt < today;
    const isToday = dayDt.getTime() === today.getTime();
    const isFuture = dayDt > today;
    const item = { d, di, isPast, isToday, isFuture };
    if (isPast) pastDays.push(item);
    else activeDays.push(item);
  });

  const buildDayBlock = ({ d, di, isPast, isToday, isFuture }) => {
    const div = document.createElement('div');
    div.className = `day-block ${isToday ? 'is-today' : ''}`;
    const suffix = isToday
      ? '<span class="today-badge">TODAY</span>'
      : (isFuture ? ' • Upcoming (Locked)' : ' • Archived');
    div.innerHTML = `<div class="day-title">${d.day}${suffix}</div>`;
    (d.tasks || []).forEach((t, ti) => {
      const key = `${wk.id}_${di}_${ti}`;
      const isDone = !!state.completed[key];
      const row = document.createElement('div');
      row.className = `task-row ${isDone ? 'done' : ''} ${isFuture ? 'locked' : ''}`;
      row.innerHTML = `<div class="chk-circle">${isDone ? '✓' : ''}</div><div class="task-text">${t}${isFuture ? ' 🔒' : ''}</div>`;
      row.onclick = () => {
        if (isFuture) {
          document.getElementById('lock-hint').textContent = '🔒 Locked — upcoming day tasks unlock on their scheduled date.';
          return;
        }
        state.completed[key] = !isDone;
        checkMondayWeeklyReset();
        if (!isDone) {
          state.weeklyCompleted[key] = true;
          playChime();
        } else {
          delete state.weeklyCompleted[key];
        }
        saveState(); renderChecklist();
      };
      div.appendChild(row);
    });
    return div;
  };

  // Render Today & Upcoming days at the top
  activeDays.forEach(item => box.appendChild(buildDayBlock(item)));

  // Archive past days into a clean collapsible section at the bottom
  if (pastDays.length) {
    const det = document.createElement('details');
    det.className = 'archived-details';
    det.innerHTML = `<summary>Archived Past Days (${pastDays.length}) — click to view</summary>`;
    pastDays.forEach(item => det.appendChild(buildDayBlock(item)));
    box.appendChild(det);
  }
}

function renderChart() {
  const chart = document.getElementById('study-chart');
  const today = new Date();
  const days = [];
  const count = rangeMode === '7d' ? 7 : rangeMode === '30d' ? 10 : Math.max(7, Object.keys(state.studyLogs).length);
  for (let i = Math.min(count, 10) - 1; i >= 0; i--) {
    const d = new Date(today); d.setDate(today.getDate() - i);
    const iso = d.toISOString().slice(0, 10);
    const log = state.studyLogs[iso] || {};
    const hrs = ((log.autoSec || 0) + (log.manualSec || 0)) / 3600;
    days.push({ iso, lbl: d.toLocaleDateString('en-US', { weekday: 'short' }), hrs, isToday: i === 0 });
  }
  const goalH = Number(state.dailyGoalHours || 8);
  const maxH = Math.max(goalH + 1, ...days.map(x => x.hrs));
  const goalPct = (goalH / maxH) * 100;
  chart.innerHTML = `<div class="goal-line" style="bottom:${goalPct}%"><span class="goal-tag">Target ${goalH}h</span></div>` +
    days.map(d => `
      <div class="bar-col ${d.isToday ? 'today' : ''}" data-iso="${d.iso}" data-lbl="${d.lbl}">
        <div class="bar-val">${d.hrs.toFixed(1)}h</div>
        <div class="bar-fill" style="height:${Math.max(5, (d.hrs / maxH) * 95)}%"></div>
        <div class="bar-lbl">${d.lbl}</div>
      </div>
    `).join('');
  chart.querySelectorAll('.bar-col').forEach(el => {
    el.onclick = () => openDayBreakdown(el.dataset.iso, el.dataset.lbl);
  });
}

function openDayBreakdown(iso, lbl) {
  const log = state.studyLogs[iso] || { appUsage: {} };
  const entries = Object.entries(log.appUsage || {}).sort((a,b) => b[1].sec - a[1].sec);
  const rows = entries.length ? entries.map(([name, m]) => `<tr><td>${name}</td><td>${m.sessions}x</td><td>${fmtHMS(m.sec)}</td></tr>`).join('') :
    `<tr><td colspan="3" style="color:var(--muted)">No per-app activity logged on ${iso} yet.</td></tr>`;
  openModal(`
    <h2 style="margin-bottom:12px;">App & Study Breakdown • ${lbl} (${iso})</h2>
    <table><thead><tr><th>App / Game / Website</th><th>Opened</th><th>Duration</th></tr></thead><tbody>${rows}</tbody></table>
  `);
}

function ensureChapterData(chapKey) {
  if (!state.chapterSections[chapKey]) {
    state.chapterSections[chapKey] = [
      { id: 'notes', title: 'Chapter Notes', desc: 'Detailed NCERT notes & explanations', files: [] },
      { id: 'short', title: 'Short Notes', desc: 'Quick 1-page summary & key reactions', files: [] },
      { id: 'mindmap', title: 'Mind Map', desc: 'Visual flowcharts, diagrams & concept maps', files: [] },
      { id: 'pyq', title: 'PYQs & Error Log', desc: 'Important previous year questions & mistakes', files: [] }
    ];
  }
  return state.chapterSections[chapKey];
}

function renderSubjects() {
  const navBars = document.getElementById('subjects-nav-bars');
  const grid = document.getElementById('subjects-grid');
  const bc = document.getElementById('sub-breadcrumb');
  const addSubBtn = document.getElementById('btn-add-subject');
  const addChapBtn = document.getElementById('btn-add-chapter');
  const addSecBtn = document.getElementById('btn-add-section');
  const backBtn = document.getElementById('btn-sub-back');

  navBars.innerHTML = '';
  grid.innerHTML = '';

  const subjects = Object.keys(state.catalog || {});
  if (!subjects.length) {
    expSub = expCls = expChap = expSec = null;
    bc.textContent = 'No subjects added yet';
    addSubBtn.style.display = 'inline-flex';
    addChapBtn.style.display = 'none';
    addSecBtn.style.display = 'none';
    backBtn.style.display = 'none';
    grid.className = '';
    grid.innerHTML = `
      <div class="card" style="text-align:center; padding:34px 20px;">
        <h3 style="margin-bottom:8px;">Your Syllabus Workspace Is Empty</h3>
        <div class="kpi-sub" style="margin-bottom:16px;">Drop your personalized JSON plan via <strong>+ AI Plan</strong> on Home, or create your first subject manually.</div>
        <button class="btn-pill primary" id="btn-empty-add-sub">+ Add Subject</button>
      </div>
    `;
    document.getElementById('btn-empty-add-sub').onclick = () => document.getElementById('btn-add-subject').click();
    return;
  }

  // Ensure active subject & class are valid
  if (!expSub || !state.catalog[expSub]) expSub = subjects[0];
  const classes = Object.keys(state.catalog[expSub] || {});
  if (!expCls || !state.catalog[expSub][expCls]) expCls = classes[0] || 'General';

  if (!expChap) {
    // SIMPLIFIED CHAPTER BROWSER: Subject Tabs + Class Pills + Chapters Grid on ONE screen!
    bc.textContent = `${expSub} • ${expCls}`;
    addSubBtn.style.display = 'inline-flex';
    addChapBtn.style.display = 'inline-flex';
    addSecBtn.style.display = 'none';
    backBtn.style.display = 'none';

    navBars.innerHTML = `
      <div class="tab-bar" id="sub-tab-bar">
        ${subjects.map(s => `<button class="tab-pill ${s === expSub ? 'active' : ''}" data-pick-sub="${s}">${s}</button>`).join('')}
      </div>
      ${classes.length > 1 ? `
        <div class="tab-bar" id="cls-tab-bar" style="margin-bottom:16px;">
          ${classes.map(cl => `<button class="svc-chip ${cl === expCls ? 'active' : ''}" style="${cl === expCls ? 'background:var(--accent);color:var(--accent-fg);border-color:var(--accent);' : ''}" data-pick-cls="${cl}">${cl} (${(state.catalog[expSub][cl] || []).length})</button>`).join('')}
        </div>
      ` : ''}
    `;

    navBars.querySelectorAll('[data-pick-sub]').forEach(b => {
      b.onclick = () => { expSub = b.dataset.pickSub; expCls = null; expChap = null; expSec = null; renderSubjects(); };
    });
    navBars.querySelectorAll('[data-pick-cls]').forEach(b => {
      b.onclick = () => { expCls = b.dataset.pickCls; expChap = null; expSec = null; renderSubjects(); };
    });

    grid.className = 'grid-3';
    const chaps = state.catalog[expSub][expCls] || [];
    if (!chaps.length) {
      grid.className = '';
      grid.innerHTML = '<div class="card"><div class="kpi-sub">No chapters in this section yet. Click "+ Add Chapter" above.</div></div>';
      return;
    }
    chaps.forEach(ch => {
      const chapKey = `${expSub}__${expCls}__${ch}`;
      const secs = ensureChapterData(chapKey);
      const totalFiles = secs.reduce((a, s) => a + (s.files?.length || 0), 0);
      const c = document.createElement('div');
      c.className = 'card';
      c.style.cursor = 'pointer';
      c.style.marginBottom = '0';
      const isChDone = !!(state.completedChapters && state.completedChapters[chapKey]);
      c.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:8px;">
          <div style="font-size:14.5px; font-weight:700; ${isChDone ? 'text-decoration:line-through;color:var(--muted);' : ''}">${ch}</div>
          <div class="chk-circle" data-toggle-ch="1" title="Mark Chapter Complete" style="${isChDone ? 'background:var(--accent);border-color:var(--accent);' : ''}">${isChDone ? '✓' : ''}</div>
        </div>
        <div class="kpi-sub">${totalFiles} saved ${totalFiles === 1 ? 'file' : 'files'} • ${secs.length} sections</div>
      `;
      c.onclick = (ev) => {
        if (ev.target.closest('[data-toggle-ch]')) {
          ev.stopPropagation();
          if (!state.completedChapters) state.completedChapters = {};
          state.completedChapters[chapKey] = !isChDone;
          checkMondayWeeklyReset();
          if (!isChDone) {
            state.weeklyCompleted['ch_' + chapKey] = true;
            playChime();
          } else {
            delete state.weeklyCompleted['ch_' + chapKey];
          }
          saveState();
          updateProgressBars();
          renderSubjects();
          return;
        }
        expChap = ch; expSec = secs[0]?.id || 'notes'; renderSubjects();
      };
      grid.appendChild(c);
    });
  } else {
    // CHAPTER WORKSPACE: Section Tabs at top + Sleek Visual Card Grid (NO File Explorer list, NO local path!)
    const chapKey = `${expSub}__${expCls}__${expChap}`;
    const secs = ensureChapterData(chapKey);
    if (!expSec || !secs.find(s => s.id === expSec)) expSec = secs[0].id;
    const activeSec = secs.find(s => s.id === expSec) || secs[0];

    bc.textContent = `${expSub} • ${expCls} • ${expChap}`;
    addSubBtn.style.display = 'none';
    addChapBtn.style.display = 'none';
    addSecBtn.style.display = 'inline-flex';
    backBtn.style.display = 'inline-flex';

    navBars.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:16px;">
        <div class="tab-bar" style="margin-bottom:0;">
          ${secs.map(s => `<button class="tab-pill ${s.id === activeSec.id ? 'active' : ''}" data-pick-sec="${s.id}">${s.title} (${s.files.length})</button>`).join('')}
        </div>
        <label class="btn-pill primary" style="cursor:pointer;">
          + Add PDF / Page
          <input type="file" id="inp-sec-files" multiple accept=".pdf,image/*" style="display:none;" />
        </label>
      </div>
    `;

    navBars.querySelectorAll('[data-pick-sec]').forEach(b => {
      b.onclick = () => { expSec = b.dataset.pickSec; renderSubjects(); };
    });

    document.getElementById('inp-sec-files').onchange = async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      for (const f of files) {
        const buf = await f.arrayBuffer();
        const byteArr = Array.from(new Uint8Array(buf));
        let savedPath = '';
        try {
          savedPath = await invoke?.('save_chapter_file', { relKey: `${chapKey}_${activeSec.id}`, fileName: f.name, bytes: byteArr }) || '';
        } catch {}
        activeSec.files.push({
          name: f.name,
          path: savedPath,
          mime: f.type || (f.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/png'),
          pageHighlights: {}
        });
      }
      playChime(); saveState(); renderSubjects();
    };

    if (!activeSec.files.length) {
      grid.className = '';
      grid.innerHTML = `
        <div class="card" style="text-align:center; padding:32px 20px;">
          <h3 style="margin-bottom:6px;">${activeSec.title}</h3>
          <div class="kpi-sub">No PDFs or pages here yet. Click <strong>+ Add PDF / Page</strong> above to add your notes.</div>
        </div>
      `;
      return;
    }

    grid.className = 'grid-3';
    activeSec.files.forEach((f, idx) => {
      const isPdf = f.name.toLowerCase().endsWith('.pdf');
      const card = document.createElement('div');
      card.className = 'file-card';
      card.innerHTML = `
        <div>
          <div class="file-badge">${isPdf ? 'PDF Document' : 'Image Note'}</div>
          <div class="file-name" style="margin-top:10px;">${f.name.replace(/\.[^.]+$/, '')}</div>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:4px;">
          <button class="btn-pill primary sm" data-view-file="${idx}">View</button>
          <button class="icon-btn danger" data-del-file="${idx}" title="Delete File">${TRASH_SVG}</button>
        </div>
      `;
      grid.appendChild(card);
    });

    grid.querySelectorAll('[data-view-file]').forEach(btn => {
      btn.onclick = () => openBuiltInPdfViewer(activeSec, Number(btn.dataset.viewFile));
    });
    grid.querySelectorAll('[data-del-file]').forEach(btn => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.delFile);
        const f = activeSec.files[idx];
        confirmDelete('Delete File?', `Remove "${f?.name || 'this file'}" from ${activeSec.title}?`, () => {
          activeSec.files.splice(idx, 1);
          saveState(); renderSubjects();
        });
      };
    });
  }
}

async function openBuiltInPdfViewer(sec, fileIdx) {
  const fileObj = sec.files[fileIdx];
  if (!fileObj) return;
  if (!fileObj.pageHighlights || typeof fileObj.pageHighlights !== 'object') {
    fileObj.pageHighlights = {};
  }

  let rawBytes = null;
  try {
    const bytes = await invoke?.('read_file_bytes', { filePath: fileObj.path });
    if (bytes && bytes.length) rawBytes = new Uint8Array(bytes);
  } catch {}

  const isPdf = fileObj.name.toLowerCase().endsWith('.pdf');
  const cleanTitle = fileObj.name.replace(/\.[^.]+$/, '');

  openModal(`
    <div class="pdf-toolbar">
      <div>
        <h3 style="font-size:16px;">${cleanTitle}</h3>
        <div class="kpi-sub" id="pdf-status-sub">Loading pages...</div>
      </div>
      <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
        <button class="btn-pill sm primary" id="btn-mode-scroll">Scroll</button>
        <button class="btn-pill sm" id="btn-mode-hl">Highlighter</button>
        <button class="btn-pill sm" id="btn-mode-erase">Eraser</button>
        <div class="swatch selected" data-hl-col="#fde047" style="background:#fde047;" title="Yellow Highlighter"></div>
        <div class="swatch" data-hl-col="#86efac" style="background:#86efac;" title="Green Highlighter"></div>
        <div class="swatch" data-hl-col="#f9a8d4" style="background:#f9a8d4;" title="Pink Highlighter"></div>
        <div class="swatch" data-hl-col="#93c5fd" style="background:#93c5fd;" title="Blue Highlighter"></div>
        <button class="btn-pill sm" id="btn-fit-page">Fit Page</button>
        <button class="btn-pill sm" id="btn-fit-width">Fit Width</button>
        <button class="btn-pill sm" id="btn-zoom-out">−</button>
        <button class="btn-pill sm" id="btn-zoom-in">+</button>
        <button class="btn-pill sm" id="btn-pdf-fs">Fullscreen (F11)</button>
        <button class="btn-pill sm danger" id="btn-clear-hl">Clear All</button>
      </div>
    </div>
    <div class="pdf-scroll-area" id="pdf-scroll-area"></div>
  `, true);

  const scrollArea = document.getElementById('pdf-scroll-area');
  const statusSub = document.getElementById('pdf-status-sub');
  if (!rawBytes) {
    statusSub.textContent = 'File could not be read.';
    return;
  }

  let toolMode = 'scroll'; // 'scroll' | 'hl' | 'erase'
  let hlColor = '#fde047';
  let fitMode = 'page'; // 'page' | 'width' | 'manual'
  let zoomScale = null;
  let pageCanvases = []; // { pageNum, hlCanvas, hlCtx, card }

  const updateToolClasses = () => {
    document.getElementById('btn-mode-scroll').classList.toggle('primary', toolMode === 'scroll');
    document.getElementById('btn-mode-hl').classList.toggle('primary', toolMode === 'hl');
    document.getElementById('btn-mode-erase').classList.toggle('primary', toolMode === 'erase');
    pageCanvases.forEach(p => {
      p.hlCanvas.classList.toggle('draw-mode', toolMode === 'hl');
      p.hlCanvas.classList.toggle('erase-mode', toolMode === 'erase');
    });
  };

  function bindHighlightCanvas(hlCanvas, pageNum) {
    const ctx = hlCanvas.getContext('2d');
    if (fileObj.pageHighlights[pageNum]) {
      const img = new Image();
      img.onload = () => ctx.drawImage(img, 0, 0, hlCanvas.width, hlCanvas.height);
      img.src = fileObj.pageHighlights[pageNum];
    }

    let drawing = false;
    let lastX = 0, lastY = 0;

    const getPos = (e) => {
      const r = hlCanvas.getBoundingClientRect();
      return [
        (e.clientX - r.left) * (hlCanvas.width / r.width),
        (e.clientY - r.top) * (hlCanvas.height / r.height)
      ];
    };

    hlCanvas.onmousedown = (e) => {
      if (toolMode === 'scroll' || e.button !== 0) return;
      drawing = true;
      [lastX, lastY] = getPos(e);
    };

    hlCanvas.onmousemove = (e) => {
      if (!drawing) return;
      const [x, y] = getPos(e);
      ctx.save();
      if (toolMode === 'erase') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.lineWidth = 28;
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = hlColor;
        ctx.lineWidth = 22;
      }
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(lastX, lastY);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.restore();
      lastX = x; lastY = y;
    };

    const finish = () => {
      if (!drawing) return;
      drawing = false;
      fileObj.pageHighlights[pageNum] = hlCanvas.toDataURL('image/png');
      saveState();
    };
    hlCanvas.onmouseup = finish;
    hlCanvas.onmouseleave = finish;

    pageCanvases.push({ pageNum, hlCanvas, hlCtx: ctx, card: hlCanvas.parentElement });
  }

  async function renderDocumentPages() {
    scrollArea.innerHTML = '';
    pageCanvases = [];

    if (!isPdf) {
      statusSub.textContent = 'Image Note • Highlights stay anchored on page';
      cleanupViewerResources();
      const url = URL.createObjectURL(new Blob([rawBytes], { type: fileObj.mime || 'image/png' }));
      activeBlobUrls.push(url);
      const img = new Image();
      img.onload = () => {
        const availW = Math.max(360, scrollArea.clientWidth - 48);
        const availH = Math.max(360, scrollArea.clientHeight - 44);
        if (fitMode === 'page') {
          zoomScale = Math.min(availW / Math.max(1, img.naturalWidth), availH / Math.max(1, img.naturalHeight));
        } else if (fitMode === 'width') {
          zoomScale = availW / Math.max(1, img.naturalWidth);
        }
        const w = Math.max(160, Math.round(img.naturalWidth * zoomScale));
        const h = Math.max(160, Math.round(img.naturalHeight * zoomScale));
        const card = document.createElement('div');
        card.className = 'pdf-page-card';
        card.style.width = `${w}px`;
        card.style.height = `${h}px`;

        const baseImg = document.createElement('img');
        baseImg.src = url;
        baseImg.style.width = '100%';
        baseImg.style.height = '100%';
        baseImg.style.display = 'block';

        const hlCanvas = document.createElement('canvas');
        hlCanvas.className = 'pdf-hl-canvas';
        hlCanvas.width = w;
        hlCanvas.height = h;

        card.appendChild(baseImg);
        card.appendChild(hlCanvas);
        scrollArea.appendChild(card);
        bindHighlightCanvas(hlCanvas, 1);
        updateToolClasses();
      };
      img.src = url;
      return;
    }

    if (!window.pdfjsLib) {
      statusSub.textContent = 'Offline fallback viewer (connect once to load native page highlighter)';
      const url = URL.createObjectURL(new Blob([rawBytes], { type: 'application/pdf' }));
      scrollArea.innerHTML = `<iframe style="width:100%;height:100%;border:none;border-radius:12px;" src="${url}"></iframe>`;
      return;
    }

    window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    try {
      cleanupViewerResources();
      const pdf = await window.pdfjsLib.getDocument({ data: rawBytes.slice() }).promise;
      activePdfDoc = pdf;
      statusSub.textContent = `${pdf.numPages} ${pdf.numPages === 1 ? 'page' : 'pages'} • Native translucent highlighter anchored to each page`;

      const firstPage = await pdf.getPage(1);
      const baseVp = firstPage.getViewport({ scale: 1.0 });
      const availW = Math.max(380, scrollArea.clientWidth - 52);
      const availH = Math.max(380, scrollArea.clientHeight - 44);
      if (fitMode === 'page' || !zoomScale) {
        zoomScale = Math.min(availW / baseVp.width, availH / baseVp.height);
        zoomScale = Math.min(2.6, Math.max(0.55, zoomScale));
      } else if (fitMode === 'width') {
        zoomScale = Math.min(2.6, Math.max(0.65, availW / baseVp.width));
      }
      const estW = Math.floor(baseVp.width * zoomScale);
      const estH = Math.floor(baseVp.height * zoomScale);

      if (window.__arcPdfObserver) {
        try { window.__arcPdfObserver.disconnect(); } catch {}
      }

      const renderSinglePage = async (card, num) => {
        if (card.dataset.rendered === '1' || card.dataset.rendering === '1') return;
        card.dataset.rendering = '1';
        try {
          const page = await pdf.getPage(num);
          const viewport = page.getViewport({ scale: zoomScale });
          const pw = Math.floor(viewport.width);
          const ph = Math.floor(viewport.height);
          card.style.width = `${pw}px`;
          card.style.height = `${ph}px`;

          const renderCanvas = document.createElement('canvas');
          renderCanvas.className = 'pdf-render-canvas';
          renderCanvas.width = pw;
          renderCanvas.height = ph;

          const hlCanvas = document.createElement('canvas');
          hlCanvas.className = 'pdf-hl-canvas';
          hlCanvas.width = pw;
          hlCanvas.height = ph;

          const badge = card.querySelector('.pdf-page-num');
          card.insertBefore(renderCanvas, badge);
          card.insertBefore(hlCanvas, badge);

          await page.render({ canvasContext: renderCanvas.getContext('2d'), viewport }).promise;
          bindHighlightCanvas(hlCanvas, num);
          updateToolClasses();
          card.dataset.rendered = '1';
        } catch {}
        card.dataset.rendering = '0';
      };

      const unloadSinglePage = (card) => {
        if (card.dataset.rendered !== '1') return;
        const rCvs = card.querySelector('.pdf-render-canvas');
        const hCvs = card.querySelector('.pdf-hl-canvas');
        if (rCvs) { rCvs.width = 0; rCvs.height = 0; rCvs.remove(); }
        if (hCvs) { hCvs.width = 0; hCvs.height = 0; hCvs.remove(); }
        pageCanvases = pageCanvases.filter(p => p.card !== card);
        card.dataset.rendered = '0';
      };

      const io = new IntersectionObserver((entries) => {
        entries.forEach(ent => {
          const card = ent.target;
          const num = Number(card.dataset.pageNum);
          if (ent.isIntersecting) {
            renderSinglePage(card, num);
          } else {
            unloadSinglePage(card);
          }
        });
      }, { root: scrollArea, rootMargin: '600px 0px' });
      window.__arcPdfObserver = io;

      for (let num = 1; num <= pdf.numPages; num++) {
        const card = document.createElement('div');
        card.className = 'pdf-page-card';
        card.dataset.pageNum = String(num);
        card.dataset.rendered = '0';
        card.style.width = `${estW}px`;
        card.style.height = `${estH}px`;

        const badge = document.createElement('div');
        badge.className = 'pdf-page-num';
        badge.textContent = `Page ${num} / ${pdf.numPages}`;

        card.appendChild(badge);
        scrollArea.appendChild(card);
        io.observe(card);
      }
      updateToolClasses();
    } catch (err) {
      statusSub.textContent = 'Could not render PDF pages: ' + err;
    }
  }

  document.getElementById('btn-mode-scroll').onclick = () => { toolMode = 'scroll'; updateToolClasses(); };
  document.getElementById('btn-mode-hl').onclick = () => { toolMode = 'hl'; updateToolClasses(); };
  document.getElementById('btn-mode-erase').onclick = () => { toolMode = 'erase'; updateToolClasses(); };

  document.querySelectorAll('.pdf-toolbar [data-hl-col]').forEach(sw => {
    sw.onclick = () => {
      hlColor = sw.dataset.hlCol;
      toolMode = 'hl';
      document.querySelectorAll('.pdf-toolbar [data-hl-col]').forEach(x => x.classList.toggle('selected', x === sw));
      updateToolClasses();
    };
  });

  isPdfModalOpen = true;
  window.__arcPdfRender = renderDocumentPages;
  window.__arcPdfNav = (dir) => {
    const cards = Array.from(scrollArea.querySelectorAll('.pdf-page-card'));
    if (!cards.length) return;
    if (dir === 'up') { scrollArea.scrollBy({ top: -160, behavior: 'smooth' }); return; }
    if (dir === 'down') { scrollArea.scrollBy({ top: 160, behavior: 'smooth' }); return; }
    const curTop = scrollArea.scrollTop + 40;
    let curIdx = 0;
    cards.forEach((c, i) => { if (c.offsetTop <= curTop) curIdx = i; });
    const nextIdx = Math.max(0, Math.min(cards.length - 1, curIdx + (dir === 'next' ? 1 : -1)));
    cards[nextIdx].scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  document.getElementById('btn-fit-page').onclick = () => { fitMode = 'page'; renderDocumentPages(); };
  document.getElementById('btn-fit-width').onclick = () => { fitMode = 'width'; renderDocumentPages(); };
  document.getElementById('btn-zoom-in').onclick = () => { fitMode = 'manual'; zoomScale = Math.min(3.2, (zoomScale || 1.2) + 0.2); renderDocumentPages(); };
  document.getElementById('btn-zoom-out').onclick = () => { fitMode = 'manual'; zoomScale = Math.max(0.5, (zoomScale || 1.2) - 0.2); renderDocumentPages(); };
  document.getElementById('btn-pdf-fs').onclick = async () => {
    await togglePdfFullscreen();
    setTimeout(() => renderDocumentPages(), 120);
  };

  document.getElementById('btn-clear-hl').onclick = () => {
    confirmDelete('Clear All Highlights?', `Remove all saved highlights on "${cleanTitle}"?`, () => {
      fileObj.pageHighlights = {};
      saveState();
      renderDocumentPages();
    });
  };

  renderDocumentPages();
}

function renderStats() {
  const subs = state.subjectConfig || DEFAULT_STATE.subjectConfig;
  const maxTotal = subs.reduce((a, s) => a + Number(s.maxMarks || 100), 0);
  const mocks = state.mocks || [];
  const latest = mocks[mocks.length - 1];
  const prev = mocks[mocks.length - 2];
  const delta = latest && prev ? (latest.total - prev.total) : null;

  document.getElementById('stats-kpis').innerHTML = `
    <div class="card"><div class="kpi-label">Latest Score</div><div class="kpi-val">${latest ? latest.total + '/' + maxTotal : '--'}</div></div>
    <div class="card"><div class="kpi-label">Improvement vs Last</div><div class="kpi-val">${delta !== null ? (delta >= 0 ? '+'+delta : delta) : '--'}</div></div>
    <div class="card"><div class="kpi-label">Tests Logged</div><div class="kpi-val">${mocks.length}</div></div>
  `;

  document.getElementById('stats-thead').innerHTML = `<tr><th>Date</th><th>Test</th>${subs.map(s => `<th>${s.name} (/${s.maxMarks})</th>`).join('')}<th>Total (/${maxTotal})</th><th>vs Last</th><th style="text-align:right;">Delete</th></tr>`;
  document.getElementById('stats-tbody').innerHTML = mocks.length ? mocks.map((m, i) => {
    const d = i === 0 ? 'Baseline' : ((m.total - mocks[i-1].total) >= 0 ? '+' : '') + (m.total - mocks[i-1].total);
    const cols = subs.map((s, si) => {
      const val = m.scores ? (m.scores[s.key] ?? 0) : (si === 0 ? m.bio : si === 1 ? m.phy : m.chem) ?? 0;
      return `<td>${val} / ${s.maxMarks}</td>`;
    }).join('');
    return `<tr><td>${m.date}</td><td>${m.name}</td>${cols}<td><strong>${m.total} / ${maxTotal}</strong></td><td>${d}</td><td style="text-align:right;"><button class="icon-btn danger" data-del-mock="${i}" title="Delete Test">${TRASH_SVG}</button></td></tr>`;
  }).join('') : `<tr><td colspan="${subs.length + 5}" style="color:var(--muted);">No tests logged yet. Click "+ Log Test Marks" to record your first test.</td></tr>`;

  document.querySelectorAll('[data-del-mock]').forEach(btn => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.delMock);
      const m = state.mocks[idx];
      confirmDelete('Delete Test Record?', `Remove "${m?.name || 'this test'}" (${m?.date || ''}) from your statistics?`, () => {
        state.mocks.splice(idx, 1);
        saveState(); renderStats();
      });
    };
  });
}

function renderAlarms() {
  const tbody = document.querySelector('#alarms-table tbody');
  renderNextAlarmCountdown();
  if (!state.alarms || !state.alarms.length) {
    tbody.innerHTML = '<tr><td colspan="4" style="color:var(--muted);">No alarms scheduled yet. Click "+ Add Alarm" above.</td></tr>';
    return;
  }
  tbody.innerHTML = state.alarms.map((a, idx) => `
    <tr>
      <td><strong>${a.time}</strong></td>
      <td>${a.label}</td>
      <td><span class="svc-chip" style="cursor:default;">${a.kind}</span></td>
      <td style="text-align:right;">
        <button class="icon-btn danger" data-del-alarm="${idx}" title="Delete Alarm">${TRASH_SVG}</button>
      </td>
    </tr>
  `).join('');
  tbody.querySelectorAll('[data-del-alarm]').forEach(btn => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.delAlarm);
      const a = state.alarms[idx];
      confirmDelete('Delete Alarm?', `Remove "${a?.label || 'this alarm'}" (${a?.time || ''})?`, () => {
        state.alarms.splice(idx, 1);
        saveState(); renderAlarms();
      });
    };
  });
}

function renderTargets() {
  const tbody = document.querySelector('#targets-table tbody');
  const list = state.targets || [];
  tbody.innerHTML = list.length ? list.map((t) => `
    <tr>
      <td><strong>${t.name}</strong></td>
      <td>${t.rank || '--'}</td>
      <td>${t.score || '--'}</td>
    </tr>
  `).join('') : '<tr><td colspan="3" style="color:var(--muted);">No targets added yet.</td></tr>';
}

function renderNextAlarmCountdown() {
  const cdEl = document.getElementById('next-alarm-countdown');
  const dtEl = document.getElementById('next-alarm-detail');
  if (!cdEl || !dtEl) return;
  const alarms = state.alarms || [];
  if (!alarms.length) {
    cdEl.textContent = 'No alarms scheduled';
    dtEl.textContent = '';
    return;
  }
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let best = null;
  let bestDiff = 99999;

  for (const a of alarms) {
    const parts = String(a.time || '').split(':');
    if (parts.length !== 2) continue;
    const ah = Number(parts[0]), am = Number(parts[1]);
    if (Number.isNaN(ah) || Number.isNaN(am)) continue;
    let diff = (ah * 60 + am) - nowMin;
    if (diff <= 0) diff += 1440; // Tomorrow
    if (diff < bestDiff) {
      bestDiff = diff;
      best = a;
    }
  }
  if (!best) return;
  const hrs = Math.floor(bestDiff / 60);
  const mins = bestDiff % 60;
  const timeStr = hrs > 0 ? `in ${hrs}h ${mins}m` : `in ${mins} min`;
  cdEl.textContent = `${best.label} (${best.time}) — ${timeStr}`;
  dtEl.textContent = `${best.kind || 'study'}`;
}

function renderAll() {
  renderCarousel();
  renderChecklist();
  renderChart();
  renderSubjects();
  renderStats();
  renderAlarms();
  renderTargets();
  renderRoadmap();
  renderNextAlarmCountdown();
  updateProgressBars();
  const rTbody = document.querySelector('#routine-table tbody');
  rTbody.innerHTML = (state.routine && state.routine.length)
    ? state.routine.map(r => `<tr><td><strong>${r[0]}</strong></td><td>${r[1]}</td></tr>`).join('')
    : '<tr><td colspan="2" style="color:var(--muted);">No weekly routine loaded yet. Drop a JSON plan in "+ AI Plan".</td></tr>';
}

function openModal(html, wide = false) {
  const box = document.getElementById('modal-content');
  box.className = wide ? 'modal-box wide' : 'modal-box';
  box.innerHTML = html + `<div style="text-align:right;margin-top:14px;"><button class="btn-pill" id="m-close">Close</button></div>`;
  document.getElementById('modal').classList.add('open');
  document.getElementById('m-close').onclick = async () => {
    if (document.getElementById('modal').classList.contains('pdf-fs')) {
      await togglePdfFullscreen(false);
    }
    isPdfModalOpen = false;
    cleanupViewerResources();
    document.getElementById('modal').classList.remove('open');
  };
}

function confirmDelete(title, message, onConfirm) {
  openModal(`
    <h2 style="margin-bottom:8px;">${title}</h2>
    <div class="kpi-sub" style="margin-bottom:16px;">${message}</div>
    <div style="display:flex; gap:10px; justify-content:flex-end;">
      <button class="btn-pill danger" id="btn-confirm-del">Yes, Delete</button>
    </div>
  `);
  document.getElementById('btn-confirm-del').onclick = () => {
    onConfirm();
    document.getElementById('modal').classList.remove('open');
  };
}


// Navigation & Controls
document.querySelectorAll('.nav-item[data-page]').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.getElementById('page-' + btn.dataset.page).classList.add('active');
    if (btn.dataset.page === 'roadmap') loadExamNotifications(false);
  };
});
document.getElementById('btn-toggle-sidebar').onclick = () => {
  document.getElementById('sidebar').classList.toggle('collapsed');
};
document.getElementById('btn-fullscreen').onclick = async () => {
  const win = getCurrentWindow?.();
  if (win) await win.setFullscreen(!(await win.isFullscreen()));
};
let isPdfModalOpen = false;
let activeBlobUrls = [];
let activePdfDoc = null;
function cleanupViewerResources() {
  activeBlobUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch {} });
  activeBlobUrls = [];
  if (window.__arcPdfObserver) { try { window.__arcPdfObserver.disconnect(); } catch {} window.__arcPdfObserver = null; }
  if (activePdfDoc) { try { activePdfDoc.destroy(); } catch {} activePdfDoc = null; }
}
async function togglePdfFullscreen(forceState) {
  const modalEl = document.getElementById('modal');
  const win = getCurrentWindow?.();
  const nextFs = typeof forceState === 'boolean' ? forceState : !modalEl.classList.contains('pdf-fs');
  modalEl.classList.toggle('pdf-fs', nextFs);
  const fsBtn = document.getElementById('btn-pdf-fs');
  if (fsBtn) fsBtn.textContent = nextFs ? 'Exit Fullscreen (F11)' : 'Fullscreen (F11)';
  if (win) await win.setFullscreen(nextFs);
}

window.addEventListener('keydown', async (e) => {
  if (e.key === 'F11' && !e.repeat) {
    e.preventDefault();
    if (isPdfModalOpen) {
      await togglePdfFullscreen();
      setTimeout(() => window.__arcPdfRender?.(), 120);
    } else {
      const win = getCurrentWindow?.();
      if (win) await win.setFullscreen(!(await win.isFullscreen()));
    }
  } else if (isPdfModalOpen) {
    if (e.key === 'Escape' && document.getElementById('modal').classList.contains('pdf-fs')) {
      await togglePdfFullscreen(false);
      setTimeout(() => window.__arcPdfRender?.(), 120);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault(); window.__arcPdfNav?.('down');
    } else if (e.key === 'ArrowUp') {
      e.preventDefault(); window.__arcPdfNav?.('up');
    } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault(); window.__arcPdfNav?.('next');
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault(); window.__arcPdfNav?.('prev');
    } else if (e.key === '+' || e.key === '=') {
      document.getElementById('btn-zoom-in')?.click();
    } else if (e.key === '-') {
      document.getElementById('btn-zoom-out')?.click();
    }
  }
});

// Study Audio & Synced Media Controls
document.getElementById('btn-start-studying').onclick = () => invoke?.('open_external_target', { target: state.studyUrl, mode: state.studyMode || 'link' });
document.querySelectorAll('.svc-chip[data-url]').forEach(btn => {
  btn.onclick = () => invoke?.('open_external_target', { target: btn.dataset.url });
});
document.getElementById('btn-prev-track').onclick = () => invoke?.('send_media_key', { key: 'prev' });
document.getElementById('btn-play-pause').onclick = () => {
  manualMediaOverrideUntil = Date.now() + 3000;
  setPlayingState(!isPlaying, true);
  invoke?.('send_media_key', { key: 'play_pause' });
};
document.getElementById('btn-next-track').onclick = () => invoke?.('send_media_key', { key: 'next' });

// + AI Plan Modal: Top = Download Prompt Guide PDF | Bottom = Drop/Pick .json File (or paste JSON)
document.getElementById('btn-ai-plan').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:6px;">+ Personalize Arc. with AI Study Plan</h2>
    <div class="kpi-sub" style="margin-bottom:14px;">Step 1: Download the Prompt & JSON Guide PDF and share it with Gemini, ChatGPT, or Claude.<br/>Step 2: Drop your <strong>.json</strong> file below (or click to browse) to load your entire schedule, alarms & syllabus instantly.</div>

    <div class="day-block" style="display:flex; justify-content:space-between; align-items:center; gap:12px; margin-bottom:16px;">
      <div>
        <strong>Step 1 • AI Prompt & JSON Schema Guide (PDF)</strong>
        <div class="kpi-sub">Prompt & structure for any exam, subjects, and routine</div>
      </div>
      <a class="btn-pill primary" href="assets/Arc_AI_Plan_Prompt_Guide.pdf" download="Arc_AI_Plan_Prompt_Guide.pdf">Download Prompt PDF</a>
    </div>

    <div style="margin-bottom:12px;">
      <label class="form-label">Step 2 • Drop or Select Your AI Plan (.json file)</label>
      <div class="dropzone" id="ai-dropzone">
        <div style="font-weight:700; font-size:13.5px; margin-bottom:4px;" id="ai-drop-title">Drop your .json file here, or click to browse</div>
        <div class="kpi-sub">Supports any Arc. study plan JSON file (e.g. sample_ai_study_plan.json)</div>
        <input type="file" id="ai-json-file" accept=".json,application/json" style="display:none;" />
      </div>
    </div>

    <details style="margin-bottom:10px;">
      <summary class="kpi-sub" style="cursor:pointer; font-weight:700;">Or paste plan text manually</summary>
      <textarea class="input-pill" id="ai-json-input" style="min-height:110px; margin-top:8px; font-family:Consolas, monospace;" placeholder='Paste raw JSON here...'></textarea>
    </details>

    <div id="ai-json-err" style="color:#f87171; font-size:12px; margin-bottom:8px;"></div>
    <button class="btn-pill primary" id="btn-apply-ai-json">Apply Study Plan</button>
  `);

  let loadedJsonText = '';
  const dz = document.getElementById('ai-dropzone');
  const fileInp = document.getElementById('ai-json-file');
  const dropTitle = document.getElementById('ai-drop-title');
  const errEl = document.getElementById('ai-json-err');

  const readJsonFile = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      loadedJsonText = String(reader.result || '').trim();
      document.getElementById('ai-json-input').value = loadedJsonText;
      dropTitle.textContent = `Loaded: ${file.name} — Click "Apply Study Plan"`;
      errEl.textContent = '';
    };
    reader.readAsText(file);
  };

  dz.onclick = () => fileInp.click();
  fileInp.onchange = (e) => readJsonFile(e.target.files?.[0]);
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
  dz.ondragleave = () => dz.classList.remove('dragover');
  dz.ondrop = (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    readJsonFile(e.dataTransfer?.files?.[0]);
  };

  document.getElementById('btn-apply-ai-json').onclick = () => {
    const raw = (document.getElementById('ai-json-input').value || loadedJsonText).trim();
    if (!raw) {
      errEl.textContent = 'Please drop a .json file or paste your JSON plan first.';
      return;
    }
    try {
      const cleanJson = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '');
      const plan = JSON.parse(cleanJson);
      if (plan.goalTitle) state.goalTitle = plan.goalTitle;
      if (plan.goalSub) state.goalSub = plan.goalSub;
      if (plan.dailyGoalHours) state.dailyGoalHours = Number(plan.dailyGoalHours);
      if (plan.studyUrl) state.studyUrl = plan.studyUrl;
      if (Array.isArray(plan.subjectConfig) && plan.subjectConfig.length) state.subjectConfig = plan.subjectConfig;
      if (Array.isArray(plan.scheduleSlots) && plan.scheduleSlots.length) state.scheduleSlots = plan.scheduleSlots;
      if (Array.isArray(plan.alarms)) state.alarms = plan.alarms;
      if (Array.isArray(plan.routine)) state.routine = plan.routine;
      if (Array.isArray(plan.targets)) state.targets = plan.targets;
      if (plan.roadmap && typeof plan.roadmap === 'object') state.roadmap = plan.roadmap;
      if (Array.isArray(plan.weeks) && plan.weeks.length) { state.weeks = plan.weeks; weekIdx = 0; }
      if (plan.catalog && typeof plan.catalog === 'object') { state.catalog = plan.catalog; expSub = expCls = expChap = expSec = null; }

      document.getElementById('goal-title').textContent = state.goalTitle;
      document.getElementById('goal-sub').textContent = state.goalSub;
      document.getElementById('analytics-heading').textContent = `Progress & Study Analytics (${state.dailyGoalHours}h Target)`;
      document.getElementById('inp-study-url').value = state.studyUrl;
  syncLaunchModeUI(state.studyMode || 'link');
  document.getElementById('chk-autostart').checked = state.autoStart !== false;
  document.getElementById('inp-gemini-key').value = state.geminiApiKey || '';

      playChime(); saveState(); renderAll();
      document.getElementById('modal').classList.remove('open');
    } catch (e) {
      errEl.textContent = 'Invalid JSON file: ' + e.message;
    }
  };
};

// + Add Alarm

document.getElementById('btn-open-add-alarm').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Scheduled Alarm</h2>
    <div style="display:grid; gap:12px;">
      <div>
        <label class="form-label">Alarm Time (24-Hour)</label>
        <input class="input-pill" id="al-time" type="time" value="20:00" />
      </div>
      <div>
        <label class="form-label">Alarm Label</label>
        <input class="input-pill" id="al-label" placeholder="e.g. Evening Physics Revision" />
      </div>
      <div>
        <label class="form-label">Category</label>
        <select class="input-pill" id="al-kind">
          <option value="study">study</option>
          <option value="wake">wake</option>
          <option value="test">test</option>
          <option value="sleep">sleep</option>
        </select>
      </div>
      <button class="btn-pill primary" id="al-save">Save Alarm</button>
    </div>
  `);
  document.getElementById('al-save').onclick = () => {
    const t = document.getElementById('al-time').value || '20:00';
    const lbl = document.getElementById('al-label').value.trim() || 'Study Session Reminder';
    const kind = document.getElementById('al-kind').value;
    state.alarms.push({ time: t, label: lbl, kind });
    playChime(); saveState(); renderAlarms();
    document.getElementById('modal').classList.remove('open');
  };
};

// + Add Chapter Button inside Subjects -> Class
document.getElementById('btn-add-chapter').onclick = () => {
  if (!expSub || !expCls) return;
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Chapter to ${expSub} (${expCls})</h2>
    <div style="display:grid; gap:12px;">
      <input class="input-pill" id="new-chap-name" placeholder="e.g. 14. Ecosystem & Biodiversity" />
      <button class="btn-pill primary" id="save-new-chap">Add Chapter</button>
    </div>
  `);
  document.getElementById('save-new-chap').onclick = () => {
    const name = document.getElementById('new-chap-name').value.trim();
    if (name) {
      state.catalog[expSub][expCls].push(name);
      playChime(); saveState(); renderSubjects();
    }
    document.getElementById('modal').classList.remove('open');
  };
};

// + Add Section Button inside a Chapter (adds custom folder alongside Chapter Notes, Short Notes, Mind Map, PYQs)
document.getElementById('btn-add-section').onclick = () => {
  if (!expSub || !expCls || !expChap) return;
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Section Folder in ${expChap}</h2>
    <div style="display:grid; gap:12px;">
      <div>
        <label class="form-label">Section Title</label>
        <input class="input-pill" id="new-sec-title" placeholder="e.g. Formula Sheet / NCERT Highlighted / Diagrams" />
      </div>
      <div>
        <label class="form-label">Description</label>
        <input class="input-pill" id="new-sec-desc" placeholder="Short description of files in this section" />
      </div>
      <button class="btn-pill primary" id="save-new-sec">Create Section Folder</button>
    </div>
  `);
  document.getElementById('save-new-sec').onclick = () => {
    const title = document.getElementById('new-sec-title').value.trim();
    const desc = document.getElementById('new-sec-desc').value.trim() || 'Custom study files & PDFs';
    if (title) {
      const chapKey = `${expSub}__${expCls}__${expChap}`;
      const secs = ensureChapterData(chapKey);
      secs.push({ id: 'sec_' + Date.now(), title, desc, files: [] });
      playChime(); saveState(); renderSubjects();
    }
    document.getElementById('modal').classList.remove('open');
  };
};

// + Log Test Marks Modal: REJECTS extra digits that exceed maxMarks (typing 255 then 5 stays 255 instead of turning into 360!)
document.getElementById('btn-open-log-test').onclick = () => {
  const subs = state.subjectConfig || DEFAULT_STATE.subjectConfig;
  const maxTotal = subs.reduce((a, s) => a + Number(s.maxMarks || 100), 0);

  openModal(`
    <h2 style="margin-bottom:6px;">Log Subject-Wise Test Marks</h2>
    <div style="display:grid; gap:12px;">
      <div>
        <label class="form-label">Test Name</label>
        <input class="input-pill" id="m-name" placeholder="e.g. Sunday Full Mock Test #1" />
      </div>
      ${subs.map(s => `
        <div>
          <label class="form-label">${s.name} Marks</label>
          <div class="score-field">
            <input id="m-sub-${s.key}" type="text" inputmode="numeric" placeholder="0 – ${s.maxMarks}" />
            <span class="score-max">/ ${s.maxMarks}</span>
          </div>
        </div>
      `).join('')}
      <div class="kpi-sub" id="m-live-total" style="font-weight:700; color:var(--accent);">Calculated Total: 0 / ${maxTotal}</div>
      <button class="btn-pill primary" id="m-save">Save Test Marks</button>
    </div>
  `);

  const updateTotal = () => {
    let tot = 0;
    subs.forEach(s => {
      tot += Number(document.getElementById(`m-sub-${s.key}`).value || 0);
    });
    document.getElementById('m-live-total').textContent = `Calculated Total: ${tot} / ${maxTotal}`;
  };

  subs.forEach(s => {
    const el = document.getElementById(`m-sub-${s.key}`);
    const maxVal = Number(s.maxMarks || 100);
    let lastValid = '';
    el.addEventListener('input', () => {
      const digitsOnly = el.value.replace(/\D/g, '');
      if (digitsOnly === '') {
        lastValid = '';
        el.value = '';
      } else if (Number(digitsOnly) <= maxVal) {
        lastValid = String(Number(digitsOnly));
        el.value = lastValid;
      } else {
        // Reject the extra digit that pushed it above maxVal (e.g., 255 + '5' -> stays '255'!)
        el.value = lastValid;
      }
      updateTotal();
    });
  });

  document.getElementById('m-save').onclick = () => {
    const scores = {};
    let total = 0;
    subs.forEach(s => {
      const v = Number(document.getElementById(`m-sub-${s.key}`).value || 0);
      scores[s.key] = v;
      total += v;
    });
    state.mocks.push({ date: todayISO(), name: document.getElementById('m-name').value.trim() || 'Mock Test', scores, total });
    playChime(); saveState(); renderStats();
    document.getElementById('modal').classList.remove('open');
  };
};

document.getElementById('btn-book-timer').onclick = (e) => {
  manualTimer = !manualTimer;
  e.target.textContent = manualTimer ? 'Stop Offline Book Timer' : 'Start Offline Book Timer';
  e.target.classList.toggle('primary', manualTimer);
};
document.getElementById('btn-slot-prev').onclick = () => { slotOffset--; renderCarousel(-1); };
document.getElementById('btn-slot-now').onclick = () => { slotOffset = 0; renderCarousel(); };
document.getElementById('btn-slot-next').onclick = () => { slotOffset++; renderCarousel(1); };
document.getElementById('btn-wk-prev').onclick = () => { if (!state.weeks.length) return; weekIdx = (weekIdx - 1 + state.weeks.length) % state.weeks.length; renderChecklist(); };
document.getElementById('btn-wk-next').onclick = () => { if (!state.weeks.length) return; weekIdx = (weekIdx + 1) % state.weeks.length; renderChecklist(); };
document.getElementById('btn-wk-today').onclick = () => { weekIdx = 0; renderChecklist(); };
document.getElementById('btn-sub-back').onclick = () => {
  expChap = null;
  expSec = null;
  renderSubjects();
};

document.getElementById('btn-add-subject').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Subject</h2>
    <div style="display:grid; gap:12px;">
      <div>
        <label class="form-label">Subject Name</label>
        <input class="input-pill" id="new-sub-name" placeholder="e.g. Mathematics, English, GAT, Physics" />
      </div>
      <div>
        <label class="form-label">Class / Unit Group</label>
        <input class="input-pill" id="new-sub-cls" value="Class 12" placeholder="e.g. Class 11, Class 12, General" />
      </div>
      <button class="btn-pill primary" id="save-new-sub">Create Subject</button>
    </div>
  `);
  document.getElementById('save-new-sub').onclick = () => {
    const sName = document.getElementById('new-sub-name').value.trim();
    const cName = document.getElementById('new-sub-cls').value.trim() || 'General';
    if (!sName) return;
    if (!state.catalog[sName]) state.catalog[sName] = {};
    if (!state.catalog[sName][cName]) state.catalog[sName][cName] = [];
    expSub = sName;
    expCls = cName;
    expChap = null;
    expSec = null;
    playChime(); saveState(); renderSubjects();
    document.getElementById('modal').classList.remove('open');
  };
};

document.querySelectorAll('[data-range]').forEach(btn => {
  btn.onclick = () => {
    rangeMode = btn.dataset.range;
    document.querySelectorAll('[data-range]').forEach(b => b.classList.toggle('primary', b === btn));
    renderChart();
  };
});

document.querySelectorAll('[data-theme]').forEach(el => {
  el.onclick = () => applyTheme(el.dataset.theme);
});
function syncLaunchModeUI(mode) {
  const m = mode || 'link';
  document.querySelectorAll('[data-launch-mode]').forEach(b => {
    b.classList.toggle('primary', b.dataset.launchMode === m);
  });
  const inp = document.getElementById('inp-study-url');
  if (inp) {
    inp.placeholder = m === 'exe'
      ? 'Paste path or click Browse to pick an .exe / .lnk / .apk…'
      : m === 'pwa'
        ? 'Paste a web app URL or click Browse to pick a PWA shortcut…'
        : 'https://www.ncert.nic.in (or click Browse for a local app)';
  }
}

document.querySelectorAll('[data-launch-mode]').forEach(btn => {
  btn.onclick = () => {
    state.studyMode = btn.dataset.launchMode;
    syncLaunchModeUI(state.studyMode);
    saveState();
  };
});

let isBrowsingTarget = false;
document.getElementById('btn-browse-study-target').onclick = async () => {
  if (isBrowsingTarget) return;
  const btn = document.getElementById('btn-browse-study-target');
  isBrowsingTarget = true;
  btn.disabled = true;
  btn.textContent = 'Opening…';
  try {
    const kind = state.studyMode === 'pwa' ? 'pwa' : 'exe';
    const picked = await invoke?.('pick_launch_target', { kind });
    if (picked) {
      document.getElementById('inp-study-url').value = picked;
      state.studyUrl = picked;
      if (state.studyMode === 'link') {
        state.studyMode = 'exe';
        syncLaunchModeUI('exe');
      }
      saveState();
    }
  } finally {
    isBrowsingTarget = false;
    btn.disabled = false;
    btn.textContent = 'Browse App / File…';
  }
};

document.getElementById('chk-autostart').onchange = async (e) => {
  state.autoStart = e.target.checked;
  saveState();
  await invoke?.('set_windows_autostart', { enabled: state.autoStart });
};

document.getElementById('btn-open-aistudio').onclick = () => {
  invoke?.('open_external_target', { target: 'https://aistudio.google.com/apikey', mode: 'link' });
};

document.getElementById('btn-save-gemini-key').onclick = () => {
  state.geminiApiKey = document.getElementById('inp-gemini-key').value.trim();
  saveState();
  const btn = document.getElementById('btn-save-gemini-key');
  btn.textContent = 'Saved ✓';
  setTimeout(() => { btn.textContent = 'Save'; }, 1400);
};

let examNewsLoaded = false;
let selectedNewsExam = '';

function renderExamNewsTabs() {
  const tabsEl = document.getElementById('exam-news-tabs');
  if (!tabsEl) return;
  const rmExams = (state.roadmap?.exams || []).map(x => (x.name || '').trim()).filter(Boolean);
  if (!rmExams.length) {
    tabsEl.innerHTML = '';
    selectedNewsExam = '';
    return;
  }
  if (!selectedNewsExam || (selectedNewsExam !== '__ALL__' && !rmExams.includes(selectedNewsExam))) {
    selectedNewsExam = rmExams[0];
  }
  const pills = rmExams.map(ex => `
    <button class="btn-pill sm ${selectedNewsExam === ex ? 'primary' : ''}" data-news-exam="${ex.replace(/"/g, '&quot;')}">${ex}</button>
  `);
  if (rmExams.length > 1) {
    pills.push(`<button class="btn-pill sm ${selectedNewsExam === '__ALL__' ? 'primary' : ''}" data-news-exam="__ALL__">All Exams</button>`);
  }
  tabsEl.innerHTML = pills.join('');
  tabsEl.querySelectorAll('[data-news-exam]').forEach(b => {
    b.onclick = () => {
      selectedNewsExam = b.dataset.newsExam;
      renderExamNewsTabs();
      loadExamNotifications(true);
    };
  });
}

async function loadExamNotifications(force = false) {
  renderExamNewsTabs();
  if (examNewsLoaded && !force) return;
  const listEl = document.getElementById('exam-news-list');
  const statusEl = document.getElementById('exam-news-status');
  const aiEl = document.getElementById('exam-ai-briefing');
  const btn = document.getElementById('btn-refresh-exam-news');
  if (!listEl || !btn) return;

  const rmExams = (state.roadmap?.exams || []).map(x => (x.name || '').trim()).filter(Boolean);
  if (!rmExams.length) {
    aiEl.style.display = 'none';
    statusEl.textContent = '';
    listEl.innerHTML = '<div class="kpi-sub">Add your target exam in Exam Roadmap above to check official notifications.</div>';
    return;
  }

  const examsToQuery = (selectedNewsExam && selectedNewsExam !== '__ALL__')
    ? [selectedNewsExam]
    : rmExams;

  btn.disabled = true;
  btn.textContent = 'Checking…';
  statusEl.textContent = `Checking official portals for ${examsToQuery.join(', ')}…`;

  try {
    const res = await invoke?.('fetch_exam_notifications', {
      exams: examsToQuery,
      geminiApiKey: state.geminiApiKey || null
    });
    examNewsLoaded = true;
    const items = res?.items || [];
    const aiSummary = res?.aiSummary || '';
    const aiError = res?.aiError || '';

    if (aiSummary) {
      aiEl.style.display = 'block';
      const safeHtml = aiSummary
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/\n/g, '<br/>');
      aiEl.innerHTML = `<div style="font-weight:600; color:var(--accent); margin-bottom:4px;">Verified Official Briefing • ${examsToQuery.join(', ')}</div><div>${safeHtml}</div>`;
    } else if (aiError) {
      aiEl.style.display = 'block';
      aiEl.innerHTML = `<div style="color:#fbbf24;">${aiError}</div>`;
    } else {
      aiEl.style.display = 'none';
    }

    if (!items.length) {
      listEl.innerHTML = `<div class="kpi-sub">No recent notices found on verified official portals (.gov.in / .nic.in / .ac.in) for ${examsToQuery.join(', ')}.</div>`;
      statusEl.textContent = `Official portals only • ${examsToQuery.join(', ')}`;
    } else {
      statusEl.textContent = `Verified official notices for ${examsToQuery.join(', ')}`;
      listEl.innerHTML = items.map((it, idx) => `
        <div class="day-block" style="display:flex; justify-content:space-between; align-items:center; gap:12px; margin-bottom:0; cursor:pointer;" data-news-idx="${idx}">
          <div>
            <div style="font-size:13px; font-weight:600; line-height:1.4;">${it.title}</div>
            <div class="kpi-sub" style="margin-top:2px;">Official • ${it.source || 'Portal'}${it.pubDate ? ' • ' + it.pubDate.slice(0, 16) : ''}</div>
          </div>
          <span class="btn-pill sm" style="white-space:nowrap;">Open ↗</span>
        </div>
      `).join('');
      listEl.querySelectorAll('[data-news-idx]').forEach(row => {
        row.onclick = () => {
          const item = items[Number(row.dataset.newsIdx)];
          if (item?.link) invoke?.('open_external_target', { target: item.link, mode: 'link' });
        };
      });
    }
  } catch (err) {
    statusEl.textContent = 'Could not check official portals right now.';
    listEl.innerHTML = `<div class="kpi-sub">Unable to reach official feed (${err}).</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
}

document.getElementById('btn-refresh-exam-news').onclick = () => loadExamNotifications(true);

document.getElementById('btn-save-url').onclick = () => {
  state.studyUrl = document.getElementById('inp-study-url').value.trim() || 'https://www.ncert.nic.in';
  saveState();
  const btn = document.getElementById('btn-save-url');
  btn.textContent = 'Saved ✓';
  setTimeout(() => { btn.textContent = 'Save'; }, 1400);
};
document.getElementById('chk-quiet').onchange = (e) => { state.quietMode = e.target.checked; saveState(); };

// 1-Second Native Telemetry + Live 24-Hour Alarm Engine + Windows SMTC Audio Sync
setInterval(async () => {
  const now = new Date();

  const iso = todayISO();
  if (!state.studyLogs[iso]) state.studyLogs[iso] = { autoSec: 0, manualSec: 0, appUsage: {} };
  const log = state.studyLogs[iso];
  let info = { process: '', title: '', idle_seconds: 0, media_playing: isPlaying, media_title: '', media_artist: '' };
  try { info = await invoke?.('get_active_window_info') || info; } catch {}

  if (Date.now() > manualMediaOverrideUntil && typeof info.media_playing === 'boolean') {
    if (info.media_playing !== isPlaying) {
      setPlayingState(info.media_playing, false);
    }
  }

  const combined = `${info.process} ${info.title}`.toLowerCase();
  const isStudy = info.idle_seconds < 300 && ['arc','neet','cuet','ncert','biology','physics','chemistry','pw','youtube','pdf'].some(k => combined.includes(k));

  if (info.idle_seconds < 300 && info.process) {
    const appName = info.process.replace(/\.exe$/i, '');
    if (!log.appUsage[appName]) log.appUsage[appName] = { sec: 0, sessions: 0 };
    log.appUsage[appName].sec += 1;
    if (appName !== lastApp) { log.appUsage[appName].sessions += 1; lastApp = appName; }
  }

  if (isStudy) log.autoSec += 1;
  if (manualTimer) log.manualSec += 1;

  const tot = log.autoSec + log.manualSec;
  document.getElementById('kpi-study-time').textContent = fmtHMS(tot);
  document.getElementById('kpi-active-app').textContent = isStudy ? `Tracking: ${info.title.slice(0, 36)}` : `Active: ${info.process || 'Desktop'}`;
  invoke?.('sync_pill_state', {
    timeText: `${Math.floor(tot/3600)}h ${String(Math.floor((tot%3600)/60)).padStart(2,'0')}m`,
    playing: isPlaying,
    dockEdge: state.pillDockEdge || 'top',
    mediaTitle: info.media_title || '',
    mediaArtist: info.media_artist || ''
  });

  if (now.getSeconds() % 15 === 0) { renderNextAlarmCountdown(); }
  if (now.getSeconds() % 30 === 0) { saveState(); renderChart(); }
}, 1000);

loadState();


function updateFlashSwatches(col) {
  document.querySelectorAll('[data-flash-col]').forEach(sw => {
    sw.classList.toggle('selected', sw.dataset.flashCol.toLowerCase() === col.toLowerCase());
  });
}

function updateDockButtons(edge) {
  document.getElementById('btn-dock-top').classList.toggle('primary', edge === 'top');
  document.getElementById('btn-dock-bottom').classList.toggle('primary', edge === 'bottom');
}

document.getElementById('sel-alarm-tone').onchange = (e) => {
  state.alarmTone = e.target.value;
  saveState();
};

document.getElementById('btn-preview-tone').onclick = () => {
  playAlarmMelody();
};

document.getElementById('inp-alarm-audio').onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  const byteArr = Array.from(new Uint8Array(buf));
  try {
    const savedPath = await invoke?.('save_custom_audio', { fileName: file.name, bytes: byteArr });
    if (savedPath) {
      state.customAlarmPath = savedPath;
      state.customAlarmName = file.name;
      state.alarmTone = 'custom';
      const optCustom = document.getElementById('opt-custom-tone');
      optCustom.style.display = 'block';
      optCustom.textContent = `Custom: ${file.name}`;
      document.getElementById('sel-alarm-tone').value = 'custom';
      document.getElementById('alarm-sound-status').textContent = `Active Custom Ringtone: ${file.name}`;
      saveState();
      playAlarmMelody();
    }
  } catch {}
};

document.getElementById('btn-dock-top').onclick = () => {
  state.pillDockEdge = 'top';
  updateDockButtons('top');
  invoke?.('snap_pill_dock', { edge: 'top' });
  saveState();
};

document.getElementById('btn-dock-bottom').onclick = () => {
  state.pillDockEdge = 'bottom';
  updateDockButtons('bottom');
  invoke?.('snap_pill_dock', { edge: 'bottom' });
  saveState();
};

function previewCornerFlash(col) {
  if (state.cornerFlashEnabled === false) return;
  invoke?.('trigger_corner_flash', {
    color: col || state.cornerFlashColor || '#4ade80',
    enabled: true,
    persistent: false
  });
}

document.getElementById('chk-corner-flash').onchange = (e) => {
  state.cornerFlashEnabled = e.target.checked;
  saveState();
  if (state.cornerFlashEnabled) {
    previewCornerFlash(state.cornerFlashColor);
  } else {
    invoke?.('hide_corner_flash');
  }
};

document.querySelectorAll('[data-flash-col]').forEach(sw => {
  sw.onclick = () => {
    state.cornerFlashColor = sw.dataset.flashCol;
    document.getElementById('inp-custom-flash-col').value = state.cornerFlashColor;
    updateFlashSwatches(state.cornerFlashColor);
    saveState();
    previewCornerFlash(state.cornerFlashColor);
  };
});

document.getElementById('inp-custom-flash-col').oninput = (e) => {
  state.cornerFlashColor = e.target.value;
  updateFlashSwatches(state.cornerFlashColor);
  saveState();
};

document.getElementById('inp-custom-flash-col').onchange = (e) => {
  state.cornerFlashColor = e.target.value;
  updateFlashSwatches(state.cornerFlashColor);
  saveState();
  previewCornerFlash(state.cornerFlashColor);
};




function openFeedbackGmail() {
  const subject = encodeURIComponent('Arc. Windows App Feedback (v1.0.6)');
  const body = encodeURIComponent(
    'Hi Arc. Team,\n\n' +
    'App Version: v1.0.6\n' +
    'Feedback / Feature Request / Issue:\n\n'
  );
  const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=feedback.plarc@gmail.com&su=${subject}&body=${body}`;
  invoke?.('open_external_target', { target: gmailUrl });
}

document.getElementById('btn-feedback-nav').onclick = openFeedbackGmail;
document.getElementById('btn-send-feedback').onclick = openFeedbackGmail;

document.getElementById('btn-check-updates').onclick = async () => {
  const statusEl = document.getElementById('update-status-text');
  statusEl.textContent = 'Checking GitHub Releases for updates...';
  try {
    const res = await invoke?.('check_github_update');
    if (!res) return;
    if (res.update_available) {
      statusEl.textContent = `New version v${res.latest_version} is available! (Current: v${res.current_version})`;
      openModal(`
        <h2 style="margin-bottom:8px;">Update Available • Arc. v${res.latest_version}</h2>
        <div class="kpi-sub" style="margin-bottom:12px;">You are currently running v${res.current_version}. Download and run the latest installer to update Arc.</div>
        <div class="day-block" style="margin-bottom:14px; white-space:pre-wrap; font-size:12.5px;">${res.release_notes || 'Latest improvements and fixes.'}</div>
        <button class="btn-pill primary" id="btn-dl-update">Download & Install v${res.latest_version}</button>
      `);
      document.getElementById('btn-dl-update').onclick = async (ev) => {
        const b = ev.target;
        b.disabled = true;
        b.textContent = 'Downloading & Launching Installer...';
        try {
          if (res.is_exe) {
            await invoke?.('download_and_run_update', { url: res.download_url });
          } else {
            await invoke?.('open_external_target', { target: res.download_url });
          }
        } catch (e) {
          b.disabled = false;
          b.textContent = 'Retry Update';
          statusEl.textContent = 'Update failed: ' + e;
        }
      };
    } else {
      statusEl.textContent = `You're up to date! Arc. v${res.current_version} is the latest version.`;
      openModal(`
        <h2 style="margin-bottom:8px;">Arc. Is Up to Date</h2>
        <div class="kpi-sub">You are running the latest version (<strong>v${res.current_version}</strong>).</div>
      `);
    }
  } catch (err) {
    statusEl.textContent = 'Could not check updates: ' + err;
  }
};


document.getElementById('inp-custom-bg').onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    state.customWallpaperDataUrl = String(reader.result || '');
    refreshCustomBgBtn();
    applyTheme('custom');
    playChime();
  };
  reader.readAsDataURL(file);
};


function refreshCustomBgBtn() {
  const b = document.getElementById('btn-clear-bg');
  if (b) b.style.display = state.customWallpaperDataUrl ? 'inline-flex' : 'none';
}

document.getElementById('btn-clear-bg').onclick = () => {
  state.customWallpaperDataUrl = '';
  document.body.style.backgroundImage = '';
  refreshCustomBgBtn();
  applyTheme(state.theme);
};

document.getElementById('btn-reset-data').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:8px;">Reset All Workspace Data?</h2>
    <div class="kpi-sub" style="margin-bottom:16px;">This will clear all test marks, study logs, custom alarms, and custom wallpaper and restore a clean Arc. workspace.</div>
    <button class="btn-pill danger" id="btn-confirm-reset">Yes, Reset Everything</button>
  `);
  document.getElementById('btn-confirm-reset').onclick = async () => {
    await invoke?.('reset_user_data');
    state = structuredClone(DEFAULT_STATE);
    applyTheme('dark');
    document.getElementById('goal-title').textContent = state.goalTitle;
    document.getElementById('goal-sub').textContent = state.goalSub;
    document.getElementById('analytics-heading').textContent = `Progress & Study Analytics (${state.dailyGoalHours}h Target)`;
    refreshCustomBgBtn();
    renderAll();
    document.getElementById('modal').classList.remove('open');
  };
};

// Native Rust 24-hour alarm clock event (fires even when main window was minimized/tray!)
listen?.('alarm-fired', (e) => {
  const payload = e.payload || {};
  if (!payload.nativePlayed) {
    playAlarmMelody();
  }
  openModal(`
    <div style="display:flex; align-items:center; gap:10px; margin-bottom:8px;">
      <span class="svc-chip" style="background:var(--accent);color:var(--accent-fg);">${payload.time || ''}</span>
      <h2>Scheduled Alarm</h2>
    </div>
    <p style="font-size:16px; font-weight:700; margin:12px 0;">${payload.label || 'Alarm Triggered'}</p>
    <div class="kpi-sub" style="margin-bottom:14px;">Type: ${payload.kind || 'study'}</div>
    <button class="btn-pill primary" id="btn-modal-dismiss-alarm">Dismiss Alarm & Stop Flash</button>
  `);
  document.getElementById('btn-modal-dismiss-alarm').onclick = () => {
    stopAlarmAudio();
    invoke?.('hide_corner_flash');
    document.getElementById('modal').classList.remove('open');
  };
});

document.getElementById('btn-add-target').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Target / Milestone</h2>
    <div style="display:grid; gap:12px;">
      <div>
        <label class="form-label">Target Name</label>
        <input class="input-pill" id="t-name" placeholder="e.g. Safe IMS BHU MBBS Seat" />
      </div>
      <div>
        <label class="form-label">Target Rank / Level</label>
        <input class="input-pill" id="t-rank" placeholder="e.g. Top 500 AIR" />
      </div>
      <div>
        <label class="form-label">Safe Score</label>
        <input class="input-pill" id="t-score" placeholder="e.g. 665 – 700+ / 720" />
      </div>
      <button class="btn-pill primary" id="t-save">Save Target</button>
    </div>
  `);
  document.getElementById('t-save').onclick = () => {
    const name = document.getElementById('t-name').value.trim();
    if (!name) return;
    if (!Array.isArray(state.targets)) state.targets = [];
    state.targets.push({
      name,
      rank: document.getElementById('t-rank').value.trim() || '--',
      score: document.getElementById('t-score').value.trim() || '--'
    });
    playChime(); saveState(); renderTargets();
    document.getElementById('modal').classList.remove('open');
  };
};

listen?.('open-pdf-from-widget', (e) => {
  const { chapKey, secId, fileName } = e.payload || {};
  const secs = state.chapterSections?.[chapKey] || [];
  const sec = secs.find(s => s.id === secId) || secs[0];
  if (!sec) return;
  const fIdx = (sec.files || []).findIndex(f => f.name === fileName);
  if (fIdx >= 0) {
    openBuiltInPdfViewer(sec, fIdx);
  }
});


function updateProgressBars() {
  checkMondayWeeklyReset();
  // 1) Overall Syllabus Progress = all chapters in catalog + all tasks in weeks
  let totalOverall = 0, doneOverall = 0;
  Object.entries(state.catalog || {}).forEach(([sub, classes]) => {
    Object.entries(classes || {}).forEach(([cls, chaps]) => {
      (chaps || []).forEach(ch => {
        totalOverall++;
        if (state.completedChapters?.[`${sub}__${cls}__${ch}`]) doneOverall++;
      });
    });
  });
  (state.weeks || []).forEach(w => (w.days || []).forEach((d, di) => (d.tasks || []).forEach((_, ti) => {
    totalOverall++;
    if (state.completed?.[`${w.id}_${di}_${ti}`]) doneOverall++;
  })));

  const ovPct = totalOverall ? Math.round((doneOverall / totalOverall) * 100) : 0;
  const ovPctEl = document.getElementById('kpi-syl-pct');
  const ovBarEl = document.getElementById('bar-overall-syl');
  if (ovPctEl) ovPctEl.textContent = `${ovPct}%`;
  if (ovBarEl) ovBarEl.style.width = `${ovPct}%`;

  // 2) Weekly Progress (Resets Every Monday 12:00 AM)
  const activeWk = (state.weeks && state.weeks.length) ? state.weeks[weekIdx % state.weeks.length] : null;
  let wkTotal = 0;
  if (activeWk) {
    (activeWk.days || []).forEach(d => { wkTotal += (d.tasks || []).length; });
  }
  const wkDone = Object.keys(state.weeklyCompleted || {}).length;
  const denom = Math.max(wkTotal, wkDone);
  const wkPct = denom ? Math.min(100, Math.round((wkDone / denom) * 100)) : 0;

  const wkPctEl = document.getElementById('kpi-wk-pct');
  const wkBarEl = document.getElementById('bar-weekly-syl');
  if (wkPctEl) wkPctEl.textContent = `${wkPct}%`;
  if (wkBarEl) wkBarEl.style.width = `${wkPct}%`;
}

function renderRoadmap() {
  renderExamNewsTabs();
  const rm = state.roadmap || { exams: [], deadlines: [], priorities: { first: [], secondary: [], optional: [] }, phases: [] };
  if (!rm.priorities) rm.priorities = { first: [], secondary: [], optional: [] };

  // 1. Exam Countdowns
  const exGrid = document.getElementById('roadmap-exams-grid');
  const exams = rm.exams || [];
  exGrid.innerHTML = exams.length ? exams.map((ex, i) => {
    const dt = new Date(ex.date + 'T00:00:00');
    const diffDays = Math.ceil((dt - new Date().setHours(0,0,0,0)) / 86400000);
    const badge = Number.isNaN(diffDays) ? ex.date : (diffDays >= 0 ? `${diffDays} days left` : 'Completed');
    return `
      <div class="card" style="margin-bottom:0;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <div class="kpi-label">${ex.mode || 'Exam'}</div>
            <h3 style="margin-top:4px;">${ex.name}</h3>
            <div class="kpi-sub" style="margin-top:4px;">Date: ${ex.date}</div>
          </div>
          <div style="display:flex; flex-direction:column; align-items:flex-end; gap:8px;">
            <span class="days-pill">${badge}</span>
            <button class="icon-btn danger" data-del-exam="${i}" title="Delete Exam" style="width:28px;height:28px;">${TRASH_SVG}</button>
          </div>
        </div>
      </div>
    `;
  }).join('') : `<div class="card" style="grid-column:1/-1; margin-bottom:0; text-align:center;"><div class="kpi-sub">No exam dates added yet. Click <strong>+ Exam Date</strong> above or drop an AI Plan JSON.</div></div>`;

  exGrid.querySelectorAll('[data-del-exam]').forEach(btn => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.delExam);
      confirmDelete('Delete Exam Date?', `Remove "${rm.exams[idx]?.name}"?`, () => {
        rm.exams.splice(idx, 1); saveState(); renderRoadmap();
      });
    };
  });

  // 2. Deadlines & Form Dates
  const dlBody = document.querySelector('#roadmap-deadlines-table tbody');
  const dls = rm.deadlines || [];
  dlBody.innerHTML = dls.length ? dls.map((d, i) => `
    <tr>
      <td><strong>${d.date}</strong></td>
      <td>${d.title}</td>
      <td style="color:var(--muted);">${d.note || '--'}</td>
      <td style="text-align:right;"><button class="icon-btn danger" data-del-dl="${i}" title="Delete Deadline">${TRASH_SVG}</button></td>
    </tr>
  `).join('') : '<tr><td colspan="4" style="color:var(--muted);">No form dates or deadlines added yet.</td></tr>';

  dlBody.querySelectorAll('[data-del-dl]').forEach(btn => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.delDl);
      confirmDelete('Delete Deadline?', `Remove "${rm.deadlines[idx]?.title}"?`, () => {
        rm.deadlines.splice(idx, 1); saveState(); renderRoadmap();
      });
    };
  });

  // 3. Exam Mode & Phase Strategy (clean title + mode; tap to view full strategy)
  const phBox = document.getElementById('roadmap-phases-list');
  const phases = rm.phases || [];
  phBox.innerHTML = phases.length ? phases.map((p, i) => `
    <div class="prio-item tier-first" data-open-phase="${i}" style="border-left-color:#38bdf8;">
      <div>
        <div style="font-weight:700; font-size:13.5px;">${p.title}</div>
        <div style="font-size:11.5px; color:#38bdf8; margin-top:2px;">${p.mode || 'Study Mode'}</div>
      </div>
      <button class="icon-btn danger prio-del" data-del-phase="${i}" title="Delete Phase" style="width:26px;height:26px;flex-shrink:0;">${TRASH_SVG}</button>
    </div>
  `).join('') : '<div class="kpi-sub">No study phases defined yet.</div>';

  phBox.querySelectorAll('[data-open-phase]').forEach(card => {
    card.onclick = (ev) => {
      if (ev.target.closest('[data-del-phase]')) return;
      const p = rm.phases[Number(card.dataset.openPhase)];
      if (!p) return;
      openModal(`
        <div class="kpi-label" style="color:#38bdf8; margin-bottom:4px;">${p.mode || 'Study Mode'}</div>
        <h2 style="margin-bottom:10px;">${p.title}</h2>
        <div style="font-size:14px; line-height:1.6;">${p.detail || 'No extra details.'}</div>
      `);
    };
  });

  phBox.querySelectorAll('[data-del-phase]').forEach(btn => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const idx = Number(btn.dataset.delPhase);
      confirmDelete('Delete Study Phase?', `Remove "${rm.phases[idx]?.title}"?`, () => {
        rm.phases.splice(idx, 1); saveState(); renderRoadmap();
      });
    };
  });

  // 4. Priority Tiers (clean accent chips; tap any chip to view full topic details)
  const tierLabels = { first: 'Focus First (High Priority)', secondary: 'Secondary Focus', optional: 'Low Priority / Optional' };
  ['first', 'secondary', 'optional'].forEach(tier => {
    const el = document.getElementById(`prio-list-${tier}`);
    const arr = rm.priorities[tier] || [];
    el.innerHTML = arr.length ? arr.map((txt, i) => {
      const shortTxt = txt.length > 42 ? txt.slice(0, 42).trim() + '…' : txt;
      return `
        <div class="prio-item tier-${tier}" data-open-prio="${tier}:${i}">
          <span>${shortTxt}</span>
          <button class="icon-btn danger prio-del" data-del-prio="${tier}:${i}" title="Remove" style="width:24px;height:24px;flex-shrink:0;">${TRASH_SVG}</button>
        </div>
      `;
    }).join('') : '<div class="kpi-sub">—</div>';
  });

  document.querySelectorAll('[data-open-prio]').forEach(card => {
    card.onclick = (ev) => {
      if (ev.target.closest('[data-del-prio]')) return;
      const [tier, idxStr] = card.dataset.openPrio.split(':');
      const fullTxt = rm.priorities[tier]?.[Number(idxStr)];
      if (!fullTxt) return;
      openModal(`
        <div class="kpi-label" style="margin-bottom:6px;">${tierLabels[tier] || 'Chapter Priority'}</div>
        <div style="font-size:15px; font-weight:600; line-height:1.6;">${fullTxt}</div>
      `);
    };
  });

  document.querySelectorAll('[data-del-prio]').forEach(btn => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const [tier, idxStr] = btn.dataset.delPrio.split(':');
      const idx = Number(idxStr);
      confirmDelete('Remove Priority Item?', 'Delete this chapter priority item?', () => {
        rm.priorities[tier].splice(idx, 1); saveState(); renderRoadmap();
      });
    };
  });
}

document.getElementById('btn-add-exam').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Exam Date</h2>
    <div style="display:grid; gap:12px;">
      <input class="input-pill" id="rm-ex-name" placeholder="Exam Name (e.g. NEET UG 2027, CUET UG)" />
      <input class="input-pill" id="rm-ex-date" type="date" />
      <input class="input-pill" id="rm-ex-mode" placeholder="Exam Mode (e.g. Pen & Paper OMR / CBT Online)" />
      <button class="btn-pill primary" id="rm-ex-save">Save Exam</button>
    </div>
  `);
  document.getElementById('rm-ex-save').onclick = () => {
    const name = document.getElementById('rm-ex-name').value.trim();
    const date = document.getElementById('rm-ex-date').value;
    if (!name || !date) return;
    if (!state.roadmap) state.roadmap = { exams: [], deadlines: [], priorities: { first: [], secondary: [], optional: [] }, phases: [] };
    state.roadmap.exams.push({ name, date, mode: document.getElementById('rm-ex-mode').value.trim() || 'Exam' });
    playChime(); saveState(); renderRoadmap();
    document.getElementById('modal').classList.remove('open');
  };
};

document.getElementById('btn-add-deadline').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Deadline / Form Date</h2>
    <div style="display:grid; gap:12px;">
      <input class="input-pill" id="rm-dl-title" placeholder="Milestone (e.g. Application Form Last Date)" />
      <input class="input-pill" id="rm-dl-date" type="date" />
      <input class="input-pill" id="rm-dl-note" placeholder="Notes (e.g. Keep documents ready)" />
      <button class="btn-pill primary" id="rm-dl-save">Save Deadline</button>
    </div>
  `);
  document.getElementById('rm-dl-save').onclick = () => {
    const title = document.getElementById('rm-dl-title').value.trim();
    const date = document.getElementById('rm-dl-date').value;
    if (!title || !date) return;
    if (!state.roadmap) state.roadmap = { exams: [], deadlines: [], priorities: { first: [], secondary: [], optional: [] }, phases: [] };
    state.roadmap.deadlines.push({ title, date, note: document.getElementById('rm-dl-note').value.trim() });
    playChime(); saveState(); renderRoadmap();
    document.getElementById('modal').classList.remove('open');
  };
};

document.getElementById('btn-add-phase').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Study Phase & Exam Mode</h2>
    <div style="display:grid; gap:12px;">
      <input class="input-pill" id="rm-ph-title" placeholder="Phase Title (e.g. Phase 1 • First 2 Months)" />
      <input class="input-pill" id="rm-ph-mode" placeholder="Mode (e.g. CBT Mode / Pen & Paper OMR)" />
      <textarea class="input-pill" id="rm-ph-detail" placeholder="Strategy details..."></textarea>
      <button class="btn-pill primary" id="rm-ph-save">Save Phase</button>
    </div>
  `);
  document.getElementById('rm-ph-save').onclick = () => {
    const title = document.getElementById('rm-ph-title').value.trim();
    if (!title) return;
    if (!state.roadmap) state.roadmap = { exams: [], deadlines: [], priorities: { first: [], secondary: [], optional: [] }, phases: [] };
    state.roadmap.phases.push({ title, mode: document.getElementById('rm-ph-mode').value.trim(), detail: document.getElementById('rm-ph-detail').value.trim() });
    playChime(); saveState(); renderRoadmap();
    document.getElementById('modal').classList.remove('open');
  };
};

document.getElementById('btn-add-priority').onclick = () => {
  openModal(`
    <h2 style="margin-bottom:12px;">+ Add Chapter Priority Item</h2>
    <div style="display:grid; gap:12px;">
      <select class="input-pill" id="rm-pr-tier">
        <option value="first">1. Focus First (High Priority)</option>
        <option value="secondary">2. Secondary Focus</option>
        <option value="optional">3. Low Priority / Optional</option>
      </select>
      <input class="input-pill" id="rm-pr-text" placeholder="e.g. Biology: Genetics & Biotechnology" />
      <button class="btn-pill primary" id="rm-pr-save">Add to Roadmap</button>
    </div>
  `);
  document.getElementById('rm-pr-save').onclick = () => {
    const tier = document.getElementById('rm-pr-tier').value;
    const text = document.getElementById('rm-pr-text').value.trim();
    if (!text) return;
    if (!state.roadmap) state.roadmap = { exams: [], deadlines: [], priorities: { first: [], secondary: [], optional: [] }, phases: [] };
    if (!state.roadmap.priorities) state.roadmap.priorities = { first: [], secondary: [], optional: [] };
    state.roadmap.priorities[tier].push(text);
    playChime(); saveState(); renderRoadmap();
    document.getElementById('modal').classList.remove('open');
  };
};
