/* Second Brain Tools — calendar, activity heatmap, quick menu, due-date reminders,
 * spreadsheet viewer (xlsx/csv) and file import for this vault.
 *
 *   ```sb-calendar            ```sb-heatmap
 *   project: MyHub    # opt    weeks: 52         # opt
 *   show: completed, due, started, decided      source: tasks, notes, git   # opt
 *   scope: work      # opt    scope: personal   # opt (personal | work | all)
 *   ```                       ```
 *
 * The vault has two areas, Personal/ and Work/; calendar, heatmap, reminders and the quick menu
 * can be limited to one of them. 99 System/ and protected folders (99 System/config.json) are never counted.
 */
'use strict';
const obsidian = require('obsidian');
const { Plugin, MarkdownRenderChild, Modal, Notice, SuggestModal, FileView, PluginSettingTab, Setting, TFile, normalizePath, prepareFuzzySearch } = obsidian;

const SYSTEM = '99 System/';
const AREAS = {
  personal: { root: 'Personal', label: 'Personal', inbox: 'Personal/00 Inbox', attach: 'Personal/60 Resources/Attachments', tasks: 'Personal/15 Tasks', ideas: 'Personal/50 Ideas' },
  work: { root: 'Work', label: 'Work', inbox: 'Work/00 Inbox', attach: 'Work/60 Attachments', tasks: 'Work/50 Tasks', ideas: 'Work/00 Inbox' },
};
const SCOPE_ALIASES = { personal: 'personal', p: 'personal', work: 'work', w: 'work', all: '', both: '', '': '' };
const CONFIG_PATH = '99 System/config.json';
let PROTECTED_DIRS = [];
function isProtected(path) { return PROTECTED_DIRS.some((d) => path === d || path.startsWith(d + '/')); }
function areaOf(path) {
  for (const [k, a] of Object.entries(AREAS)) if (path === a.root || path.startsWith(a.root + '/')) return k;
  return '';
}
function parseScope(v) {
  const k = String(v || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SCOPE_ALIASES, k) ? SCOPE_ALIASES[k] : '';
}
function inScope(path, scope) { return !scope || areaOf(path) === scope; }
function scopeSelect(parent, value, onChange) {
  const sel = parent.createEl('select', { cls: 'dropdown sbt-scope' });
  sel.createEl('option', { text: 'All areas', value: '' });
  for (const [k, a] of Object.entries(AREAS)) sel.createEl('option', { text: a.label, value: k });
  sel.value = value || '';
  sel.onchange = () => onChange(sel.value);
  return sel;
}
const TOOL = '99 System/scripts/vault_tool.py';
const VIEW_SHEET = 'sb-sheet-view';
const DONE = new Set(['done', 'archived', 'dropped', 'rejected', 'superseded']);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const KIND = {
  completed: { icon: '✓', label: 'Completed' },
  due: { icon: '📅', label: 'Due' },
  started: { icon: '▶', label: 'Started' },
  decided: { icon: '⚖', label: 'Decision' },
};
const DEFAULTS = { remind: true, systemNotify: true, daysAhead: 1, intervalMin: 30, remindScope: '', homeScope: '' };

// ---------------------------------------------------------------- pure helpers
const pad = (n) => String(n).padStart(2, '0');
function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function today() { return ymd(new Date()); }
function dateStr(v) {
  if (!v) return '';
  const m = String(Array.isArray(v) ? v[0] : v).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}
function daysBetween(a, b) {
  const pa = Date.parse(a + 'T00:00:00'), pb = Date.parse(b + 'T00:00:00');
  if (isNaN(pa) || isNaN(pb)) return null;
  return Math.round((pb - pa) / 86400000);
}
function addDays(s, n) { const d = new Date(s + 'T00:00:00'); d.setDate(d.getDate() + n); return ymd(d); }
function linkName(v) {
  if (Array.isArray(v)) v = v[0];
  if (v === undefined || v === null) return '';
  const s = String(v).trim();
  const m = s.match(/\[\[([^\]|#]+)/);
  return (m ? m[1] : s).trim().split('/').pop().replace(/\.md$/, '');
}
function asList(v) { return String(v || '').split(',').map((x) => x.trim()).filter(Boolean); }
function parseConfig(src) {
  const cfg = {};
  for (const raw of String(src).split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (m) cfg[m[1].toLowerCase()] = m[2].trim();
  }
  return cfg;
}
function sanitizeName(s) { return String(s).replace(/[\\/:*?"<>|#^\[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90); }
function analysable(path, scope) { return !path.startsWith(SYSTEM) && !isProtected(path) && inScope(path, scope); }

/** Group task/decision dates by day. items: [{date, kind, file, title, status, project}] */
function collectDated(app, opts = {}) {
  const kinds = opts.kinds || Object.keys(KIND);
  const out = [];
  for (const f of app.vault.getMarkdownFiles()) {
    if (!analysable(f.path, opts.scope)) continue;
    const fm = (app.metadataCache.getFileCache(f) || {}).frontmatter;
    if (!fm) continue;
    const type = String(fm.type || '');
    if (type !== 'task' && type !== 'decision') continue;
    const project = linkName(fm.project);
    if (opts.project && project !== opts.project) continue;
    const status = String(fm.status || '');
    const add = (kind, v) => { const d = dateStr(v); if (d && kinds.includes(kind)) out.push({ date: d, kind, file: f, title: f.basename, status, project }); };
    if (type === 'task') {
      add('completed', fm.completed);
      add('started', fm.started);
      if (!DONE.has(status)) add('due', fm.due);
    } else add('decided', fm.decided);
  }
  return out;
}

/** Activity counts per day. Returns {map: {date: {tasks, notes, git, total}}} */
function activityFromVault(app, sources, since, scope) {
  const map = {};
  const bump = (d, key, n = 1) => {
    if (!d || d < since) return;
    const e = (map[d] = map[d] || { tasks: 0, notes: 0, git: 0, total: 0 });
    e[key] += n; e.total += n;
  };
  for (const f of app.vault.getMarkdownFiles()) {
    if (!analysable(f.path, scope)) continue;
    const fm = ((app.metadataCache.getFileCache(f) || {}).frontmatter) || {};
    if (sources.includes('tasks') && fm.type === 'task') {
      bump(dateStr(fm.completed), 'tasks');
      bump(dateStr(fm.started), 'tasks');
    }
    if (sources.includes('notes')) {
      const created = dateStr(fm.created) || ymd(new Date(f.stat.ctime));
      bump(created, 'notes');
      const modified = ymd(new Date(f.stat.mtime));
      if (modified !== created) bump(modified, 'notes');
    }
  }
  return map;
}
function levels(values) { // 4 thresholds from the distribution of non-zero days
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  if (!v.length) return [1, 2, 3, 4];
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))];
  return [1, Math.max(2, q(0.25)), Math.max(3, q(0.5)), Math.max(4, q(0.75))];
}
function streaks(map, end) {
  let cur = 0, best = 0, run = 0;
  const days = Object.keys(map).filter((d) => map[d].total > 0).sort();
  let prev = null;
  for (const d of days) { run = prev && daysBetween(prev, d) === 1 ? run + 1 : 1; best = Math.max(best, run); prev = d; }
  let d = end;
  if (!(map[d] && map[d].total)) d = addDays(d, -1); // today may still be empty
  while (map[d] && map[d].total) { cur += 1; d = addDays(d, -1); }
  return { cur, best };
}

// ---------------------------------------------------------------- zip + xlsx (desktop: uses node zlib)
function unzip(buf) {
  const zlib = require('zlib');
  const b = Buffer.from(buf);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a ZIP file');
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  const files = {};
  for (let n = 0; n < count; n++) {
    if (b.readUInt32LE(p) !== 0x02014b50) break;
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20);
    const nlen = b.readUInt16LE(p + 28), elen = b.readUInt16LE(p + 30), clen = b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = b.slice(p + 46, p + 46 + nlen).toString('utf8');
    const lnl = b.readUInt16LE(local + 26), lel = b.readUInt16LE(local + 28);
    const start = local + 30 + lnl + lel;
    const data = b.slice(start, start + csize);
    files[name] = () => (method === 0 ? data : zlib.inflateRawSync(data)).toString('utf8');
    p += 46 + nlen + elen + clen;
  }
  return files;
}
function colIndex(ref) { let n = 0; for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; }
function colName(i) { let s = ''; i += 1; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function parseXlsx(buf, parseXml) {
  const z = unzip(buf);
  const xml = (n) => (z[n] ? parseXml(z[n]()) : null);
  const strings = [];
  const ss = xml('xl/sharedStrings.xml');
  if (ss) for (const si of Array.from(ss.getElementsByTagName('si'))) strings.push(Array.from(si.getElementsByTagName('t')).map((t) => t.textContent).join(''));
  const rels = {};
  const rx = xml('xl/_rels/workbook.xml.rels');
  if (rx) for (const r of Array.from(rx.getElementsByTagName('Relationship'))) rels[r.getAttribute('Id')] = r.getAttribute('Target');
  const wb = xml('xl/workbook.xml');
  const sheets = [];
  for (const s of Array.from(wb ? wb.getElementsByTagName('sheet') : [])) {
    const rid = s.getAttribute('r:id') || s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    let target = rels[rid] || '';
    target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    const doc = xml(target);
    const rows = [];
    if (doc) {
      for (const row of Array.from(doc.getElementsByTagName('row'))) {
        const r = parseInt(row.getAttribute('r'), 10) - 1 || rows.length;
        const cells = [];
        for (const c of Array.from(row.getElementsByTagName('c'))) {
          const ref = c.getAttribute('r');
          const idx = ref ? colIndex(ref) : cells.length;
          const t = c.getAttribute('t');
          const v = c.getElementsByTagName('v')[0];
          let val = '';
          if (t === 's') val = strings[parseInt(v && v.textContent, 10)] ?? '';
          else if (t === 'inlineStr') val = Array.from(c.getElementsByTagName('t')).map((x) => x.textContent).join('');
          else if (t === 'b') val = v && v.textContent === '1' ? 'TRUE' : 'FALSE';
          else val = v ? v.textContent : '';
          cells[idx] = val;
        }
        rows[r] = cells;
      }
    }
    sheets.push({ name: s.getAttribute('name') || 'Sheet', rows: Array.from(rows, (r) => r || []) });
  }
  return sheets;
}
function parseCsv(text) {
  const delim = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return [{ name: 'CSV', rows }];
}

// ---------------------------------------------------------------- calendar
class CalendarChild extends MarkdownRenderChild {
  constructor(plugin, el, cfg) {
    super(el);
    this.plugin = plugin; this.app = plugin.app;
    this.project = cfg.project ? linkName(cfg.project) : '';
    this.scope = parseScope(cfg.scope);
    this.fixedScope = !!this.scope;
    this.kinds = asList(cfg.show).filter((k) => KIND[k]);
    if (!this.kinds.length) this.kinds = Object.keys(KIND);
    const now = new Date();
    this.y = now.getFullYear(); this.m = now.getMonth();
    this.timer = null;
  }
  onload() {
    const re = () => { clearTimeout(this.timer); this.timer = setTimeout(() => this.render(), 300); };
    this.registerEvent(this.app.metadataCache.on('changed', re));
    this.registerEvent(this.app.vault.on('delete', re));
    this.registerEvent(this.app.vault.on('rename', re));
    this.render();
  }
  onunload() { clearTimeout(this.timer); }
  render() {
    const el = this.containerEl;
    el.empty(); el.addClass('sbt-cal');
    const items = collectDated(this.app, { project: this.project, kinds: this.kinds, scope: this.scope });
    const byDay = {};
    for (const it of items) (byDay[it.date] = byDay[it.date] || []).push(it);

    const head = el.createDiv({ cls: 'sbt-cal-head' });
    const nav = (dm) => { this.m += dm; if (this.m < 0) { this.m = 11; this.y--; } if (this.m > 11) { this.m = 0; this.y++; } this.render(); };
    head.createEl('button', { text: '‹', cls: 'clickable-icon' }).onclick = () => nav(-1);
    head.createDiv({ cls: 'sbt-cal-title', text: `${MONTHS[this.m]} ${this.y}` + (this.project ? ` · ${this.project}` : '') });
    head.createEl('button', { text: '›', cls: 'clickable-icon' }).onclick = () => nav(1);
    head.createEl('button', { text: 'Today', cls: 'sbt-today-btn' }).onclick = () => { const n = new Date(); this.y = n.getFullYear(); this.m = n.getMonth(); this.render(); };
    if (!this.fixedScope && !this.project) scopeSelect(head, this.scope, (v) => { this.scope = v; this.render(); });
    const legend = head.createDiv({ cls: 'sbt-legend' });
    for (const k of this.kinds) legend.createSpan({ cls: `sbt-chip sbt-${k}`, text: `${KIND[k].icon} ${KIND[k].label}` });

    const grid = el.createDiv({ cls: 'sbt-cal-grid' });
    for (const d of DAYS) grid.createDiv({ cls: 'sbt-cal-dow', text: d });
    const first = new Date(this.y, this.m, 1);
    const offset = (first.getDay() + 6) % 7;
    const inMonth = new Date(this.y, this.m + 1, 0).getDate();
    const t = today();
    let monthCount = 0;
    for (let i = 0; i < offset; i++) grid.createDiv({ cls: 'sbt-cal-cell sbt-empty' });
    for (let day = 1; day <= inMonth; day++) {
      const ds = `${this.y}-${pad(this.m + 1)}-${pad(day)}`;
      const cell = grid.createDiv({ cls: 'sbt-cal-cell' });
      if (ds === t) cell.addClass('sbt-is-today');
      cell.createDiv({ cls: 'sbt-cal-num', text: String(day) });
      const list = (byDay[ds] || []).sort((a, b) => a.kind.localeCompare(b.kind));
      monthCount += list.length;
      for (const it of list.slice(0, 4)) {
        const e = cell.createDiv({ cls: `sbt-cal-item sbt-${it.kind}`, text: `${KIND[it.kind].icon} ${it.title}` });
        if (it.kind === 'due' && ds < t) e.addClass('sbt-overdue');
        e.setAttr('title', `${KIND[it.kind].label}: ${it.title}${it.project ? ' · ' + it.project : ''}`);
        e.onclick = (ev) => this.app.workspace.getLeaf(ev.ctrlKey || ev.metaKey ? 'tab' : false).openFile(it.file);
      }
      if (list.length > 4) {
        const more = cell.createDiv({ cls: 'sbt-cal-more', text: `+${list.length - 4}` });
        more.onclick = () => new DayModal(this.app, ds, list).open();
      }
    }
    el.createDiv({ cls: 'sbt-foot', text: monthCount ? `${monthCount} entries this month` : 'No entries this month' });
  }
}
class DayModal extends Modal {
  constructor(app, day, items) { super(app); this.day = day; this.items = items; }
  onOpen() {
    this.titleEl.setText(this.day);
    for (const it of this.items) {
      const row = this.contentEl.createDiv({ cls: `sbt-cal-item sbt-${it.kind}`, text: `${KIND[it.kind].icon} ${it.title}` });
      row.onclick = () => { this.close(); this.app.workspace.getLeaf(false).openFile(it.file); };
    }
  }
  onClose() { this.contentEl.empty(); }
}

// ---------------------------------------------------------------- heatmap
class HeatmapChild extends MarkdownRenderChild {
  constructor(plugin, el, cfg) {
    super(el);
    this.plugin = plugin; this.app = plugin.app;
    this.weeks = Math.min(104, Math.max(4, parseInt(cfg.weeks, 10) || 52));
    this.sources = asList(cfg.source || 'tasks, notes, git').map((s) => s.toLowerCase());
    this.scope = parseScope(cfg.scope);
    this.fixedScope = !!this.scope;
    this.timer = null;
  }
  onload() {
    const re = () => { clearTimeout(this.timer); this.timer = setTimeout(() => this.render(), 1500); };
    this.registerEvent(this.app.metadataCache.on('changed', re));
    this.render();
  }
  onunload() { clearTimeout(this.timer); }
  async render() {
    const end = today();
    const endD = new Date(end + 'T00:00:00');
    const startD = new Date(endD); startD.setDate(startD.getDate() - (this.weeks * 7 - 1) - ((endD.getDay() + 6) % 7));
    const since = ymd(startD);
    const map = activityFromVault(this.app, this.sources, since, this.scope);
    if (this.sources.includes('git')) {
      const commits = await this.plugin.gitDays(since, this.scope);
      for (const [d, n] of Object.entries(commits)) {
        const e = (map[d] = map[d] || { tasks: 0, notes: 0, git: 0, total: 0 });
        e.git += n; e.total += n;
      }
    }
    const el = this.containerEl;
    el.empty(); el.addClass('sbt-heat');
    const th = levels(Object.values(map).map((x) => x.total));
    const total = Object.values(map).reduce((s, x) => s + x.total, 0);
    const activeDays = Object.values(map).filter((x) => x.total > 0).length;
    const st = streaks(map, end);
    if (!this.fixedScope) {
      const bar = el.createDiv({ cls: 'sbt-heat-bar' });
      scopeSelect(bar, this.scope, (v) => { this.scope = v; this.render(); });
    }
    const stats = el.createDiv({ cls: 'sbt-heat-stats' });
    const stat = (n, l) => { const s = stats.createDiv({ cls: 'sbt-stat' }); s.createDiv({ cls: 'sbt-stat-n', text: String(n) }); s.createDiv({ cls: 'sbt-stat-l', text: l }); };
    stat(total, `activities (${this.weeks} weeks)`); stat(activeDays, 'active days'); stat(st.cur, 'current streak'); stat(st.best, 'longest streak');

    const wrap = el.createDiv({ cls: 'sbt-heat-wrap' });
    const labels = wrap.createDiv({ cls: 'sbt-heat-dows' });
    ['Mon', '', 'Wed', '', 'Fri', '', ''].forEach((d) => labels.createDiv({ text: d }));
    const grid = wrap.createDiv({ cls: 'sbt-heat-grid' });
    const months = el.createDiv({ cls: 'sbt-heat-months' });
    let d = since, lastMonth = -1, col = 0;
    while (d <= end) {
      const week = grid.createDiv({ cls: 'sbt-heat-week' });
      const dt = new Date(d + 'T00:00:00');
      if (dt.getMonth() !== lastMonth) {
        const m = months.createSpan({ text: MONTHS[dt.getMonth()].slice(0, 3) });
        m.style.gridColumnStart = String(col + 1);
        lastMonth = dt.getMonth();
      }
      for (let i = 0; i < 7; i++) {
        const c = week.createDiv({ cls: 'sbt-heat-cell' });
        if (d > end) { c.addClass('sbt-future'); d = addDays(d, 1); continue; }
        const e = map[d];
        const n = e ? e.total : 0;
        const lvl = n === 0 ? 0 : n >= th[3] ? 4 : n >= th[2] ? 3 : n >= th[1] ? 2 : 1;
        c.addClass('sbt-l' + lvl);
        const parts = e ? [e.tasks && `${e.tasks} task`, e.notes && `${e.notes} note`, e.git && `${e.git} commit`].filter(Boolean).join(', ') : '';
        c.setAttr('title', `${d}: ${n ? parts : 'no activity'}`);
        const day = d;
        c.onclick = () => this.plugin.openDay(day, this.scope);
        d = addDays(d, 1);
      }
      col += 1;
    }
    months.style.gridTemplateColumns = `repeat(${col}, 13px)`;
    const leg = el.createDiv({ cls: 'sbt-heat-legend' });
    leg.createSpan({ text: 'Less ' });
    for (let i = 0; i <= 4; i++) leg.createDiv({ cls: 'sbt-heat-cell sbt-l' + i });
    leg.createSpan({ text: ' More · source: ' + this.sources.join(', ') });
  }
}

// ---------------------------------------------------------------- quick menu
class QuickMenu extends SuggestModal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.setPlaceholder('Find a note · ">" commands · "/" AI commands · "+" new note · "!" new task · "?" new idea');
    plugin.aiCatalog();
    this.setInstructions([
      { command: '↵', purpose: 'open / create' },
      { command: 'ctrl ↵', purpose: 'new tab' },
      { command: '>', purpose: 'commands' },
      { command: '/', purpose: 'AI commands' },
      { command: '+ ! ?', purpose: 'note · task · idea' },
    ]);
    this.scope.register(['Mod'], 'Enter', (e) => { this.newTab = true; this.selectActiveSuggestion(e); return false; });
  }
  getSuggestions(query) {
    const q = query.trim();
    const app = this.app;
    if (q.startsWith('/')) {
      return this.plugin.matchCommands(this.plugin._catalog || [], q).map((c) => Object.assign({ kind: 'ai' }, c));
    }
    if (q.startsWith('>')) {
      const fz = prepareFuzzySearch(q.slice(1).trim());
      return app.commands.listCommands()
        .map((c) => ({ c, m: q.length > 1 ? fz(c.name) : { score: 0 } }))
        .filter((x) => x.m).sort((a, b) => b.m.score - a.m.score).slice(0, 60)
        .map((x) => ({ kind: 'command', title: x.c.name, command: x.c }));
    }
    const act = app.workspace.getActiveFile();
    const primary = (act && areaOf(act.path)) || 'personal';
    const other = primary === 'work' ? 'personal' : 'work';
    const create = { '+': 'note', '!': 'task', '?': 'idea' }[q[0]];
    if (create) {
      const title = q.slice(1).trim();
      return [{ kind: 'create', what: create, title, area: primary }, { kind: 'create', what: create, title, area: other }];
    }
    const out = [];
    if (q) {
      out.push({ kind: 'create', what: 'note', title: q, area: primary }, { kind: 'create', what: 'task', title: q, area: primary },
        { kind: 'create', what: 'note', title: q, area: other }, { kind: 'create', what: 'task', title: q, area: other });
    }
    const files = app.vault.getFiles().filter((f) => !f.path.startsWith('.'));
    if (!q) {
      const recent = app.workspace.getLastOpenFiles().map((p) => app.vault.getAbstractFileByPath(p)).filter((f) => f instanceof TFile);
      return recent.map((file) => ({ kind: 'file', file, title: file.basename })).concat([
        { kind: 'create', what: 'task', title: '', area: primary }, { kind: 'create', what: 'note', title: '', area: primary },
        { kind: 'create', what: 'task', title: '', area: other }, { kind: 'create', what: 'note', title: '', area: other },
        { kind: 'create', what: 'idea', title: '', area: 'personal' },
        { kind: 'open', path: 'Board.md', title: 'Board' }, { kind: 'open', path: 'Home.md', title: 'Home' },
      ]);
    }
    const fz = prepareFuzzySearch(q);
    const scored = [];
    for (const f of files) {
      let m = fz(f.basename) || fz(f.path), alias = '';
      if (!m && f.extension === 'md') {
        const fm = ((app.metadataCache.getFileCache(f) || {}).frontmatter) || {};
        for (const a of [].concat(fm.aliases || [])) { const am = fz(String(a)); if (am) { m = am; alias = String(a); break; } }
      }
      if (m) scored.push({ f, s: m.score + (f.extension === 'md' ? 0.1 : 0), alias });
    }
    scored.sort((a, b) => b.s - a.s);
    const hits = scored.slice(0, 40).map((x) => ({ kind: 'file', file: x.f, title: x.f.basename, alias: x.alias }));
    return hits.concat(out);
  }
  renderSuggestion(item, el) {
    if (item.kind === 'ai') return renderCommand(item, el);
    el.addClass('sbt-qm-item');
    const icon = { file: '📄', command: '⌘', open: '🏠', create: { note: '➕', task: '✅', idea: '💡' }[item.what] }[item.kind];
    el.createSpan({ cls: 'sbt-qm-icon', text: icon });
    const body = el.createDiv({ cls: 'sbt-qm-body' });
    if (item.kind === 'create') {
      const label = { note: 'New note', task: 'New task', idea: 'New idea' }[item.what];
      const ar = AREAS[item.area || 'personal'];
      body.createDiv({ text: (item.title ? `${label}: ${item.title}` : `${label}…`) + ` · ${ar.label}` });
      body.createDiv({ cls: 'sbt-qm-sub', text: { note: ar.inbox, task: ar.tasks + '/<project> · board', idea: ar.ideas + ' · board' }[item.what] });
    } else if (item.kind === 'file') {
      body.createDiv({ text: item.title + (item.alias ? `  ← ${item.alias}` : '') });
      const sub = item.file.parent && item.file.parent.path !== '/' ? item.file.parent.path : '';
      if (areaOf(item.file.path) === 'work') el.addClass('sbt-qm-work');
      body.createDiv({ cls: 'sbt-qm-sub', text: sub + (item.file.extension !== 'md' ? ` · .${item.file.extension}` : '') });
    } else body.createDiv({ text: item.title });
  }
  async onChooseSuggestion(item) {
    const leaf = () => this.app.workspace.getLeaf(this.newTab ? 'tab' : false);
    if (item.kind === 'file') return leaf().openFile(item.file);
    if (item.kind === 'open') { const f = this.app.vault.getAbstractFileByPath(item.path); if (f instanceof TFile) return leaf().openFile(f); return; }
    if (item.kind === 'command') return this.app.commands.executeCommandById(item.command.id);
    if (item.kind === 'ai') return new AiCommandModal(this.app, item, prefill(item.name, item.hint, this.plugin.aiContext())).open();
    if (item.kind === 'create') return this.plugin.create(item.what, item.title, this.newTab, item.area);
  }
}
class TitleModal extends Modal {
  constructor(app, heading, onSubmit) { super(app); this.heading = heading; this.onSubmit = onSubmit; }
  onOpen() {
    this.titleEl.setText(this.heading);
    let v = '';
    new Setting(this.contentEl).setName('Title').addText((t) => {
      t.onChange((x) => (v = x));
      t.inputEl.style.width = '100%';
      setTimeout(() => t.inputEl.focus(), 30);
      t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && v.trim()) { e.preventDefault(); this.close(); this.onSubmit(v.trim()); } });
    });
  }
  onClose() { this.contentEl.empty(); }
}

// ---------------------------------------------------------------- reminders
class DueListModal extends Modal {
  constructor(app, items) { super(app); this.items = items; }
  onOpen() {
    this.titleEl.setText('Upcoming and overdue tasks');
    if (!this.items.length) this.contentEl.createDiv({ text: 'No upcoming or overdue tasks.' });
    for (const it of this.items) {
      const row = this.contentEl.createDiv({ cls: 'sbt-due-row' + (it.days < 0 ? ' sbt-overdue' : '') });
      row.createSpan({ text: `${it.due} · ${it.title}` });
      row.createSpan({ cls: 'sbt-qm-sub', text: ' ' + dueText(it.days) + (it.project ? ' · ' + it.project : '') });
      row.onclick = () => { this.close(); this.app.workspace.getLeaf(false).openFile(it.file); };
    }
  }
  onClose() { this.contentEl.empty(); }
}
function dueText(days) { return days < 0 ? `${-days} day(s) overdue` : days === 0 ? 'due today' : days === 1 ? 'due tomorrow' : `due in ${days} days`; }

// ---------------------------------------------------------------- spreadsheet view
class SheetView extends FileView {
  constructor(leaf) { super(leaf); this.sheet = 0; }
  getViewType() { return VIEW_SHEET; }
  getDisplayText() { return this.file ? this.file.name : 'Spreadsheet'; }
  getIcon() { return 'table'; }
  canAcceptExtension(ext) { return ext === 'xlsx' || ext === 'csv'; }
  async onLoadFile(file) {
    const el = this.contentEl;
    el.empty(); el.addClass('sbt-sheet');
    try {
      this.sheets = file.extension === 'csv'
        ? parseCsv(await this.app.vault.read(file))
        : parseXlsx(await this.app.vault.readBinary(file), (s) => new DOMParser().parseFromString(s, 'application/xml'));
    } catch (e) {
      el.createDiv({ cls: 'sbt-error', text: 'Could not read the file: ' + e.message });
      return;
    }
    this.sheet = 0;
    this.draw();
  }
  async onUnloadFile() { this.contentEl.empty(); }
  draw() {
    const el = this.contentEl;
    el.empty();
    const bar = el.createDiv({ cls: 'sbt-sheet-bar' });
    this.sheets.forEach((s, i) => {
      const b = bar.createEl('button', { text: s.name, cls: i === this.sheet ? 'mod-cta' : '' });
      b.onclick = () => { this.sheet = i; this.draw(); };
    });
    const imp = bar.createEl('button', { text: 'Convert to Markdown note' });
    imp.onclick = () => this.app.plugins.plugins['sb-tools'].runImport(this.file.path);
    const rows = this.sheets[this.sheet].rows;
    const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
    const LIMIT = 2000;
    const wrap = el.createDiv({ cls: 'sbt-sheet-wrap' });
    const table = wrap.createEl('table');
    const hr = table.createEl('thead').createEl('tr');
    hr.createEl('th');
    for (let c = 0; c < width; c++) hr.createEl('th', { text: colName(c) });
    const body = table.createEl('tbody');
    rows.slice(0, LIMIT).forEach((r, i) => {
      const tr = body.createEl('tr');
      tr.createEl('th', { text: String(i + 1) });
      for (let c = 0; c < width; c++) tr.createEl('td', { text: r[c] ?? '' });
    });
    if (rows.length > LIMIT) el.createDiv({ cls: 'sbt-foot', text: `Showing the first ${LIMIT} rows (of ${rows.length}).` });
  }
}

// ---------------------------------------------------------------- home (action centre)
/*   ```sb-home
 *   scope: auto            # auto (remembered tab) | personal | work | all
 *   sections: actions, attention, focus, projects, resume, nav
 *   focus-limit: 6
 *   projects-limit: 6
 *   resume-limit: 5
 *   ```
 * Reads only frontmatter from the metadata cache (plus AI Queue.md and the hubs' Goal line);
 * no vault_tool call, no LLM. Re-draws (debounced) when notes change.
 */
const HOME_SECTIONS = ['actions', 'attention', 'focus', 'projects', 'resume', 'nav'];
const PRIO = { high: 0, medium: 1, low: 2 };
const REVIEW_DAYS = { knowledge: 180, resource: 120, org: 180, idea: 120, moc: 180 };
const PROJECT_ROOT = { personal: 'Personal/20 Projects', work: 'Work/10 Projects' };
const HOME_NAV = [
  ['Board', 'Board', 'kanban-square'], ['Projects', '99 System/Views/Projects', 'folder-kanban'],
  ['Decisions', '99 System/Views/Decisions', 'git-pull-request-arrow'], ['Inbox', '99 System/Views/Inbox', 'inbox'],
  ['Knowledge', '99 System/Views/Knowledge', 'book-open'], ['Activity', '99 System/Views/Activity', 'activity'],
  ['AI commands', '#commands', 'terminal-square'], ['AI Center', '99 System/Views/AI Center', 'bot'], ['System', '99 System/Views/System', 'settings'],
];

function shortDate(s) { const [, m, d] = s.split('-').map(Number); return `${MONTHS[m - 1].slice(0, 3)} ${d}`; }
function relTime(ms, now = Date.now()) {
  const min = Math.round((now - ms) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return 'yesterday';
  if (d < 7) return `${d} days ago`;
  return shortDate(ymd(new Date(ms)));
}
/** Focus order: overdue → due today → in progress → high priority → due within 7 days. */
function focusRank(task, t) {
  const days = task.due ? daysBetween(t, task.due) : null;
  if (days !== null && days < 0) return 0;
  if (days === 0) return 1;
  if (task.status === 'doing') return 2;
  if (task.priority === 'high') return 3;
  if (days !== null && days <= 7) return 4;
  return -1;
}
function rankFocus(tasks, t, limit) {
  return tasks.map((x) => Object.assign({ rank: focusRank(x, t) }, x)).filter((x) => x.rank >= 0)
    .sort((a, b) => a.rank - b.rank || (a.due || '9999').localeCompare(b.due || '9999')
      || (PRIO[a.priority] ?? 3) - (PRIO[b.priority] ?? 3) || a.title.localeCompare(b.title))
    .slice(0, limit);
}
/** Next step of a project: an in-progress card first, else the most urgent open card. */
function nextStep(cards) {
  const open = cards.filter((c) => c.status === 'doing' || c.status === 'todo' || c.status === 'blocked');
  open.sort((a, b) => (a.status === 'doing' ? 0 : 1) - (b.status === 'doing' ? 0 : 1)
    || (PRIO[a.priority] ?? 3) - (PRIO[b.priority] ?? 3) || (a.due || '9999').localeCompare(b.due || '9999') || a.ctime - b.ctime);
  return open[0] || null;
}
function plainLine(s) {
  return String(s || '').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();
}
/** Last session of a project memory note: {date, title, where, next} or null. */
function parseLastSession(text) {
  const body = String(text).replace(/\r\n/g, '\n');
  const m = body.match(/^## (?:Sessions)[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!m) return null;
  const blocks = m[1].split(/^### /m).slice(1);
  if (!blocks.length) return null;
  const b = blocks[blocks.length - 1];
  const [head, ...rest] = b.split('\n');
  const hm = head.match(/^(\d{4}-\d{2}-\d{2})\s*[—–-]?\s*(.*)$/);
  const pick = (re) => { const l = rest.find((x) => re.test(x)); return l ? plainLine(l.replace(re, '')) : ''; };
  return {
    date: hm ? hm[1] : '', title: plainLine((hm ? hm[2] : head).replace(/\s*\((Claude|Codex)\)\s*$/, '')),
    where: pick(/^\s*-\s*(?:Where we left off)\s*:\s*/i),
    next: pick(/^\s*-\s*(?:Next step)\s*:\s*/i),
  };
}
function clip(s, n) { return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; }

/** One pass over the metadata cache. */
function collectHome(app, scope, reviewDays) {
  const t = today(), now = Date.now();
  const tasks = [], hubs = [], decisions = [], aiNotes = [], inbox = [], stale = [], memories = [];
  let lastDecision = null;
  const byProject = {}, projMtime = {}, folderMtime = {};
  const inboxRoots = Object.entries(AREAS).filter(([k]) => !scope || k === scope).map(([, a]) => a.inbox + '/');
  for (const f of app.vault.getMarkdownFiles()) {
    if (f.path.startsWith(SYSTEM) || isProtected(f.path)) continue;
    const parent = f.parent ? f.parent.path : '';
    folderMtime[parent] = Math.max(folderMtime[parent] || 0, f.stat.mtime);
    if (!inScope(f.path, scope)) continue;
    if (inboxRoots.some((r) => f.path.startsWith(r)) && !/^README/i.test(f.basename)) inbox.push(f);
    const fm = (app.metadataCache.getFileCache(f) || {}).frontmatter;
    if (!fm) continue;
    const type = String(fm.type || ''), status = String(fm.status || '');
    const project = linkName(fm.project);
    if (project) projMtime[project] = Math.max(projMtime[project] || 0, f.stat.mtime);
    if (fm.ai) aiNotes.push(f);
    if (type === 'task') {
      const card = { file: f, title: f.basename, status, priority: String(fm.priority || ''), due: dateStr(fm.due), project, area: areaOf(f.path), ctime: f.stat.ctime };
      (byProject[project] = byProject[project] || []).push(card);
      if (!DONE.has(status) && status !== 'backlog') tasks.push(card);
    } else if ((type === 'project' || type === 'research') && status === 'active') {
      hubs.push({ file: f, title: f.basename, type, area: areaOf(f.path), summary: fm.summary ? String(fm.summary) : '' });
    } else if (type === 'decision' && status === 'proposed') {
      decisions.push(f);
    } else if (type === 'memory') {
      memories.push({ file: f, project });
    }
    if (type === 'decision' && status === 'accepted') {
      const dd = dateStr(fm.decided);
      if (dd && (!lastDecision || dd > lastDecision.date)) lastDecision = { file: f, date: dd, project };
    }
    const win = reviewDays[type];
    if (win) {
      const last = [dateStr(fm.reviewed), ymd(new Date(f.stat.mtime))].filter(Boolean).sort().pop();
      if (daysBetween(last, t) > win) stale.push(f);
    }
  }
  const projects = hubs.map((h) => {
    const cards = byProject[h.title] || [];
    const done = cards.filter((c) => c.status === 'done').length;
    const last = Math.max(h.file.stat.mtime, projMtime[h.title] || 0, folderMtime[h.file.parent ? h.file.parent.path : ''] || 0);
    return Object.assign(h, { done, total: cards.length, next: nextStep(cards), last });
  }).sort((a, b) => b.last - a.last);
  memories.sort((a, b) => b.file.stat.mtime - a.file.stat.mtime);
  return { t, now, tasks, projects, decisions, aiNotes, inbox, stale, memories, lastDecision };
}

class ListModal extends Modal {
  constructor(app, title, files, hint) { super(app); this.heading = title; this.files = files; this.hint = hint; }
  onOpen() {
    this.titleEl.setText(this.heading);
    if (this.hint) this.contentEl.createDiv({ cls: 'sbt-qm-sub sbh-modal-hint', text: this.hint });
    for (const f of this.files) {
      const row = this.contentEl.createDiv({ cls: 'sbt-due-row' });
      row.createSpan({ text: f.basename });
      row.createSpan({ cls: 'sbt-qm-sub', text: '  ' + (f.parent ? f.parent.path : '') });
      row.onclick = () => { this.close(); this.app.workspace.getLeaf(false).openFile(f); };
    }
  }
  onClose() { this.contentEl.empty(); }
}

class HomeChild extends MarkdownRenderChild {
  constructor(plugin, el, cfg, sourcePath) {
    super(el);
    this.plugin = plugin; this.app = plugin.app; this.sourcePath = sourcePath;
    const fixed = String(cfg.scope || 'auto').trim().toLowerCase();
    this.fixedScope = fixed === 'auto' ? null : parseScope(fixed);
    this.sections = cfg.sections ? asList(cfg.sections).map((s) => s.toLowerCase()).filter((s) => HOME_SECTIONS.includes(s)) : HOME_SECTIONS;
    const lim = (k, d) => Math.max(1, parseInt(cfg[k], 10) || d);
    this.limits = { focus: lim('focus-limit', 6), projects: lim('projects-limit', 6), resume: lim('resume-limit', 5) };
  }
  get scope() { return this.fixedScope !== null ? this.fixedScope : (this.plugin.settings.homeScope || ''); }
  onload() {
    const redraw = obsidian.debounce(() => this.render(), 600, true);
    this.registerEvent(this.app.metadataCache.on('changed', redraw));
    this.registerEvent(this.app.vault.on('delete', redraw));
    this.registerEvent(this.app.vault.on('rename', redraw));
    this.registerEvent(this.app.workspace.on('file-open', redraw));
    this.render();
  }
  async reviewDays() {
    if (this.plugin._reviewDays) return this.plugin._reviewDays;
    let rd = Object.assign({}, REVIEW_DAYS);
    try {
      const cfg = JSON.parse(await this.app.vault.adapter.read('99 System/config.json'));
      if (cfg.freshness && cfg.freshness.review_days) rd = Object.assign(rd, cfg.freshness.review_days);
    } catch (e) { /* defaults */ }
    return (this.plugin._reviewDays = rd);
  }
  async queueItems() {
    const f = this.app.vault.getAbstractFileByPath('99 System/AI Queue.md');
    if (!(f instanceof TFile)) return 0;
    const text = await this.app.vault.cachedRead(f);
    const sec = text.split(/^## /m).find((s) => /^Requests\r?\n/.test(s)) || '';
    return sec.split(/\r?\n/).filter((l) => /^\s*- \[ \]\s+\S/.test(l) && !/<\s*example/i.test(l)).length;
  }
  async render() {
    if (this.rendering) { this.again = true; return; }
    this.rendering = true;
    try {
      const scope = this.scope;
      const data = collectHome(this.app, scope, await this.reviewDays());
      data.queue = await this.queueItems();
      data.sessions = [];
      if (this.sections.includes('resume')) {
        for (const m of data.memories.slice(0, 6)) {
          const ses = parseLastSession(await this.app.vault.cachedRead(m.file));
          if (ses && (ses.where || ses.next)) data.sessions.push(Object.assign({ file: m.file, project: m.project || m.file.basename.replace(/^Memory - /, '') }, ses));
        }
        data.sessions.sort((a, b) => b.date.localeCompare(a.date));
      }
      const goals = {};
      await Promise.all(data.projects.slice(0, this.limits.projects).map(async (p) => {
        if (p.summary) return;
        const text = await this.app.vault.cachedRead(p.file);
        const m = text.match(/^##\s+(?:Goal|Research question)\s*\r?\n+([\s\S]*?)(?:\r?\n\s*\r?\n|\r?\n##)/m);
        goals[p.file.path] = m ? clip(plainLine(m[1].split(/\r?\n/).find((l) => plainLine(l)) || ''), 90) : '';
      }));
      this.draw(data, scope, goals);
    } finally {
      this.rendering = false;
      if (this.again) { this.again = false; this.render(); }
    }
  }
  open(target, newTab) {
    if (target === '#commands') return new CommandCenter(this.plugin).open();
    if (target instanceof TFile) return this.app.workspace.getLeaf(newTab ? 'tab' : false).openFile(target);
    return this.app.workspace.openLinkText(target, this.sourcePath, !!newTab);
  }
  icon(parent, name, cls) { const s = parent.createSpan({ cls: 'sbh-ico' + (cls ? ' ' + cls : '') }); try { obsidian.setIcon(s, name); } catch (e) { /* old app */ } return s; }
  head(root, title, linkText, link) {
    const h = root.createDiv({ cls: 'sbh-head' });
    h.createEl('h3', { text: title });
    if (linkText) { const a = h.createEl('a', { cls: 'sbh-more', text: linkText + ' ↗' }); a.onclick = (e) => { e.preventDefault(); this.open(link, e.ctrlKey || e.metaKey); }; }
    return h;
  }
  draw(d, scope, goals) {
    const el = this.containerEl;
    el.empty(); el.addClass('sbh');
    // top bar: date + scope tabs
    const top = el.createDiv({ cls: 'sbh-top' });
    top.createDiv({ cls: 'sbh-date', text: new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }) });
    if (this.fixedScope === null) {
      const tabs = top.createDiv({ cls: 'sbh-tabs' });
      for (const [k, label] of [['', 'All'], ['personal', 'Personal'], ['work', 'Work']]) {
        const b = tabs.createEl('button', { cls: 'sbh-tab' + (k === scope ? ' is-active' : ''), text: label });
        b.onclick = async () => { this.plugin.settings.homeScope = k; await this.plugin.saveData(this.plugin.settings); this.render(); if (this.plugin.onHomeScope) this.plugin.onHomeScope(); };
      }
    }
    for (const s of this.sections) this['draw_' + s](el, d, scope, goals);
    // keyboard: rows and cards are focusable and open with Enter
    el.querySelectorAll('.sbh-att-row, .sbh-task, .sbh-card, .sbh-session').forEach((x) => {
      x.tabIndex = 0;
      x.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === x) x.click(); });
    });
  }
  draw_actions(el, d, scope) {
    const area = scope || 'personal';
    const row = el.createDiv({ cls: 'sbh-actions' });
    const acts = [
      ['file-plus', 'New note', () => this.plugin.create('note', '', false, area)],
      ['square-check', 'New task', () => this.plugin.create('task', '', false, area)],
      ['lightbulb', 'New idea', () => this.plugin.create('idea', '', false, area)],
      ['folder-plus', 'New project', () => new TitleModal(this.app, 'New project · ' + AREAS[area].label, (t) => this.plugin.createProject(t, area)).open()],
      ['search', 'Search', () => new QuickMenu(this.plugin).open()],
    ];
    for (const [ico, label, fn] of acts) {
      const b = row.createEl('button', { cls: 'sbh-action' });
      this.icon(b, ico); b.createSpan({ text: label });
      b.onclick = fn;
    }
  }
  draw_attention(el, d) {
    const rows = [
      ['inbox', 'Unprocessed notes', d.inbox.length, () => new ListModal(this.app, 'Inbox', d.inbox, 'Process them all at once with /sb-inbox in Claude Code').open()],
      ['git-pull-request-arrow', 'Decisions awaiting approval', d.decisions.length, () => new ListModal(this.app, 'Decisions awaiting approval', d.decisions, 'Set status to accepted / rejected, or run /sb-decide review').open()],
      ['bot', 'Pending AI requests', d.aiNotes.length + d.queue, () => {
        if (d.aiNotes.length) new ListModal(this.app, 'AI requests', d.aiNotes, (d.queue ? `Plus ${d.queue} item(s) in the AI Queue. ` : '') + 'Process them with /sb-queue').open();
        else this.open('99 System/AI Queue');
      }],
      ['history', 'Notes to re-check', d.stale.length, () => new ListModal(this.app, 'Notes to re-check', d.stale, 'Still valid? vault_tool.py fresh --reviewed "<note>"').open()],
    ].filter((r) => r[2] > 0);
    const box = el.createDiv({ cls: 'sbh-attention' });
    const h = box.createDiv({ cls: 'sbh-head' });
    h.createEl('h3', { text: 'Needs attention' });
    if (!rows.length) { box.createDiv({ cls: 'sbh-empty', text: 'Nothing waiting.' }); return; }
    for (const [ico, label, n, fn] of rows) {
      const r = box.createDiv({ cls: 'sbh-att-row' });
      this.icon(r, ico); r.createSpan({ cls: 'sbh-grow', text: label });
      r.createSpan({ cls: 'sbh-count', text: String(n) }); this.icon(r, 'chevron-right', 'sbh-faint');
      r.onclick = fn;
    }
  }
  draw_focus(el, d) {
    this.head(el, 'My focus', 'Open board', 'Board');
    const list = rankFocus(d.tasks, d.t, this.limits.focus);
    const box = el.createDiv({ cls: 'sbh-list' });
    if (!list.length) { box.createDiv({ cls: 'sbh-empty', text: 'No overdue, due-today, in-progress or high-priority tasks.' }); return; }
    for (const c of list) {
      const r = box.createDiv({ cls: 'sbh-task' });
      const chk = r.createEl('button', { cls: 'sbh-check', attr: { 'aria-label': 'Mark as done' } });
      chk.onclick = async (e) => { e.stopPropagation(); await this.complete(c.file); };
      const body = r.createDiv({ cls: 'sbh-grow' });
      body.createDiv({ cls: 'sbh-title', text: c.title });
      body.createDiv({ cls: 'sbh-sub', text: [c.project, c.area === 'work' && !this.scope ? 'Work' : ''].filter(Boolean).join(' · ') || 'No project' });
      const days = c.due ? daysBetween(d.t, c.due) : null;
      let tag = '', cls = '';
      if (days !== null && days < 0) { tag = `${-days} days overdue`; cls = 'is-late'; }
      else if (days === 0) { tag = 'Today'; cls = 'is-today'; }
      else if (days === 1) tag = 'Tomorrow';
      else if (c.due) tag = shortDate(c.due);
      else if (c.status === 'doing') tag = 'In progress';
      else if (c.priority === 'high') tag = 'High priority';
      r.createDiv({ cls: 'sbh-tag ' + cls, text: tag });
      r.onclick = (e) => this.open(c.file, e.ctrlKey || e.metaKey);
    }
  }
  async complete(file) {
    const board = this.app.plugins.plugins['sb-board'];
    if (board && board.moveCard) await board.moveCard(file, 'status', 'done');
    else await this.app.fileManager.processFrontMatter(file, (fm) => { fm.status = 'done'; fm.completed = today(); });
    new Notice('Done: ' + file.basename);
  }
  draw_projects(el, d, scope, goals) {
    this.head(el, 'Active projects', 'View all', '99 System/Views/Projects');
    const grid = el.createDiv({ cls: 'sbh-grid' });
    const list = d.projects.slice(0, this.limits.projects);
    if (!list.length) { grid.createDiv({ cls: 'sbh-empty', text: 'No active projects.' }); return; }
    for (const p of list) {
      const card = grid.createDiv({ cls: 'sbh-card' });
      const top = card.createDiv({ cls: 'sbh-card-top' });
      this.icon(top, p.type === 'research' ? 'flask-conical' : 'folder');
      top.createSpan({ cls: 'sbh-badge' + (p.area === 'work' ? ' is-work' : ''), text: (p.area === 'work' ? 'Work' : 'Personal') + (p.type === 'research' ? ' · research' : '') });
      card.createDiv({ cls: 'sbh-card-title', text: p.title });
      const goal = p.summary ? clip(plainLine(p.summary), 90) : goals[p.file.path];
      if (goal) card.createDiv({ cls: 'sbh-sub sbh-goal', text: goal });
      const prog = card.createDiv({ cls: 'sbh-progress' });
      if (p.total) {
        const pct = Math.round((p.done / p.total) * 100);
        const bar = prog.createDiv({ cls: 'sbh-bar' }); bar.createDiv({ cls: 'sbh-bar-fill', attr: { style: `width:${pct}%` } });
        prog.createSpan({ cls: 'sbh-sub', text: `${p.done}/${p.total} tasks` });
      } else prog.createSpan({ cls: 'sbh-sub', text: 'No task cards yet' });
      const nx = card.createDiv({ cls: 'sbh-next' });
      nx.createDiv({ cls: 'sbh-label', text: 'Next step' });
      nx.createDiv({ cls: 'sbh-next-title', text: p.next ? p.next.title : '—' });
      card.createDiv({ cls: 'sbh-sub sbh-last', text: 'Last activity: ' + relTime(p.last, d.now) });
      card.onclick = (e) => this.open(p.file, e.ctrlKey || e.metaKey);
    }
  }
  draw_resume(el, d, scope) {
    const seen = new Set([this.sourcePath]);
    const items = [];
    for (const p of this.app.workspace.getLastOpenFiles()) {
      if (seen.has(p)) continue; seen.add(p);
      const f = this.app.vault.getAbstractFileByPath(p);
      if (!(f instanceof TFile) || f.extension !== 'md' || f.path.startsWith(SYSTEM) || isProtected(f.path) || !inScope(f.path, scope)) continue;
      items.push(f);
      if (items.length >= this.limits.resume) break;
    }
    const sessions = (d.sessions || []).slice(0, 2);
    if (!items.length && !sessions.length && !d.lastDecision) return;
    this.head(el, 'Continue where you left off');
    for (const s of sessions) {
      const c = el.createDiv({ cls: 'sbh-session' });
      const top = c.createDiv({ cls: 'sbh-card-top' });
      top.createSpan({ cls: 'sbh-title', text: s.project });
      top.createSpan({ cls: 'sbh-tag', text: (s.date ? shortDate(s.date) : '') + (s.title ? ' · ' + clip(s.title, 50) : '') });
      for (const [label, val] of [['Where we left off', s.where], ['Next step', s.next]]) {
        if (!val) continue;
        const r = c.createDiv({ cls: 'sbh-session-row' });
        r.createSpan({ cls: 'sbh-label', text: label });
        r.createSpan({ cls: 'sbh-grow', text: clip(val, 160) });
      }
      c.onclick = (e) => this.open(s.file, e.ctrlKey || e.metaKey);
    }
    if (d.lastDecision) {
      const r = el.createDiv({ cls: 'sbh-sub sbh-lastdec' });
      r.setText(`Last decision: ${d.lastDecision.file.basename}` + (d.lastDecision.project ? ` · ${d.lastDecision.project}` : '') + ` · ${shortDate(d.lastDecision.date)}`);
      r.style.cursor = 'pointer';
      r.onclick = (e) => this.open(d.lastDecision.file, e.ctrlKey || e.metaKey);
    }
    const box = el.createDiv({ cls: 'sbh-list' });
    for (const f of items) {
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
      const r = box.createDiv({ cls: 'sbh-task' });
      this.icon(r, 'file-text', 'sbh-faint');
      const body = r.createDiv({ cls: 'sbh-grow' });
      body.createDiv({ cls: 'sbh-title', text: f.basename });
      const proj = linkName(fm.project) || ((fm.type === 'project' || fm.type === 'research') ? '' : '');
      body.createDiv({ cls: 'sbh-sub', text: [proj, fm.type ? String(fm.type) : ''].filter(Boolean).join(' · ') || (f.parent ? f.parent.path : '') });
      r.createDiv({ cls: 'sbh-tag', text: relTime(f.stat.mtime, d.now) });
      r.onclick = (e) => this.open(f, e.ctrlKey || e.metaKey);
    }
  }
  draw_nav(el) {
    const nav = el.createDiv({ cls: 'sbh-nav' });
    for (const [label, link, ico] of HOME_NAV) {
      const a = nav.createEl('a', { cls: 'sbh-nav-item' });
      this.icon(a, ico); a.createSpan({ text: label });
      a.onclick = (e) => { e.preventDefault(); this.open(link, e.ctrlKey || e.metaKey); };
    }
  }
}

// ---------------------------------------------------------------- AI Command Center
/* Choosing a command here does NOT run an agent: Obsidian has no agent connection. The command is
 * prefilled with the open note / hub, then copied to the clipboard or added to the AI Queue. */
const AI_CATEGORIES = ['Project management', 'Knowledge management', 'Research and analysis', 'Maintenance'];
const AI_COMMANDS = [
  ['sb-brief', 'Resume project', 0], ['sb-plan', 'Plan project', 0], ['sb-decide', 'Review decisions', 0],
  ['sb-task', 'Add or update a task', 0], ['sb-standup', 'Progress report', 0], ['sb-new', 'New project, research, idea', 0],
  ['sb-ask', 'Ask your vault', 1], ['sb-inbox', 'Process inbox', 1], ['sb-ingest', 'Add a source', 1],
  ['sb-connect', 'Connect knowledge', 1], ['sb-distill', 'Distill a concept', 1],
  ['sb-challenge', 'Challenge an idea', 2], ['sb-experiment', 'Log an experiment', 2], ['sb-emerge', 'Discover patterns', 2],
  ['sb-review', 'Weekly review', 3], ['sb-lint', 'Health check', 3], ['sb-queue', 'Process the AI queue', 3],
];
const AI_QUEUE = '99 System/AI Queue.md';
function frontmatterOf(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (m) for (const l of m[1].split(/\r?\n/)) { const kv = l.match(/^([\w-]+):\s*(.*)$/); if (kv) out[kv[1]] = kv[2].trim(); }
  return out;
}
function shortDesc(d) { return clip(String(d || '').replace(/^Second Brain\s*[—-]\s*/, '').split(/(?<=\.)\s/)[0], 140); }
/** Prefill the command's first argument from the open note: a hub for `<hub>`, the note for `<note…>`. */
function prefill(name, hint, ctx) {
  const first = (String(hint || '').match(/^<([^>]+)>/) || [])[1] || '';
  let arg = '';
  if (/^hub$/i.test(first) && ctx.hub) arg = /\s/.test(ctx.hub) ? `"${ctx.hub}"` : ctx.hub;
  else if (/^note|^concept|^inbox note/i.test(first) && ctx.note) arg = `[[${ctx.note}]]`;
  return `/${name}` + (arg ? ' ' + arg : ' ');
}
async function appendToQueue(app, line) {
  const f = app.vault.getAbstractFileByPath(AI_QUEUE);
  if (!(f instanceof TFile)) { new Notice('AI Queue not found: ' + AI_QUEUE); return false; }
  await app.vault.process(f, (text) => {
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    let start = lines.findIndex((l) => /^## Requests\s*$/.test(l));
    if (start < 0) return text.replace(/\s*$/, '') + nl + nl + '- [ ] ' + line + nl;
    let end = start + 1;
    while (end < lines.length && !/^## /.test(lines[end])) end++;
    let at = end;
    while (at > start + 1 && !lines[at - 1].trim()) at--;
    lines.splice(at, 0, '- [ ] ' + line);
    return lines.join(nl);
  });
  return true;
}
class AiCommandModal extends Modal {
  constructor(app, cmd, text) { super(app); this.cmd = cmd; this.text = text; }
  onOpen() {
    const c = this.contentEl;
    this.titleEl.setText(`${this.cmd.label} · /${this.cmd.name}`);
    if (this.cmd.desc) c.createDiv({ cls: 'sbt-qm-sub sbh-modal-hint', text: this.cmd.desc });
    if (this.cmd.hint) c.createDiv({ cls: 'sbt-qm-sub sbh-modal-hint', text: 'Arguments: ' + this.cmd.hint });
    const ta = c.createEl('textarea', { cls: 'sbc-input' });
    ta.value = this.text; ta.rows = 3;
    setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);
    c.createDiv({ cls: 'sbt-qm-sub sbh-modal-hint', text: 'Obsidian does not run the agent: copy the command and paste it into Claude Code, or leave it in the AI Queue (then /sb-queue).' });
    const row = c.createDiv({ cls: 'sbc-buttons' });
    const copy = row.createEl('button', { cls: 'mod-cta', text: 'Copy to clipboard' });
    copy.onclick = async () => { await navigator.clipboard.writeText(ta.value.trim()); new Notice('Copied: ' + ta.value.trim()); this.close(); };
    const q = row.createEl('button', { text: 'Add to AI Queue' });
    q.onclick = async () => { if (await appendToQueue(this.app, ta.value.trim())) { new Notice('Added to the AI Queue.'); this.close(); } };
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); copy.click(); } });
  }
  onClose() { this.contentEl.empty(); }
}
class CommandCenter extends SuggestModal {
  constructor(plugin, initial) {
    super(plugin.app);
    this.plugin = plugin;
    this.setPlaceholder('Search AI commands… (e.g. "ask", "plan", "inbox")');
    this.setInstructions([{ command: '↵', purpose: 'edit · copy · add to queue' }, { command: 'esc', purpose: 'close' }]);
    this.ctx = plugin.aiContext();
    if (initial) setTimeout(() => { this.inputEl.value = initial; this.inputEl.dispatchEvent(new Event('input')); }, 0);
  }
  async onOpen() { super.onOpen(); this.catalog = await this.plugin.aiCatalog(); this.inputEl.dispatchEvent(new Event('input')); }
  getSuggestions(query) { return this.plugin.matchCommands(this.catalog || [], query); }
  renderSuggestion(c, el) { renderCommand(c, el); }
  onChooseSuggestion(c) { new AiCommandModal(this.app, c, prefill(c.name, c.hint, this.ctx)).open(); }
}
function renderCommand(c, el) {
  el.addClass('sbc-item');
  if (c.header) el.createDiv({ cls: 'sbc-cat', text: AI_CATEGORIES[c.cat] });
  const row = el.createDiv({ cls: 'sbc-row' });
  row.createSpan({ cls: 'sbc-label', text: c.label });
  row.createSpan({ cls: 'sbc-name', text: '/' + c.name });
  if (c.desc) el.createDiv({ cls: 'sbt-qm-sub sbc-desc', text: c.desc });
}

// ---------------------------------------------------------------- workspace sidebar
const VIEW_WORKSPACE = 'sb-workspace';
const WS_GROUPS = [
  ['Workspace', [
    ['Inbox', '99 System/Views/Inbox', 'inbox', 'inbox'], ['Tasks and board', 'Board', 'kanban-square'],
    ['Projects and research', '99 System/Views/Projects', 'folder-kanban'], ['Calendar and activity', '99 System/Views/Activity', 'calendar-days'],
  ]],
  ['Second Brain', [
    ['Knowledge and maps', '99 System/Views/Knowledge', 'book-open'], ['Ideas', 'README - Ideas', 'lightbulb'],
    ['Resources', 'Reading List', 'library'], ['Archive', 'README - Archive', 'archive'],
  ]],
  ['Intelligence', [
    ['AI commands', '#commands', 'terminal-square'], ['AI Center', '99 System/Views/AI Center', 'bot', 'ai'],
    ['Decisions', '99 System/Views/Decisions', 'git-pull-request-arrow', 'decisions'], ['Analyses', '99 System/Views/Knowledge#Recent analyses', 'file-bar-chart'],
    ['System', '99 System/Views/System', 'settings'],
  ]],
];
class WorkspaceView extends obsidian.ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; }
  getViewType() { return VIEW_WORKSPACE; }
  getDisplayText() { return 'Workspace'; }
  getIcon() { return 'layout-dashboard'; }
  async onOpen() {
    const redraw = obsidian.debounce(() => this.draw(), 800, true);
    this.registerEvent(this.app.metadataCache.on('changed', redraw));
    this.registerEvent(this.app.vault.on('delete', redraw));
    this.registerEvent(this.app.vault.on('create', redraw));
    this.plugin.onHomeScope = () => this.draw();
    this.draw();
  }
  async onClose() { this.plugin.onHomeScope = null; }
  async draw() {
    const scope = this.plugin.settings.homeScope || '';
    const d = collectHome(this.app, scope, REVIEW_DAYS);
    let queue = 0;
    const qf = this.app.vault.getAbstractFileByPath(AI_QUEUE);
    if (qf instanceof TFile) {
      const sec = (await this.app.vault.cachedRead(qf)).split(/^## /m).find((s) => /^Requests\r?\n/.test(s)) || '';
      queue = sec.split(/\r?\n/).filter((l) => /^\s*- \[ \]\s+\S/.test(l) && !/<\s*example/i.test(l)).length;
    }
    const counts = { inbox: d.inbox.length, decisions: d.decisions.length, ai: d.aiNotes.length + queue };
    const el = this.contentEl;
    el.empty(); el.addClass('sbw');
    const home = el.createDiv({ cls: 'sbw-item sbw-home' });
    this.ico(home, 'home'); home.createSpan({ text: 'Home' });
    home.onclick = (e) => this.go('Home', e);
    el.createDiv({ cls: 'sbw-scope sbt-qm-sub', text: 'Area: ' + (scope ? AREAS[scope].label : 'All') });
    for (const [group, items] of WS_GROUPS) {
      el.createDiv({ cls: 'sbw-group', text: group });
      for (const [label, link, icon, key] of items) {
        const it = el.createDiv({ cls: 'sbw-item' });
        this.ico(it, icon); it.createSpan({ cls: 'sbh-grow', text: label });
        if (key && counts[key]) it.createSpan({ cls: 'sbw-count', text: String(counts[key]) });
        it.onclick = (e) => this.go(link, e);
      }
    }
  }
  ico(parent, name) { const s = parent.createSpan({ cls: 'sbh-ico' }); try { obsidian.setIcon(s, name); } catch (e) { /* old app */ } }
  go(link, e) {
    if (link === '#commands') return new CommandCenter(this.plugin).open();
    this.app.workspace.openLinkText(link, '', !!(e && (e.ctrlKey || e.metaKey)));
  }
}

// ---------------------------------------------------------------- settings
class SbToolsSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const c = this.containerEl; c.empty();
    const s = this.plugin.settings;
    const save = () => { this.plugin.saveData(s); this.plugin.restartReminders(); };
    new Setting(c).setName('Reminders').setDesc('Notify about tasks whose `due` date is near or past').addToggle((t) => t.setValue(s.remind).onChange((v) => { s.remind = v; save(); }));
    new Setting(c).setName('System notification').setDesc('Also show an operating-system notification').addToggle((t) => t.setValue(s.systemNotify).onChange((v) => { s.systemNotify = v; save(); }));
    new Setting(c).setName('Days ahead').setDesc('0 = only due today and overdue').addSlider((sl) => sl.setLimits(0, 7, 1).setValue(s.daysAhead).setDynamicTooltip().onChange((v) => { s.daysAhead = v; save(); }));
    new Setting(c).setName('Reminder area').setDesc('Which area\'s tasks to remind about').addDropdown((d) => {
      d.addOption('', 'All areas');
      for (const [k, a] of Object.entries(AREAS)) d.addOption(k, a.label);
      d.setValue(s.remindScope || '').onChange((v) => { s.remindScope = v; save(); this.plugin.updateStatus(); });
    });
    new Setting(c).setName('Check interval (minutes)').addSlider((sl) => sl.setLimits(5, 120, 5).setValue(s.intervalMin).setDynamicTooltip().onChange((v) => { s.intervalMin = v; save(); }));
  }
}

// ---------------------------------------------------------------- plugin
class SbToolsPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, (await this.loadData()) || {});
    await this.loadVaultConfig();
    this.registerEvent(this.app.vault.on('modify', (f) => { if (f.path === CONFIG_PATH) this.loadVaultConfig(); }));
    this.registerMarkdownCodeBlockProcessor('sb-calendar', (src, el, ctx) => ctx.addChild(new CalendarChild(this, el, parseConfig(src))));
    this.registerMarkdownCodeBlockProcessor('sb-heatmap', (src, el, ctx) => ctx.addChild(new HeatmapChild(this, el, parseConfig(src))));
    this.registerMarkdownCodeBlockProcessor('sb-home', (src, el, ctx) => ctx.addChild(new HomeChild(this, el, parseConfig(src), ctx.sourcePath)));
    this.registerView(VIEW_SHEET, (leaf) => new SheetView(leaf));
    try { this.registerExtensions(['xlsx', 'csv'], VIEW_SHEET); } catch (e) { console.warn('sb-tools: xlsx/csv view already registered', e); }

    this.addRibbonIcon('search', 'Quick menu', () => new QuickMenu(this).open());
    this.registerView(VIEW_WORKSPACE, (leaf) => new WorkspaceView(leaf, this));
    this.addRibbonIcon('layout-dashboard', 'Workspace panel', () => this.openWorkspace());
    this.addRibbonIcon('terminal-square', 'AI commands', () => new CommandCenter(this).open());
    this.addCommand({ id: 'ai-commands', name: 'AI commands (Command Center)', callback: () => new CommandCenter(this).open() });
    this.addCommand({ id: 'open-workspace', name: 'Open the Workspace panel', callback: () => this.openWorkspace() });
    this.addCommand({ id: 'quick-menu', name: 'Quick menu (open · create · run)', callback: () => new QuickMenu(this).open() });
    this.addCommand({ id: 'new-note', name: 'New note (Inbox)', callback: () => this.create('note', '') });
    this.addCommand({ id: 'new-task', name: 'New task', callback: () => this.create('task', '') });
    this.addCommand({ id: 'due-list', name: 'Show upcoming tasks', callback: () => new DueListModal(this.app, this.dueItems(7)).open() });
    this.addCommand({ id: 'check-reminders', name: 'Check reminders now', callback: () => this.checkReminders(true) });
    this.addCommand({ id: 'import-file', name: 'Import file (docx, xlsx, pdf, pptx, csv → note)', callback: () => this.pickAndImport() });
    this.addCommand({ id: 'import-current', name: 'Convert current file to Markdown note', checkCallback: (checking) => {
      const f = this.app.workspace.getActiveFile();
      const ok = f && ['docx', 'xlsx', 'pdf', 'pptx', 'csv'].includes(f.extension) && !isProtected(f.path);
      if (ok && !checking) this.runImport(f.path);
      return !!ok;
    } });
    this.addSettingTab(new SbToolsSettings(this.app, this));
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFile && ['docx', 'xlsx', 'pdf', 'pptx', 'csv'].includes(file.extension) && !isProtected(file.path)) {
        menu.addItem((i) => i.setTitle('Convert to Markdown note').setIcon('file-input').onClick(() => this.runImport(file.path)));
      }
    }));

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('mod-clickable');
    this.statusEl.onclick = () => new DueListModal(this.app, this.dueItems(7)).open();
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.metadataCache.on('resolved', () => this.updateStatus()));
      this.registerEvent(this.app.metadataCache.on('changed', () => this.updateStatus()));
      this.updateStatus();
      setTimeout(() => this.checkReminders(false), 4000);
      this.restartReminders();
    });
  }
  async loadVaultConfig() {
    try {
      if (await this.app.vault.adapter.exists(CONFIG_PATH)) {
        const cfg = JSON.parse(await this.app.vault.adapter.read(CONFIG_PATH));
        PROTECTED_DIRS = (cfg.protected || []).map((d) => String(d).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean);
      }
    } catch (e) { console.error('sb-tools: could not read ' + CONFIG_PATH, e); }
  }

  // ------------------------------------------------ create
  async create(what, title, newTab, area) {
    const act0 = this.app.workspace.getActiveFile();
    area = area || (act0 && areaOf(act0.path)) || 'personal';
    if (!title) {
      const heading = { note: 'New note', task: 'New task', idea: 'New idea' }[what] + ' · ' + AREAS[area].label;
      return new TitleModal(this.app, heading, (t) => this.create(what, t, newTab, area)).open();
    }
    const board = this.app.plugins.plugins['sb-board'];
    if (what !== 'note' && board && board.createCard) {
      let project = '';
      const act = this.app.workspace.getActiveFile();
      if (act && areaOf(act.path) === area) {
        const fm = (this.app.metadataCache.getFileCache(act) || {}).frontmatter || {};
        if (fm.type === 'project' || fm.type === 'research') project = act.basename;
        else if (fm.project) project = linkName(fm.project);
      }
      const f = await board.createCard(what, { title, status: what === 'task' ? 'todo' : 'idea', priority: '', due: '', project, area });
      if (f) await this.app.workspace.getLeaf(newTab ? 'tab' : false).openFile(f);
      return;
    }
    const INBOX = AREAS[area].inbox;
    if (!this.app.vault.getAbstractFileByPath(INBOX)) await this.app.vault.createFolder(INBOX).catch(() => {});
    const base = sanitizeName(title) || 'New note';
    let path = normalizePath(`${INBOX}/${base}.md`), n = 2;
    while (this.app.vault.getAbstractFileByPath(path)) path = normalizePath(`${INBOX}/${base} (${n++}).md`);
    const f = await this.app.vault.create(path, `---\ncreated: ${today()}\n---\n# ${title}\n\n`);
    const leaf = this.app.workspace.getLeaf(newTab ? 'tab' : false);
    await leaf.openFile(f);
  }

  // ------------------------------------------------ AI commands + workspace
  async aiCatalog() {
    if (this._catalog) return this._catalog;
    const out = [];
    for (const [name, label, cat] of AI_COMMANDS) {
      let fm = {};
      for (const p of [`.claude/skills/${name}/SKILL.md`, `skills/${name}/SKILL.md`]) {
        try { fm = Object.assign(frontmatterOf(await this.app.vault.adapter.read(p)), fm); } catch (e) { /* missing */ }
      }
      out.push({ name, label, cat, hint: fm['argument-hint'] || '', desc: shortDesc(fm.description) });
    }
    return (this._catalog = out);
  }
  matchCommands(catalog, query) {
    const q = String(query || '').replace(/^\//, '').trim();
    if (!q) {
      let last = -1;
      return catalog.slice().sort((a, b) => a.cat - b.cat).map((c) => { const h = c.cat !== last; last = c.cat; return Object.assign({}, c, { header: h }); });
    }
    const fz = prepareFuzzySearch(q);
    return catalog.map((c) => ({ c, m: fz(c.label) || fz(c.name) || fz(c.desc) })).filter((x) => x.m)
      .sort((a, b) => b.m.score - a.m.score).map((x) => Object.assign({}, x.c, { header: false }));
  }
  aiContext() {
    const f = this.app.workspace.getActiveFile();
    if (!(f instanceof TFile) || f.extension !== 'md' || f.path.startsWith(SYSTEM) || f.path === 'Home.md' || f.path === 'Board.md') return {};
    const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
    const hub = (fm.type === 'project' || fm.type === 'research') ? f.basename : linkName(fm.project);
    return { note: f.basename, hub };
  }
  async openWorkspace() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_WORKSPACE)[0];
    if (!leaf) { leaf = this.app.workspace.getLeftLeaf(false); await leaf.setViewState({ type: VIEW_WORKSPACE, active: true }); }
    this.app.workspace.revealLeaf(leaf);
  }

  /** New project hub from 99 System/Templates/Project Hub.md (same placeholders /sb-new fills). */
  async createProject(title, area) {
    area = area || 'personal';
    const name = sanitizeName(title);
    if (!name) return;
    const folder = normalizePath(`${PROJECT_ROOT[area]}/${name}`);
    const path = normalizePath(`${folder}/${name}.md`);
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) { new Notice('A project with this name already exists.'); return this.app.workspace.getLeaf(false).openFile(existing); }
    let tpl = '---\ntype: project\nstatus: active\ntopics: []\ncreated: {{date}}\n---\n# {{title}}\n\n## Goal\n\n## Status\n- \n\n## Open questions\n- \n';
    const tf = this.app.vault.getAbstractFileByPath('99 System/Templates/Project Hub.md');
    if (tf instanceof TFile) tpl = await this.app.vault.read(tf);
    const body = tpl.replace(/\{\{date\}\}/g, today()).replace(/\{\{title\}\}/g, name)
      .replace(/FOLDER-PATH/g, folder).replace(/PROJECT-NAME/g, name)
      .replace(/^\*Replace FOLDER-PATH with this hub's folder[^\n]*\n?/m, '*New decision: `/sb-decide` or the `Decision` template.*\n');
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder).catch(() => {});
    const f = await this.app.vault.create(path, body);
    new Notice(`Project created: ${name}. To link it to a map and plan the first tasks, run /sb-plan "${name}" in Claude Code.`, 8000);
    await this.app.workspace.getLeaf(false).openFile(f);
  }

  // ------------------------------------------------ reminders
  dueItems(ahead, scope) {
    if (scope === undefined) scope = this.settings.remindScope || '';
    const t = today(), out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!analysable(f.path, scope)) continue;
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter;
      if (!fm || fm.type !== 'task' || DONE.has(String(fm.status || ''))) continue;
      const due = dateStr(fm.due);
      if (!due) continue;
      const days = daysBetween(t, due);
      if (days !== null && days <= ahead) out.push({ file: f, title: f.basename, due, days, project: (areaOf(f.path) === 'work' ? 'Work · ' : '') + linkName(fm.project) });
    }
    return out.sort((a, b) => a.days - b.days);
  }
  updateStatus() {
    if (!this.statusEl) return;
    const items = this.dueItems(this.settings.daysAhead);
    const over = items.filter((i) => i.days < 0).length, now = items.filter((i) => i.days === 0).length, soon = items.length - over - now;
    const parts = [over && `${over} overdue`, now && `${now} today`, soon && `${soon} upcoming`].filter(Boolean);
    this.statusEl.setText(parts.length ? '⏰ ' + parts.join(' · ') : '');
    this.statusEl.setAttr('title', 'Upcoming tasks (click)');
  }
  restartReminders() {
    if (this.interval) window.clearInterval(this.interval);
    this.interval = null;
    if (!this.settings.remind) return;
    this.interval = window.setInterval(() => this.checkReminders(false), Math.max(5, this.settings.intervalMin) * 60000);
    this.registerInterval(this.interval);
  }
  notifiedKey() { return 'sb-tools-notified'; }
  loadNotified() {
    try { return JSON.parse(this.app.loadLocalStorage ? this.app.loadLocalStorage(this.notifiedKey()) || '{}' : window.localStorage.getItem(this.notifiedKey()) || '{}'); } catch (e) { return {}; }
  }
  saveNotified(v) {
    const s = JSON.stringify(v);
    try { if (this.app.saveLocalStorage) this.app.saveLocalStorage(this.notifiedKey(), s); else window.localStorage.setItem(this.notifiedKey(), s); } catch (e) { /* ignore */ }
  }
  checkReminders(manual) {
    this.updateStatus();
    if (!this.settings.remind && !manual) return;
    const t = today();
    const items = this.dueItems(this.settings.daysAhead);
    const seen = this.loadNotified();
    for (const k of Object.keys(seen)) if (seen[k] !== t) delete seen[k];
    const fresh = manual ? items : items.filter((i) => seen[i.file.path] !== t);
    if (!fresh.length) { if (manual) new Notice('No upcoming or overdue tasks.'); return; }
    const lines = fresh.slice(0, 6).map((i) => `• ${i.title} (${dueText(i.days)})`);
    if (fresh.length > 6) lines.push(`… and ${fresh.length - 6} more`);
    const notice = new Notice('⏰ Task reminder\n' + lines.join('\n'), 15000);
    if (notice.noticeEl) notice.noticeEl.onclick = () => new DueListModal(this.app, items).open();
    if (this.settings.systemNotify && typeof Notification !== 'undefined') {
      try {
        const n = new Notification('Second Brain: task reminder', { body: lines.join('\n') });
        n.onclick = () => { window.focus(); new DueListModal(this.app, items).open(); };
      } catch (e) { /* system notifications not permitted */ }
    }
    for (const i of fresh) seen[i.file.path] = t;
    this.saveNotified(seen);
  }

  // ------------------------------------------------ heatmap helpers
  gitDays(since, scope) {
    return new Promise((resolve) => {
      const base = this.app.vault.adapter && this.app.vault.adapter.basePath;
      if (!base) return resolve({});
      let cp;
      try { cp = require('child_process'); } catch (e) { return resolve({}); }
      const args = ['log', `--since=${since}`, '--date=short', '--format=%ad'];
      if (scope && AREAS[scope]) args.push('--', AREAS[scope].root);
      cp.execFile('git', args, { cwd: base, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve({});
        const out = {};
        for (const d of String(stdout).split(/\r?\n/)) if (d) out[d] = (out[d] || 0) + 1;
        resolve(out);
      });
    });
  }
  openDay(day, scope) {
    const items = collectDated(this.app, { scope }).filter((i) => i.date === day);
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!analysable(f.path, scope)) continue;
      const fm = ((this.app.metadataCache.getFileCache(f) || {}).frontmatter) || {};
      if (dateStr(fm.created) === day || ymd(new Date(f.stat.mtime)) === day) items.push({ date: day, kind: 'note', file: f, title: f.basename });
    }
    const KN = Object.assign({ note: { icon: '📝', label: 'Note' } }, KIND);
    const m = new Modal(this.app);
    m.titleEl.setText(day);
    if (!items.length) m.contentEl.createDiv({ text: 'No tasks or notes for this day (activity may be git commits only).' });
    for (const it of items) {
      const r = m.contentEl.createDiv({ cls: 'sbt-cal-item sbt-' + it.kind, text: `${KN[it.kind].icon} ${it.title}` });
      r.onclick = () => { m.close(); this.app.workspace.getLeaf(false).openFile(it.file); };
    }
    m.open();
  }

  // ------------------------------------------------ import
  pickAndImport() {
    const act = this.app.workspace.getActiveFile();
    const area = (act && areaOf(act.path)) || 'personal';
    const ATTACH = AREAS[area].attach;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.docx,.xlsx,.pdf,.pptx,.csv';
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      if (!this.app.vault.getAbstractFileByPath(ATTACH)) await this.app.vault.createFolder(ATTACH).catch(() => {});
      const name = file.name.replace(/[\\/:*?"<>|#^\[\]]/g, ' ');
      let path = normalizePath(`${ATTACH}/${name}`), n = 2;
      const dot = name.lastIndexOf('.');
      while (this.app.vault.getAbstractFileByPath(path)) path = normalizePath(`${ATTACH}/${name.slice(0, dot)} (${n++})${name.slice(dot)}`);
      await this.app.vault.createBinary(path, await file.arrayBuffer());
      this.runImport(path);
    };
    input.click();
  }
  runImport(path) {
    if (isProtected(path)) return;
    const area = areaOf(path) || 'personal';
    const base = this.app.vault.adapter && this.app.vault.adapter.basePath;
    if (!base) { new Notice('Import works on desktop only.'); return; }
    const cp = require('child_process');
    const notice = new Notice('Importing: ' + path.split('/').pop(), 0);
    const tryRun = (cmds) => {
      if (!cmds.length) { notice.hide(); new Notice('Python not found: import needs Python 3.'); return; }
      const [exe, ...pre] = cmds[0];
      cp.execFile(exe, [...pre, '-X', 'utf8', TOOL, 'import', path, '--json', '--scope', area], { cwd: base, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, async (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') return tryRun(cmds.slice(1));
        notice.hide();
        let res = null;
        try { res = JSON.parse(String(stdout).trim().split(/\r?\n/).pop()); } catch (e) { /* not json */ }
        if (!res || !res.note) { new Notice('Import failed: ' + (String(stderr || stdout || (err && err.message)).trim().slice(-300))); return; }
        new Notice(`Note created: ${res.note}` + (res.warning ? `\n${res.warning}` : ''), 8000);
        const tryOpen = (k) => {
          const f = this.app.vault.getAbstractFileByPath(res.note);
          if (f instanceof TFile) this.app.workspace.getLeaf('tab').openFile(f);
          else if (k < 10) setTimeout(() => tryOpen(k + 1), 300);
        };
        tryOpen(0);
      });
    };
    tryRun([['python'], ['py', '-3'], ['python3']]);
  }
  onunload() { if (this.interval) window.clearInterval(this.interval); }
}

SbToolsPlugin._test = { parseLastSession, prefill, frontmatterOf, shortDesc, AI_COMMANDS, focusRank, rankFocus, nextStep, relTime, shortDate, plainLine, collectHome, isProtected, setProtected: (l) => { PROTECTED_DIRS = l; }, areaOf, parseScope, inScope, AREAS, parseConfig, dateStr, daysBetween, addDays, levels, streaks, parseCsv, parseXlsx, unzip, colIndex, colName, collectDated, activityFromVault, linkName, dueText, sanitizeName };
module.exports = SbToolsPlugin;
