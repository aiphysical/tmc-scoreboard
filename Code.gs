/**
 * T.M.C. 운수 좋은 날 - 실시간 공동 점수 입력 웹앱 (Google Apps Script)
 *
 * - 여러 선생님이 동시에 입력해도 칸 단위로 저장되므로 서로 덮어쓰지 않습니다.
 * - 학교명/날짜/팀 수는 [설정] 화면에서 바꿉니다.
 * - 데이터는 이 스프레드시트의 'TMC_팀점수', 'TMC_설정' 시트에 저장됩니다.
 *   (기존 시트들은 전혀 건드리지 않습니다.)
 */

var TEAM_SHEET = 'TMC_팀점수';
var SET_SHEET = 'TMC_설정';
var FIELDS = ['r1', 'r2', 'r3', 'r4', 'chairs', 'ttakji', 'loan'];
var HEAD = ['팀', '1라운드', '2라운드', '3라운드', '4라운드(문제점수)', '의자 개수', '최종 딱지', '대출 딱지',
            '의자 점수(자동)', '총점(자동)', '순위(자동)', '마지막 수정'];
var MAX_TEAMS = 40;
var SET_KEYS = [
  ['year', '연도'], ['school', '학교명'], ['date', '날짜(YYYY-MM-DD)'], ['title', '대회명'],
  ['subtitle', '부제'], ['teamCount', '팀 수'], ['chairMul', '의자 배점'],
  ['chairBase', '의자 기준값(빈칸=팀수+1)'], ['ttakjiMul', '딱지 배점']
];
var DEFAULTS = {
  year: '2026', school: '계산고등학교', date: '', title: 'T.M.C. 운수 좋은 날',
  subtitle: '운동하며 수학하기 좋은 날', teamCount: 10, chairMul: 3, chairBase: '', ttakjiMul: 2
};
var CACHE_SEC = 21600;

/* ---------------- 웹앱 진입점 ---------------- */

/*
 * GitHub Pages 등 외부 화면에서 쓰는 JSON API
 *   GET  ?action=getState&since=버전
 *   POST (본문: {"action":"setField","args":[3,"r1",40]})  ※ Content-Type: text/plain
 * 주소에 action이 없으면 예전처럼 이 프로젝트 안의 화면(Index.html)을 보여줍니다.
 */
var API_ACTIONS = {
  getState: function (a) { return getState(a[0]); },
  setField: function (a) { return setField(a[0], a[1], a[2]); },
  setFields: function (a) { return setFields(a[0]); },
  saveSettings: function (a) { return saveSettings(a[0] || {}, a[1]); },
  archiveResults: function (a) { return archiveResults(a[0]); },
  resetScores: function (a) { return resetScores(a[0], a[1]); },
  changeTeamCount: function (a) { return changeTeamCount(a[0], a[1]); },
  checkAdmin: function (a) { return checkAdmin(a[0]); }
};

function api_(action, args) {
  var out;
  try {
    if (!API_ACTIONS.hasOwnProperty(action)) throw new Error('알 수 없는 요청입니다: ' + action);
    out = { ok: true, data: API_ACTIONS[action](args || []) };
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (x) { body = {}; }
  return api_(body.action, body.args);
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action) return api_(p.action, p.action === 'getState' ? [p.since] : []);
  var html;
  try {
    html = HtmlService.createHtmlOutputFromFile('Index');
  } catch (err) {
    // Index.html 없이 서버만 설치한 경우: GitHub 화면으로 안내
    html = HtmlService.createHtmlOutput(
      '<p style="font:16px sans-serif;padding:24px">T.M.C. 점수판 서버가 작동 중입니다.<br>' +
      '<a href="' + PAGE_URL + '" target="_top">점수판 열기 → ' + PAGE_URL + '</a></p>');
  }
  return html.setTitle('T.M.C. 점수판')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
var PAGE_URL = 'https://aiphysical.github.io/tmc-scoreboard/';

/** 처음 한 번 편집기에서 실행해 시트를 만들고 권한을 승인합니다. */
function setup() {
  ensureSheets_();
  showTeamRows_(readSettings_().teamCount);
  invalidate_();
  publish_();
  return '준비 완료';
}

/* ---------------- 클라이언트가 호출하는 함수 ---------------- */

var REFRESH_MS = 15000; // 이 시간마다 시트를 다시 읽어 화면을 시트와 맞춥니다(자가 복구)

function getState(sinceVer) {
  var cache = CacheService.getScriptCache();
  var got = cache.getAll(['ver', 'state', 'pubAt']);
  var ver = got.ver, json = got.state, pubAt = Number(got.pubAt || 0);
  var reply = function (v, j) {
    if (sinceVer && String(sinceVer) === String(v)) return { same: true, ver: Number(v) };
    return typeof j === 'string' ? JSON.parse(j) : j;
  };
  if (ver && json && Date.now() - pubAt < REFRESH_MS) return reply(ver, json);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(3000)) {
    if (ver && json) return reply(ver, json);   // 다른 저장이 진행 중이면 기존 상태로 응답
    lock.waitLock(20000);
  }
  try {
    // 잠금을 기다리는 동안 다른 요청이 이미 새로 고쳤으면 그 결과를 그대로 씁니다.
    got = cache.getAll(['ver', 'state', 'pubAt']);
    if (got.ver && got.state && Date.now() - Number(got.pubAt || 0) < REFRESH_MS) return reply(got.ver, got.state);
    cache.remove('settings');   // 시트에서 직접 고친 설정도 반영
    var st = publish_();
  } finally { lock.releaseLock(); }
  return reply(st.ver, st);
}

function setField(team, field, value) {
  return setFields([[team, field, value]]);
}

/** 여러 칸을 한 번에 저장합니다. items: [[팀, 항목, 값], ...] */
function setFields(items) {
  if (!items || !items.length) return getState();
  if (items.length > 400) throw new Error('한 번에 저장할 수 있는 칸이 너무 많습니다.');
  var cells = items.map(function (it) {
    var team = Number(it[0]), field = it[1];
    if (FIELDS.indexOf(field) < 0) throw new Error('알 수 없는 항목입니다.');
    if (!(team >= 1 && team <= MAX_TEAMS)) throw new Error('팀 번호가 올바르지 않습니다.');
    return [team + 1, FIELDS.indexOf(field) + 2, cleanNum_(it[2])];
  });
  var lock = LockService.getScriptLock();
  lock.waitLock(28000);
  try {
    var vals = readBlock_();
    var sh = ensureSheets_().team;
    var now = new Date();
    var rows = {};
    // 바뀐 칸만 씁니다. 다른 선생님이 동시에 저장한 칸은 절대 덮어쓰지 않습니다.
    cells.forEach(function (c) {
      sh.getRange(c[0], c[1]).setValue(c[2]);
      vals[c[0] - 2][c[1] - 1] = c[2];
      rows[c[0]] = true;
    });
    Object.keys(rows).forEach(function (r) {
      sh.getRange(Number(r), HEAD.length).setValue(now);
      vals[Number(r) - 2][HEAD.length - 1] = now;
    });
    return publish_(vals, true);
  } finally { lock.releaseLock(); }
}

function saveSettings(obj, pin) {
  checkPin_(pin);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var s = readSettings_();
    SET_KEYS.forEach(function (k) {
      if (obj[k[0]] !== undefined) s[k[0]] = String(obj[k[0]]).trim();
    });
    var tc = Math.round(Number(s.teamCount));
    if (!(tc >= 1 && tc <= MAX_TEAMS)) throw new Error('팀 수는 1~' + MAX_TEAMS + ' 사이여야 합니다.');
    s.teamCount = tc;
    ['chairMul', 'ttakjiMul'].forEach(function (k) {
      if (s[k] === '' || isNaN(Number(s[k]))) throw new Error('배점은 숫자로 입력해 주세요.');
    });
    if (s.chairBase !== '' && isNaN(Number(s.chairBase))) throw new Error('의자 기준값은 숫자이거나 빈칸이어야 합니다.');
    writeSettings_(s);
    if (obj.newPin !== undefined && obj.newPin !== null && String(obj.newPin) !== '') {
      PropertiesService.getScriptProperties().setProperty('adminPin', String(obj.newPin));
    }
    if (obj.clearPin) PropertiesService.getScriptProperties().deleteProperty('adminPin');
    CacheService.getScriptCache().remove('meta');
    showTeamRows_(tc);
    return publish_();
  } finally { lock.releaseLock(); }
}

/** 팀 수를 delta만큼 늘리거나 줄입니다(동시에 눌러도 정확히 반영). */
function changeTeamCount(delta, pin) {
  checkPin_(pin);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var s = readSettings_();
    var tc = Number(s.teamCount) + Math.round(Number(delta) || 0);
    if (!(tc >= 1 && tc <= MAX_TEAMS)) throw new Error('팀 수는 1~' + MAX_TEAMS + ' 사이여야 합니다.');
    s.teamCount = tc;
    writeSettings_(s);
    showTeamRows_(tc);
    return publish_();
  } finally { lock.releaseLock(); }
}

/** 현재 결과를 '기록_학교명_날짜' 시트로 남깁니다. */
function archiveResults(pin) {
  checkPin_(pin);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var name = archive_();
    var st = publish_();
    st.message = "'" + name + "' 시트에 결과를 저장했습니다.";
    return st;
  } finally { lock.releaseLock(); }
}

/** 점수를 모두 지우고 새 대회를 시작합니다(기록 저장 옵션). */
function resetScores(pin, archiveFirst) {
  checkPin_(pin);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var msg = '모든 점수를 지웠습니다.';
    if (archiveFirst) msg = "'" + archive_() + "' 시트에 기록을 남기고 " + msg;
    var sh = ensureSheets_().team;
    sh.getRange(2, 2, MAX_TEAMS, HEAD.length - 1).clearContent();
    var st = publish_();
    st.message = msg;
    return st;
  } finally { lock.releaseLock(); }
}

function checkAdmin(pin) {
  checkPin_(pin);
  return true;
}

/* ---------------- 내부 함수 ---------------- */

function ss_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss) return ss;
  var id = PropertiesService.getScriptProperties().getProperty('sheetId');
  if (!id) throw new Error('스프레드시트에 연결되지 않았습니다. 시트의 [확장 프로그램 > Apps Script]에서 만들어 주세요.');
  return SpreadsheetApp.openById(id);
}

var SHEETS_ = null;
function ensureSheets_() {
  if (SHEETS_) return SHEETS_;
  var ss = ss_();
  var team = ss.getSheetByName(TEAM_SHEET);
  if (!team) {
    team = ss.insertSheet(TEAM_SHEET, 0);
    team.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold').setBackground('#1d3b6f').setFontColor('#ffffff');
    var nums = [];
    for (var i = 1; i <= MAX_TEAMS; i++) nums.push([i + '팀']);
    team.getRange(2, 1, MAX_TEAMS, 1).setValues(nums).setFontWeight('bold');
    team.getRange(2, HEAD.length, MAX_TEAMS, 1).setNumberFormat('MM/dd HH:mm:ss');
    team.setFrozenRows(1);
    team.setColumnWidths(1, HEAD.length, 110);
    team.getRange(2, 9, MAX_TEAMS, 3).setBackground('#eef2f8');
  }
  var set = ss.getSheetByName(SET_SHEET);
  if (!set) {
    set = ss.insertSheet(SET_SHEET, 1);
    var rows = [['항목', '값', '설명']];
    SET_KEYS.forEach(function (k) {
      var v = DEFAULTS[k[0]];
      if (k[0] === 'date') v = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
      rows.push([k[0], v, k[1]]);
    });
    set.getRange(2, 2, rows.length - 1, 1).setNumberFormat('@');
    set.getRange(1, 1, rows.length, 3).setValues(rows.map(function (r) { return [r[0], String(r[1]), r[2]]; }));
    set.getRange(1, 1, 1, 3).setFontWeight('bold');
    set.setColumnWidth(2, 220);
    set.setColumnWidth(3, 220);
  }
  SHEETS_ = { team: team, set: set };
  return SHEETS_;
}

function readSettings_() {
  var cached = CacheService.getScriptCache().get('settings');
  if (cached) return JSON.parse(cached);
  var sh = ensureSheets_().set;
  var vals = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 2).getDisplayValues();
  var s = {};
  Object.keys(DEFAULTS).forEach(function (k) { s[k] = DEFAULTS[k]; });
  vals.forEach(function (r) { if (r[0] && s.hasOwnProperty(r[0])) s[r[0]] = r[1]; });
  s.teamCount = Math.min(MAX_TEAMS, Math.max(1, Math.round(Number(s.teamCount)) || 10));
  CacheService.getScriptCache().put('settings', JSON.stringify(s), CACHE_SEC);
  return s;
}

function writeSettings_(s) {
  var sh = ensureSheets_().set;
  var rows = [['항목', '값', '설명']];
  SET_KEYS.forEach(function (k) { rows.push([k[0], String(s[k[0]]), k[1]]); });
  sh.getRange(2, 2, rows.length - 1, 1).setNumberFormat('@');
  sh.getRange(1, 1, rows.length, 3).setValues(rows);
  CacheService.getScriptCache().put('settings', JSON.stringify(s), CACHE_SEC);
}

function readBlock_() {
  return ensureSheets_().team.getRange(2, 1, MAX_TEAMS, HEAD.length).getValues();
}

function readTeams_() { return teamsFrom_(readBlock_()); }

function teamsFrom_(vals) {
  return vals.map(function (r, i) {
    var t = { no: i + 1 };
    FIELDS.forEach(function (f, j) { t[f] = (r[j + 1] === '' || r[j + 1] === null) ? '' : Number(r[j + 1]); });
    var d = r[HEAD.length - 1];
    t.at = d instanceof Date ? d.getTime() : '';
    return t;
  });
}

function num_(v) { var n = Number(v); return (v === '' || v === null || isNaN(n)) ? 0 : n; }

function cleanNum_(value) {
  if (value === null || value === undefined) return '';
  var s = String(value).trim().replace(/,/g, '');
  if (s === '') return '';
  var n = Number(s);
  if (isNaN(n)) throw new Error('숫자만 입력할 수 있습니다: ' + value);
  return n;
}

/** 클라이언트(Index.html)의 compute()와 같은 계산식입니다. */
function compute_(s, teams) {
  var n = Number(s.teamCount);
  var list = teams.slice(0, n);
  var base = (s.chairBase === '' || s.chairBase === null || s.chairBase === undefined) ? n + 1 : Number(s.chairBase);
  var chairs = list.map(function (t) { return num_(t.chairs); });
  var res = list.map(function (t, i) {
    var c = chairs[i], cs = '', cr = '';
    if (c > 0) {
      cr = 1 + chairs.filter(function (x) { return x > c; }).length;
      cs = num_(s.chairMul) * (base - cr);
    }
    var has = FIELDS.some(function (f) { return t[f] !== '' && t[f] !== null && t[f] !== undefined; });
    var total = num_(t.r1) + num_(t.r2) + num_(t.r3) + num_(t.r4) + num_(cs) +
                num_(s.ttakjiMul) * (num_(t.ttakji) - num_(t.loan));
    return { chairRank: cr, chairScore: cs, total: total, has: has };
  });
  res.forEach(function (r) {
    r.rank = r.has ? 1 + res.filter(function (o) { return o.has && o.total > r.total; }).length : '';
  });
  return res;
}

/**
 * 계산 결과를 시트에 반영하고 모든 화면이 읽어 갈 상태를 캐시에 올립니다.
 * vals: 이미 읽어 둔 팀 표(A~L열). dirty: 점수 칸을 방금 썼으면 true → 잠금을 풀기 전에 시트에 확정합니다.
 */
function publish_(vals, dirty) {
  var s = readSettings_();
  if (!vals) vals = readBlock_();
  var teams = teamsFrom_(vals);
  var calc = compute_(s, teams);
  var changed = false;
  for (var i = 0; i < MAX_TEAMS; i++) {
    var c = calc[i];
    var out = c ? [c.chairScore, c.has ? c.total : '', c.rank] : ['', '', ''];
    for (var j = 0; j < 3; j++) {
      if (String(vals[i][8 + j]) !== String(out[j])) { vals[i][8 + j] = out[j]; changed = true; }
    }
  }
  var sh = ensureSheets_().team;
  if (changed) sh.getRange(2, 9, MAX_TEAMS, 3).setValues(vals.map(function (r) { return r.slice(8, 11); }));
  // 잠금을 풀기 전에 시트에 확실히 기록 → 다음 저장이 항상 최신 값을 읽음(동시 입력 시 덮어쓰기 방지)
  if (dirty || changed) SpreadsheetApp.flush();
  var cache = CacheService.getScriptCache();
  var meta = cache.get('meta');
  if (meta) meta = JSON.parse(meta);
  else {
    meta = {
      pinSet: !!PropertiesService.getScriptProperties().getProperty('adminPin'),
      appUrl: ScriptApp.getService().getUrl() || '',
      sheetUrl: ss_().getUrl()
    };
    cache.put('meta', JSON.stringify(meta), CACHE_SEC);
  }
  var body = { settings: s, teams: teams.slice(0, s.teamCount),
               pinSet: meta.pinSet, appUrl: meta.appUrl, sheetUrl: meta.sheetUrl };
  var sig = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(body), Utilities.Charset.UTF_8));
  var prev = cache.getAll(['sig', 'ver']);
  var ver = (prev.sig === sig && prev.ver) ? Number(prev.ver) : Date.now();   // 내용이 같으면 버전 유지
  body.ver = ver;
  cache.putAll({ ver: String(ver), state: JSON.stringify(body), sig: sig, pubAt: String(Date.now()) }, CACHE_SEC);
  return body;
}

/** 시트에서 사용하지 않는 팀 행을 숨깁니다(데이터는 보존). */
function showTeamRows_(n) {
  var sh = ensureSheets_().team;
  sh.showRows(2, MAX_TEAMS);
  if (n < MAX_TEAMS) sh.hideRows(n + 2, MAX_TEAMS - n);
}

function invalidate_() {
  CacheService.getScriptCache().removeAll(['ver', 'state', 'settings', 'meta', 'sig', 'pubAt']);
}

function checkPin_(pin) {
  var stored = PropertiesService.getScriptProperties().getProperty('adminPin');
  if (stored && String(pin || '') !== stored) throw new Error('관리자 PIN이 올바르지 않습니다.');
}

function archive_() {
  var s = readSettings_();
  var teams = readTeams_().slice(0, s.teamCount);
  var calc = compute_(s, teams);
  var ss = ss_();
  var base = ('기록_' + s.school + '_' + s.date).replace(/[\[\]\*\?\/\\:]/g, ' ').slice(0, 90);
  var name = base, k = 2;
  while (ss.getSheetByName(name)) name = base + '(' + (k++) + ')';
  var sh = ss.insertSheet(name);
  var rows = [[s.year + ' ' + s.school + ' ' + s.title, '', '', '', '', '', '', '', '', '', ''],
              ['(' + s.subtitle + ') - ' + s.date, '', '', '', '', '', '', '', '', '', ''],
              HEAD.slice(0, 11)];
  teams.forEach(function (t, i) {
    var c = calc[i];
    rows.push([t.no + '팀', t.r1, t.r2, t.r3, t.r4, t.chairs, t.ttakji, t.loan, c.chairScore, c.has ? c.total : '', c.rank]);
  });
  sh.getRange(1, 1, rows.length, 11).setValues(rows);
  sh.getRange(1, 1).setFontSize(14).setFontWeight('bold');
  sh.getRange(3, 1, 1, 11).setFontWeight('bold').setBackground('#1d3b6f').setFontColor('#ffffff');
  sh.setFrozenRows(3);
  return name;
}
