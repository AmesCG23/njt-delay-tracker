// Full dress rehearsal of Code.gs with stand-ins for Google's services.
// Touches no network and no real Sheet.  Run:  node rss-tracker/test/rehearsal.js
const fs = require('fs'), path = require('path'), vm = require('vm'), crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');

// ── Stand-in Google ─────────────────────────────────────────────────────────
let clock = new Date();
class FakeDate extends Date {
  constructor(...a) { if (a.length) super(...a); else super(clock.getTime()); }
}
function et(d, fmt) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'long' }).formatToParts(d).map(x => [x.type, x.value]));
  return fmt === 'EEEE' ? p.weekday : `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
class Tab {
  constructor(name) { this.name = name; this.cells = []; this.rows = 1000; this.cols = 26; this.writes = 0; }
  getLastRow() { return this.cells.length; }
  getLastColumn() { return Math.max(0, ...this.cells.map(r => r.length)); }
  getMaxRows() { return this.rows; }
  getMaxColumns() { return this.cols; }
  insertRowsAfter(_, n) { this.rows += n; }
  insertColumnsAfter(_, n) { this.cols += n; }
  setFrozenRows() {}
  getRange(r, c, nr, nc) {
    assert(nr > 0 && nc > 0 && r + nr - 1 <= this.rows && c + nc - 1 <= this.cols, 'range outside the sheet');
    const tab = this;
    return {
      getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => (tab.cells[r + i - 1] || [])[c + j - 1] ?? '')),
      setValues(v) {
        assert(v.length === nr && v.every(x => x.length === nc), 'wrong shape written');
        tab.writes++;
        v.forEach((row, i) => row.forEach((x, j) => {
          assert(x !== undefined && !Number.isNaN(x), 'undefined or NaN written to ' + tab.name);
          if (typeof x === 'string' && x[0] !== "'") assert(!/^\d{4}-\d\d-\d\d/.test(x), 'Sheets would convert this date');
          (tab.cells[r + i - 1] ??= [])[c + j - 1] = typeof x === 'string' && x[0] === "'" ? x.slice(1) : x;
        }));
        return this;
      },
      setFontWeight() { return this; },
    };
  }
}
const tabs = Object.fromEntries(['Event Log', 'for_web', 'Tweet_log', 'Run Log', 'Alert Log'].map(n => [n, new Tab(n)]));
let feed, bluesky = {}, blueskyDown = false, triggers = [{ getHandlerFunction: () => 'someoneElsesJob' }], fetched = [];
const reply = (code, body) => ({ getResponseCode: () => code, getContentText: () => body });
const unescape = s => s.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function node(xml) {   // just enough XML for an RSS feed
  const kids = s => [...s.matchAll(/<([\w:]+)[^>]*?(?:\/>|>([\s\S]*?)<\/\1>)/g)].map(m => ({
    getName: () => m[1].split(':').pop(), getValue: () => unescape(m[2] || ''), getChildren: () => kids(m[2] || '') }));
  const outside = xml.replace(/<item>[\s\S]*?<\/item>/g, '');
  return {
    getChildren: () => [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => ({ getChildren: () => kids(m[1]) })),
    getChildText: n => (outside.match(new RegExp(`<${n}>(.*?)</${n}>`)) || [])[1] || null,
  };
}
const context = vm.createContext({
  console: { log() {} }, Date: FakeDate,
  SpreadsheetApp: { flush() {}, getActiveSpreadsheet: () => ({
    getSheetByName: n => tabs[n] || null, getSheets: () => Object.values(tabs), insertSheet: n => (tabs[n] = new Tab(n)) }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  Utilities: { formatDate: (d, tz, f) => et(d, f), DigestAlgorithm: {}, Charset: {},
    computeDigest: (_, s) => [...crypto.createHash('md5').update(s).digest()].map(b => b > 127 ? b - 256 : b) },
  UrlFetchApp: { fetch(url) {
    fetched.push(url);
    if (url.includes('njtransit.com')) return feed();
    if (blueskyDown) return reply(500, '');
    const who = decodeURIComponent(url.match(/actor=([^&]+)/)[1]).replace('.bsky.social', '');
    return reply(200, JSON.stringify({ feed: (bluesky[who] || []).map(([createdAt, text]) => ({ post: { record: { createdAt, text } } })) }));
  } },
  XmlService: { parse(x) { if (!/^<\?xml|^<rss/.test(x)) throw new Error('not XML');
    return { getRootElement: () => ({ getChild: () => node(x.match(/<channel>([\s\S]*)<\/channel>/)[1]) }) }; } },
  ScriptApp: { getProjectTriggers: () => triggers.slice(), deleteTrigger: t => (triggers = triggers.filter(x => x !== t)),
    newTrigger(fn) { const b = new Proxy({}, { get: (_, k) => k === 'create' ? () => triggers.push({ getHandlerFunction: () => fn }) : () => b }); return b; } },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8') +
  ';this.t = { collect, writeResults, startTracker, stopTracker, getTab_, readAlert_, isWorkday_, feedTime_, LINES, HEADERS, federalHolidays_, DOLLARS_PER_HOUR, PENN_RIDERS_PER_HOUR };', context);
const t = context.t;
const table = name => { const [h, ...rows] = tabs[name].cells; return rows.map(r => Object.fromEntries(h.map((k, i) => [k, r[i]]))); };

// ── 1. Reading alerts ───────────────────────────────────────────────────────
const cases = [
  ['NJCL train #7233, the 11:34 AM arrival into Long Branch, is up to 20 minutes late.', 'train_delay', '7233', 'North Jersey Coast', 20],
  ['MOBO train #1171, the 7:37 PM arrival into MSU, is up to 1 hour and 40 minutes late due to a power issue.', 'train_delay', '1171', 'Montclair-Boonton', 100],
  ['NEC train #3949, the 5:03 PM from PSNY, is canceled due to mechanical issues. Please take train #3951.', 'train_cancel', '3949', 'Northeast Corridor', 60],
  ['MBPJ train #61, the 8:42 PM arrival into Port Jervis, is up to 15 minutes late due to congestion from train #1171.', 'train_delay', '61', 'Main/Bergen County', 15],
  ['M and E train #404, the 7:04 AM arrival into Hoboken, is up to 15 minute4s late due to accommodating customers from cancelled train #402.', 'train_delay', '404', 'Morris & Essex', 15],
  ['MOBO train #1074, the 8:24 AM departure, will be accommodating customers from cancelled train #808 today.', 'other', '1074', 'Montclair-Boonton', null],
  ['NJ Transit Rail: 2. of 3. is cancelled in PSNY due to equipment availability. Please take train #3735.', 'train_cancel', '', 'Unknown', 60],
  ['Due to earlier Amtrak signal issues, NJ TRANSIT rail service is subject to up to 20-minute delays into and out of Penn Station New York.', 'penn_delay', '', 'System-Wide (Penn Station)', 20],
  ['Amtrak train #A172 to Boston is up to 11 minutes late.', 'amtrak', '', 'Unknown', null],
  ['River Line: the 7:43 AM departure from WEC to Trenton, is cancelled due to equipment availability.', 'other', '', 'Unknown', null],
  ['Morris & Essex service is suspended in both directions due to downed wires.', 'line_suspended', '', 'Morris & Essex', 60],
  ['NJ TRANSIT Midtown Direct eastbound service is being diverted into Hoboken Terminal.', 'hoboken_diversion', '', 'System-Wide (Hoboken Diversion)', 60],
  ['Raritan Valley Line rail service has resumed and is subject to up to 30-minute delays.', 'line_delay', '', 'Raritan Valley', 30],
  ['Morris & Essex Line rail service is operating on or close to schedule.', 'other', '', 'Morris & Essex', null],
  ['The elevator at Metropark Station is out of service.', 'facility', '', 'Unknown', null],
  ['Weekend track work: service is suspended between Penn Station New York and Newark.', 'planned', '', 'Unknown', null],
];
for (const [text, kind, train, line, minutes] of cases)
  assert.deepStrictEqual({ ...t.readAlert_(text) }, { kind, train, line, minutes }, text);

assert.strictEqual(t.feedTime_('Dec 24, 2026 05:40:03 PM'), '2026-12-24 17:40:03');
assert.strictEqual(t.feedTime_('Jul 01, 2026 12:05:00 AM'), '2026-07-01 00:05:00');
assert.strictEqual(t.feedTime_('Fri, 25 Dec 2026 09:22:37 -0500'), '2026-12-25 09:22:37');
assert.strictEqual(t.feedTime_('2026-12-25 09:22'), '', 'no zone, no trust');

// ── 2. Same costs and same holidays as the original tracker ─────────────────
const py = JSON.parse(execFileSync('python3', ['-c', `
import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', '..', 'src'))})
from calculator import *; from federal_holidays import federal_holiday_name; from datetime import date, timedelta
print(json.dumps({"r": RIDERS_PER_TRAIN, "t": TRAINS_PER_HOUR_PEAK, "v": VTTS_RATE, "p": PENN_STATION_RIDERS_PER_HOUR,
 "h": [str(d) for d in (date(2026,1,1)+timedelta(n) for n in range(4000)) if d.weekday()<5 and not federal_holiday_name(d)]}))`]));
assert.deepStrictEqual(Object.fromEntries(Object.entries(t.LINES).map(([k, v]) => [k, v.riders])), py.r);
assert.deepStrictEqual(Object.fromEntries(Object.entries(t.LINES).map(([k, v]) => [k, v.perHour])), py.t);
assert.strictEqual(t.DOLLARS_PER_HOUR, py.v); assert.strictEqual(t.PENN_RIDERS_PER_HOUR, py.p);
const workdays = new Set(py.h);
for (let n = 0; n < 4000; n++) { const d = new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
  assert.strictEqual(t.isWorkday_(d), workdays.has(d), d); }

// ── 3. A whole Monday, checked every 5 minutes ──────────────────────────────
const at = hm => new Date(`2026-12-28T${hm}:00-05:00`);
const late = (n, m) => `NEC train #${n}, the 8:01 AM arrival into PSNY, is up to ${m} minutes late due to congestion.`;
const board = [   // [on the board from, until, guid, text, advisoryAlert]
  ['00:00', '23:59', 'e1', 'The elevator at Metropark Station is out of service.', 1],
  ['07:00', '07:30', 'a1', late(3820, 20), 0],
  ['07:30', '09:00', 'a1', late(3820, 45), 0],            // the same alert, updated
  ['08:00', '10:00', 'a2', 'RVL train #5902, the 9:09 AM arrival into Newark Penn Station, is cancelled due to crew availability. Please take train #5904.', 0],
  ['08:10', '09:00', 'a3', 'NEC train #3999, the 9:00 AM arrival into PSNY, is up to 5 minutes late.', 0],     // too short to count
  ['12:00', '13:00', 'a4', late(3850, 30), 0],            // not rush hour
  ['17:00', '18:00', 'a5', '=NJCL train #3267, the 7:06 PM arrival into Long Branch, is up to 30 minutes late.', 0],  // "=": not a formula, thank you
  ['17:00', '18:00', 'a6', 'Amtrak train #A172 to Boston is up to 60 minutes late.', 0],
];
// As the real feed writes it: Eastern time, without saying so.
const stamp = hm => `Dec 28, 2026 ${String((+hm.slice(0, 2) + 11) % 12 + 1).padStart(2, '0')}${hm.slice(2)}:00 ${hm < '12' ? 'AM' : 'PM'}`;
let down = false;
feed = () => down ? reply(503, 'nope') : reply(200, `<?xml version="1.0"?><rss><channel><title>x</title><pubDate>now</pubDate>` +
  board.filter(([a, b]) => at(a) <= clock && clock < at(b)).map(([a, , g, d, f]) =>
    `<item><title>${stamp(a)}</title><description><![CDATA[<p>${d}</p>]]></description><guid>${g}</guid><pubDate>${stamp(a)}</pubDate><advisoryAlert>${f}</advisoryAlert><bnb>1</bnb></item>`).join('') + '</channel></rss>');
bluesky = { 'njtransit--nec': [['2026-12-28T12:05:00Z', late(3820, 20)], ['2026-12-28T13:00:00Z', late(3777, 15)], ['2026-12-28T21:00:00Z', 'The elevator is back.'], ['2026-12-27T13:00:00Z', late(3000, 15)],
  ['2026-12-29T13:00:00Z', 'The elevator is out.'], ['2026-12-29T21:00:00Z', 'The elevator is back.']] };

clock = at('00:02'); t.startTracker();
const past = table('RSS Results');   // the ten weekdays before, Christmas excepted
assert.deepStrictEqual([past.length, past[0]['Report Date'], past[9]['Report Date']], [10, '2026-12-11', '2026-12-24']);
assert(past.every(d => d['Data Quality'] === 'RSS: NO DATA; Bluesky: NO DATA (all accounts silent)' && d['Total Cost'] === ''), 'silence is not $0');
tabs['RSS Results'].cells.splice(1);  // clear the table for the main event
assert.deepStrictEqual(triggers.map(x => x.getHandlerFunction()).sort(), ['collect', 'someoneElsesJob', 'writeResults']);
for (clock = at('00:07'); clock < at('20:40'); clock = new Date(+clock + 300000)) { down = clock >= at('16:00') && clock < at('16:12'); t.collect(); }
t.writeResults(); assert.strictEqual(table('RSS Results').length, 0, 'no result before the day is over');
clock = at('21:30'); t.collect(); t.writeResults(); t.writeResults();   // twice: must not double up
assert.strictEqual(table('RSS Results').length, 1);
const day = table('RSS Results')[0];
assert.deepStrictEqual(table('RSS Events').map(e => [e.Window, e.Line, e['Train #'], e['Delay Minutes'], e['Dollar Estimate'], e.Source]), [
  ['Morning', 'Northeast Corridor', '3820', 45, 26400, 'Both'], ['Morning', 'Raritan Valley', '5902', 60, 19800, 'RSS'],
  ['Evening', 'North Jersey Coast', '3267', 30, 4400, 'RSS'], ['Morning', 'Northeast Corridor', '3777', 15, 8800, 'Bluesky']]);
assert.strictEqual(day['Total Cost'], 59400); assert.strictEqual(day['Morning Cost'], 55000); assert.strictEqual(day['Person-Hours'], 1350);
assert.strictEqual(day['Cost Using RSS Alone'], 50600); assert.strictEqual(day['Cost Using Bluesky Alone'], 20533);
assert.strictEqual(day['Data Quality'], 'RSS: good; Bluesky: good'); assert.strictEqual(day['Failed Checks'], 2);
assert.deepStrictEqual([day['Morning Checks (of 66)'], day['Evening Checks (of 66)']], [66, 64]);
assert.deepStrictEqual([day['Trains in Both RSS and Bluesky'], day['Only-in-RSS Train Numbers'], day['Only-on-Bluesky Train Numbers']], [1, '3267, 5902', '3777']);
assert.strictEqual(table('RSS Alerts').filter(a => a.guid === 'a1').length, 2, 'updated wording gets its own row');
assert.strictEqual(table('RSS Alerts').filter(a => a.guid === 'e1').length, 1, 'unchanged alert does not');
assert.strictEqual(table('RSS Alerts').find(a => a.guid === 'e1').last_seen.slice(11, 16), '21:30');

// ── 4. A dead feed looks dead, not quiet ────────────────────────────────────
down = true;
const aDay = n => hm => new Date(+at(hm) + n * 864e5);
const deadDay = n => { for (clock = aDay(n)('05:00'); clock < aDay(n)('21:00'); clock = new Date(+clock + 300000)) t.collect(); t.writeResults(); return table('RSS Results').at(-1); };
let dead = deadDay(1);
assert.strictEqual(dead['Data Quality'], 'RSS: NO DATA; Bluesky: good');
assert.strictEqual(dead['Cost Using RSS Alone'], '', 'blank, not $0'); assert.strictEqual(dead['Total Cost'], 0);
blueskyDown = true; deadDay(2);
assert.strictEqual(table('RSS Results').length, 2, 'Bluesky down: wait a day before giving up');
clock = aDay(3)('21:30'); t.writeResults(); dead = table('RSS Results').at(-1);
assert(/^RSS: NO DATA; Bluesky: NO DATA/.test(dead['Data Quality'])); assert.strictEqual(dead['Total Cost'], '', 'both down: blank');
assert.throws(() => t.startTracker(), /HTTP 503/);

// ── 5. The original tracker is untouched ────────────────────────────────────
for (const n of ['Event Log', 'for_web', 'Tweet_log', 'Run Log', 'Alert Log']) {
  assert.strictEqual(tabs[n].writes, 0); assert.throws(() => t.getTab_(n), /Refusing/); }
assert.strictEqual(Object.keys(tabs).length, 9);
assert(fetched.every(u => /^https:\/\/(www\.njtransit\.com\/rss|public\.api\.bsky\.app\/xrpc\/app\.bsky\.feed\.getAuthorFeed)/.test(u)));
t.stopTracker(); assert.deepStrictEqual(triggers.map(x => x.getHandlerFunction()), ['someoneElsesJob']);
console.log('All rehearsal checks passed.');
