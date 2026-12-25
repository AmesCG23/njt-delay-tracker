/**
 * NJT RSS Tracker: a parallel tracker that keeps its results to itself.
 * It listens to two sources and counts each delayed train once:
 *   1. NJ Transit's own rail alerts feed (RSS), checked every 5 minutes;
 *   2. NJ Transit's per-line Bluesky accounts, read once each evening.
 *
 * Lives in the "NJT Delay Tracker" Google Sheet (Extensions > Apps Script).
 * It posts nothing, changes no web page, and writes ONLY to four tabs whose
 * names start with "RSS ". The original tracker's tabs are off limits, and
 * getTab_() below refuses to open them.
 *
 *   RSS Results    one row per weekday: the answer
 *   RSS Events     one row per delay that was counted, with its cost
 *   RSS Alerts     every alert the feed showed us, word for word
 *   RSS Heartbeat  one row per check of the feed, including failed checks
 *
 * The RSS feed is a board of what is active NOW, not an archive. If nobody is
 * looking when an alert goes by, it is gone. Hence: look every 5 minutes,
 * and write down every look, so that a dead feed can never again pass
 * itself off as a quiet day.
 *
 * To start: choose startTracker in the toolbar and click Run.
 * To stop:  choose stopTracker and click Run. Nothing saved is deleted.
 *
 * The next line limits this script's Google permission to this one Sheet.
 * @OnlyCurrentDoc
 */

// ── Settings ────────────────────────────────────────────────────────────────

const FEED_URL = 'https://www.njtransit.com/rss/RailAdvisories_feed.xml';
const TZ = 'America/New_York';

// Same rush hours as the original tracker (Eastern time).
const WINDOWS = [
  { name: 'Morning', start: '05:00', end: '10:30' },
  { name: 'Evening', start: '15:00', end: '20:30' },
];
const DAY_IS_OVER = '20:45';     // no daily total is written before this
const CHECK_EVERY_MIN = 5;
const FILL_IN_DAYS = 10;         // past weekdays to fill in when first started
const MIN_DELAY = 10;            // minutes; shorter delays are not counted

// Cost assumptions, copied from src/calculator.py so the two trackers can be
// compared. If one changes, change the other. (The tests check they match.)
const DOLLARS_PER_HOUR = 44;
const ASSUMED_MINUTES = 60;      // cancellations, suspensions, diversions
const PENN_RIDERS_PER_HOUR = 9600;
const LINES = {                  // peak riders per train, peak trains per hour
  'Northeast Corridor': { riders: 800, perHour: 8 },
  'North Jersey Coast': { riders: 200, perHour: 4 },
  'Morris & Essex':     { riders: 400, perHour: 5 },
  'Montclair-Boonton':  { riders: 350, perHour: 3 },
  'Main/Bergen County': { riders: 300, perHour: 4 },
  'Raritan Valley':     { riders: 450, perHour: 4 },
  'Pascack Valley':     { riders: 100, perHour: 2 },
  'Port Jervis':        { riders: 300, perHour: 2 },
  'Gladstone Branch':   { riders: 300, perHour: 2 },
  'Atlantic City':      { riders: 260, perHour: 2 },
  'Unknown':            { riders: 400, perHour: 3 },
};
const PENN = 'System-Wide (Penn Station)';
const HOBOKEN = 'System-Wide (Hoboken Diversion)';

// The per-line Bluesky accounts, and the line each one covers. The original
// tracker reads the first six; the last two it currently lacks.
const BLUESKY_ACCOUNTS = {
  'njtransit--nec': 'Northeast Corridor',
  'njtransit-njcl': 'North Jersey Coast',
  'njtransit-me':   'Morris & Essex',
  'njtransit-mobo': 'Montclair-Boonton',
  'njtransit-mbpj': 'Main/Bergen County',
  'njtransit-pvl':  'Pascack Valley',
  'njtransit-rvl':  'Raritan Valley',
  'njtransit-acrl': 'Atlantic City',
};

// ── Tabs ────────────────────────────────────────────────────────────────────

const RESULTS = 'RSS Results';
const EVENTS = 'RSS Events';
const ALERTS = 'RSS Alerts';
const HEARTBEAT = 'RSS Heartbeat';

const HOUR_COLUMNS = [
  'Northeast Corridor', 'Morris & Essex', 'North Jersey Coast', 'Main/Bergen County',
  'Raritan Valley', 'Montclair-Boonton', 'Pascack Valley', 'Port Jervis',
  'Gladstone Branch', 'Atlantic City', 'Unknown', PENN, HOBOKEN,
];

const HEADERS = {
  [RESULTS]: [
    'Report Date', 'Day', 'Data Quality', 'Delay Events', 'Person-Hours', 'Total Cost',
    'Morning Cost', 'Evening Cost', 'Original Tracker Cost (same day)',
    'Cost Using RSS Alone', 'Cost Using Bluesky Alone',
    'Morning Checks (of 66)', 'Evening Checks (of 66)', 'Longest Rush-Hour Gap (min)', 'Failed Checks',
    'New Alerts Saved', 'New Alerts by Kind',
    'Train Alert Time in Feed, Median (min)', 'Train Alert Time in Feed, Shortest (min)',
    'Trains in Both RSS and Bluesky', 'Trains Only in RSS', 'Trains Only on Bluesky',
    'Only-in-RSS Train Numbers', 'Only-on-Bluesky Train Numbers',
  ].concat(HOUR_COLUMNS.map(function (l) { return l + ' Hours'; }), ['Written At']),
  [EVENTS]: [
    'Date', 'Time', 'Window', 'Line', 'Train #', 'Kind', 'Delay Minutes', 'Estimated Riders',
    'Dollar Estimate', 'Is Cancellation', 'Raw Alert Text', 'Source',
  ],
  [ALERTS]: [
    'key', 'guid', 'first_seen', 'last_seen', 'pubDate', 'title', 'description', 'link',
    'advisoryAlert', 'extra_fields', 'kind', 'train_number', 'line',
  ],
  [HEARTBEAT]: [
    'run_time', 'ok', 'http_status', 'items_in_feed', 'new_rows', 'channel_pubDate', 'duration_ms', 'error',
  ],
};

/** Open one of our own tabs, creating it if needed. Refuses anything else. */
function getTab_(name) {
  if (!HEADERS[name] || name.indexOf('RSS ') !== 0) {
    throw new Error('Refusing to touch the tab "' + name + '": it belongs to the original tracker.');
  }
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let tab = book.getSheetByName(name);
  if (!tab) tab = book.insertSheet(name, book.getSheets().length);  // at the far right
  if (tab.getLastRow() === 0) {
    const width = HEADERS[name].length;
    if (tab.getMaxColumns() < width) tab.insertColumnsAfter(tab.getMaxColumns(), width - tab.getMaxColumns());
    tab.getRange(1, 1, 1, width).setValues([HEADERS[name]]).setFontWeight('bold');
    tab.setFrozenRows(1);
  }
  return tab;
}

/** Add rows to the bottom of a tab in one write. */
function appendRows_(tab, rows) {
  if (!rows.length) return;
  const start = tab.getLastRow() + 1;
  const short = start + rows.length - 1 - tab.getMaxRows();
  if (short > 0) tab.insertRowsAfter(tab.getMaxRows(), short + 200);
  tab.getRange(start, 1, rows.length, rows[0].length).setValues(rows);
}

/**
 * Mark a value as plain text. Without the leading apostrophe (which Sheets
 * hides) Google would "helpfully" turn dates into numbers, and would run any
 * alert that happened to begin with "=" as a formula.
 */
function text_(value) {
  if (value === null || value === undefined || value === '') return '';
  return "'" + String(value).slice(0, 45000);   // a cell holds 50,000 characters
}

/** All data rows of a tab (or just the last `most` of them), without headers. */
function readRows_(tab, most) {
  const last = tab.getLastRow();
  if (last < 2) return [];
  const first = most ? Math.max(2, last - most + 1) : 2;
  return tab.getRange(first, 1, last - first + 1, tab.getLastColumn()).getValues();
}

/** Eastern time as sortable text, e.g. "2026-12-28 07:05:12". */
function eastern_(date) { return Utilities.formatDate(date, TZ, 'yyyy-MM-dd HH:mm:ss'); }

// ── Collecting: runs every 5 minutes ────────────────────────────────────────

function collect() {
  // The lock stops two overlapping runs from saving the same alert twice.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  const started = new Date();
  const beat = { ok: false, status: '', items: '', added: 0, channelDate: '', error: '' };
  try {
    const feed = fetchFeed_(beat);
    beat.items = feed.items.length;
    beat.channelDate = feed.channelDate;
    beat.added = saveAlerts_(feed.items, eastern_(started));
    beat.ok = true;
  } catch (e) {
    beat.error = String(e && e.message || e).slice(0, 500);
  }
  try {
    // Whatever happened above, write down that we looked.
    appendRows_(getTab_(HEARTBEAT), [[
      text_(eastern_(started)), beat.ok, beat.status, beat.items, beat.added,
      text_(beat.channelDate), new Date() - started, text_(beat.error),
    ]]);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return beat;
}

function fetchFeed_(beat) {
  const response = UrlFetchApp.fetch(FEED_URL, { muteHttpExceptions: true });
  beat.status = response.getResponseCode();
  if (beat.status !== 200) throw new Error('NJ Transit answered with HTTP ' + beat.status);
  return parseFeed_(response.getContentText());
}

/** Turn the feed's XML into plain records. No item is assumed to have every field. */
function parseFeed_(xml) {
  const channel = XmlService.parse(xml.replace(/^\uFEFF/, '').trim()).getRootElement().getChild('channel');
  if (!channel) throw new Error('The feed answered, but not with an RSS channel.');
  const known = ['title', 'description', 'link', 'guid', 'pubDate', 'advisoryAlert'];
  const items = channel.getChildren('item').map(function (node) {
    const item = { title: '', description: '', link: '', guid: '', pubDate: '', advisoryAlert: '', extra: {} };
    node.getChildren().forEach(function (child) {
      const name = child.getName();
      const value = child.getValue();
      if (known.indexOf(name) >= 0) item[name] = value;
      else item.extra[name] = name in item.extra ? [].concat(item.extra[name], value) : value;
    });
    return item;
  });
  return { items: items, channelDate: channel.getChildText('pubDate') || channel.getChildText('lastBuildDate') || '' };
}

/**
 * Save alerts we have not seen; refresh "last seen" on those we have.
 * "Seen" means same guid AND same wording: when "up to 20 minutes late"
 * becomes "up to 45 minutes late", that is news, and gets its own row.
 */
function saveAlerts_(items, now) {
  const tab = getTab_(ALERTS);
  const count = Math.max(0, tab.getLastRow() - 1);
  const rowOf = {};
  if (count) tab.getRange(2, 1, count, 1).getValues().forEach(function (r, i) { rowOf[r[0]] = i; });

  const fresh = [];
  const seenAgain = [];
  items.forEach(function (item) {
    const key = (item.guid || 'no-guid') + '|' + fingerprint_(item.title + '\n' + item.description);
    if (key in rowOf) {
      if (rowOf[key] >= 0) seenAgain.push(rowOf[key]);
      return;
    }
    rowOf[key] = -1;   // the feed occasionally lists an item twice in one go
    const read = readAlert_(alertText_(item.title, item.description));
    fresh.push([
      text_(key), text_(item.guid), text_(now), text_(now), text_(item.pubDate), text_(item.title),
      text_(item.description), text_(item.link), text_(item.advisoryAlert),
      text_(Object.keys(item.extra).length ? JSON.stringify(item.extra) : ''),
      read.kind, text_(read.train), read.line,
    ]);
  });

  if (seenAgain.length) {
    // One read and one write covering the affected stretch of the column.
    const first = Math.min.apply(null, seenAgain);
    const range = tab.getRange(first + 2, 4, Math.max.apply(null, seenAgain) - first + 1, 1);
    const values = range.getValues().map(function (r) { return [text_(r[0])]; });
    seenAgain.forEach(function (i) { values[i - first][0] = text_(now); });
    range.setValues(values);
  }
  appendRows_(tab, fresh);
  return fresh.length;
}

/** A short fingerprint of some text: same text in, same fingerprint out. */
function fingerprint_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)
    .slice(0, 6).map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join('');
}

// ── Reading an alert (rules only, no AI) ────────────────────────────────────

/** Title and description as one line of plain text, without web formatting. */
function alertText_(title, description) {
  const clean = function (s) {
    return String(s || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&')
      .replace(/&#0?39;|&rsquo;|&apos;/gi, "'").replace(/&quot;/gi, '"')
      .replace(/\s+/g, ' ').trim();
  };
  // In this feed the "title" is just the date, which tells us nothing new.
  const t = /^[A-Z][a-z]{2} \d{1,2}, \d{4} [\d:]+ [AP]M$/.test(clean(title)) ? '' : clean(title);
  const d = clean(description);
  if (!d || t.indexOf(d) >= 0) return t;
  if (!t || d.indexOf(t) >= 0) return d;
  return t + '. ' + d;
}

// Checked in this order, so "MBPJ train to Port Jervis" is Main/Bergen.
const LINE_NAMES = [
  [/northeast corridor|\bnec\b/i, 'Northeast Corridor'],
  [/north jersey coast|\bnjcl\b|\bnj coast\b|coast line/i, 'North Jersey Coast'],
  [/morris (&|and) essex|\bm ?(&|and) ?e\b/i, 'Morris & Essex'],
  [/montclair[- ]boonton|\bmobo\b/i, 'Montclair-Boonton'],
  [/main[\/ -]bergen|\bmbpj\b|\bmain line\b|\bbergen (county )?line/i, 'Main/Bergen County'],
  [/raritan valley|\brvl\b/i, 'Raritan Valley'],
  [/pascack valley|\bpvl\b/i, 'Pascack Valley'],
  [/port jervis/i, 'Port Jervis'],
  [/atlantic city|\bacrl\b/i, 'Atlantic City'],
  [/gladstone/i, 'Gladstone Branch'],
];

function findLine_(text) {
  for (let i = 0; i < LINE_NAMES.length; i++) if (LINE_NAMES[i][0].test(text)) return LINE_NAMES[i][1];
  return 'Unknown';
}

/** Delay in minutes, or null. Understands "up to 1 hour and 40 minutes late". */
function findMinutes_(text) {
  const long = text.match(/(\d+)[- ]?(?:hours?|hrs?\.?)(?:\s*(?:and|,)?\s*(\d+)[- ]?min\w*\.?)?\s*(?:late|delay)/i);
  if (long) return Number(long[1]) * 60 + Number(long[2] || 0);
  const patterns = [
    /up to (?:an? )?(\d+)[- ]?min/i,
    /(\d+)[- ]?min\w*\.? (?:late|delay)/i,
    /delay\w*(?: by)?(?: up to)? (\d+)[- ]?min/i,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = text.match(patterns[i]);
    if (m) return Number(m[1]);
  }
  if (/up to (?:an|one) hour/i.test(text)) return 60;
  return null;
}

/**
 * Work out what an alert says. NJ Transit writes to a formula:
 *   "NJCL train #7233, the 11:34 AM arrival into Long Branch, | is up to 20 minutes late | due to ..."
 * so we split it into who (before the verb), what (after it), and why. The
 * split matters: "please take train #3951" and "due to congestion from train
 * #1171" name trains that are NOT the late one.
 *
 * Kinds: train_delay, train_cancel, penn_delay, line_suspended,
 * hoboken_diversion and line_delay count toward the total. amtrak, facility,
 * planned and other are kept but not counted. These are rules of thumb.
 */
function readAlert_(text) {
  const result = { kind: 'other', train: '', line: 'Unknown', minutes: null };
  // "Due to earlier congestion, NEC train ... is late": skip the excuse up front.
  const body = text.replace(/^\s*(?:\w+:\s*)?due to [^,]*,\s*/i, '');
  const verb = body.search(/\b(?:is|are|was|were|has been|have been|will be)\b/i);
  const who = verb < 0 ? body : body.slice(0, verb);
  const what = (verb < 0 ? body : body.slice(verb)).split(/\b(?:due to|because of|following|please take)\b/i)[0];

  result.line = findLine_(who);
  if (result.line === 'Unknown') result.line = findLine_(text);

  const number = who.match(/(?:train\s*#?|#)\s*(\d{1,4})(?!\d)/i);
  // An Amtrak train, that is; NJ Transit trains delayed BY Amtrak still count.
  if (/^\W*(?:update\W*)?amtrak\b|\bamtrak train\b/i.test(who)) {
    result.kind = 'amtrak';
    return result;
  }

  // Light rail and buses have their own feeds, but do wander in.
  if (/light rail|\briver ?line\b|\bbus (?:service|route|detour)/i.test(who)) return result;

  if (number) {
    result.train = number[1];
    if (/^(?:is|are|was|were|has been|have been|will be)\s+(?:being\s+|now\s+)?cancel/i.test(what)) {
      result.kind = 'train_cancel';
      result.minutes = ASSUMED_MINUTES;
    } else {
      result.minutes = findMinutes_(what);
      if (result.minutes !== null) result.kind = 'train_delay';
    }
    return result;
  }

  if (/\b(elevator|escalator|parking|restroom|waiting room|ticket (?:office|window|machine))/i.test(text)) {
    result.kind = 'facility';
    return result;
  }
  // Works announced in advance are not delays, however alarming they sound.
  if (/\b(track ?work|maintenance work|construction|schedule change|new schedule|timetable|special (?:event )?service|holiday schedule|weekend|effective \w+|beginning \w+day|cutover)\b/i.test(text)) {
    result.kind = 'planned';
    return result;
  }
  // "Service has resumed" is good news, unless it goes on "... and is subject
  // to up to 45-minute delays", which NJ Transit is fond of doing.
  const minutes = findMinutes_(what);
  if (minutes === null && /on or close to schedule|normal service|(?:has|have) resumed|restored|back on schedule|no longer|resuming/i.test(text)) return result;
  const suspended = /suspended/i.test(what);
  if (/penn station new york|new york penn|\bpsny\b|penn station(?! newark)/i.test(body.replace(/newark penn station/gi, '')) &&
      (suspended || (minutes !== null && minutes >= 15 && /rail service|into and out|in and out|all .*trains/i.test(body)))) {
    result.kind = 'penn_delay';
    result.line = PENN;
    result.minutes = minutes === null ? ASSUMED_MINUTES : minutes;
  } else if (suspended && result.line !== 'Unknown') {
    result.kind = 'line_suspended';
    result.minutes = ASSUMED_MINUTES;
  } else if (/\bdivert/i.test(text) && /hoboken/i.test(text)) {
    result.kind = 'hoboken_diversion';
    result.line = HOBOKEN;
    result.minutes = ASSUMED_MINUTES;
  } else if (minutes !== null) {
    result.kind = 'line_delay';
    result.minutes = minutes;
  } else if (/cancel/i.test(what) && verb >= 0) {
    // "2 of 3 is cancelled in PSNY ... please take train #3735": a real
    // cancellation whose own train number is missing.
    result.kind = 'train_cancel';
    result.minutes = ASSUMED_MINUTES;
  }
  return result;
}

const COUNTED = ['train_delay', 'train_cancel', 'penn_delay', 'line_suspended', 'hoboken_diversion', 'line_delay'];

/** Fill in riders and dollars, exactly as src/calculator.py does. */
function price_(event) {
  const line = LINES[event.line] || LINES.Unknown;
  if (event.kind === 'penn_delay' || event.kind === 'hoboken_diversion') event.riders = PENN_RIDERS_PER_HOUR;
  else if (event.kind === 'line_suspended') event.riders = line.riders * line.perHour;
  else event.riders = line.riders;
  event.hours = event.riders * event.minutes / 60;
  event.cost = Math.round(event.hours * DOLLARS_PER_HOUR * 100) / 100;
  return event;
}

/**
 * One event per train per rush hour, keeping the longest delay reported.
 * Alerts without a train number are grouped by kind and line instead, so an
 * escalating line-wide delay is counted once rather than once per update.
 */
function countOnce_(events) {
  const best = {};
  events.forEach(function (e) {
    e.id = e.window + '|' + (e.train ? 'train ' + e.train : e.kind + ' ' + e.line);
    if (!best[e.id] || e.minutes > best[e.id].minutes) best[e.id] = e;
  });
  return Object.keys(best).map(function (id) { return best[id]; });
}

function windowOf_(clock) {
  for (let i = 0; i < WINDOWS.length; i++) {
    if (clock >= WINDOWS[i].start && clock <= WINDOWS[i].end) return WINDOWS[i].name;
  }
  return '';
}

// ── Daily results: runs each evening ────────────────────────────────────────

/** Write up every finished weekday that has checks on file but no result yet. */
function writeResults() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(60000)) return;
  try {
    const now = eastern_(new Date());
    const today = now.slice(0, 10);
    // 3,000 checks is about ten days: enough to catch up after a hiccup.
    const beats = readRows_(getTab_(HEARTBEAT), 3000);
    const done = {};
    readRows_(getTab_(RESULTS)).forEach(function (r) { done[r[0]] = true; });
    const days = {};
    beats.forEach(function (b) { days[String(b[0]).slice(0, 10)] = true; });
    Object.keys(days).sort().forEach(function (day) {
      if (done[day] || !isWorkday_(day)) return;
      if (day === today && now.slice(11, 16) < DAY_IS_OVER) return;
      writeDay_(day, beats, day === today);
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * Write up one day. If Bluesky is down and the day can wait (it keeps its
 * posts), leave the day unwritten so that a later run can do it properly.
 */
function writeDay_(day, beats, canWait) {
  const alerts = readRows_(getTab_(ALERTS)).map(function (r) {
    return { key: r[0], firstSeen: String(r[2]), lastSeen: String(r[3]), when: alertTime_(String(r[4]), String(r[2])),
             kind: r[10], text: alertText_(r[5], r[6]) };
  });
  const coverage = coverage_(day, beats);

  // Events. The wording is re-read here, so better rules help straight away.
  const fromRss = [];
  alerts.forEach(function (a) {
    if (a.when.slice(0, 10) === day) addEvent_(fromRss, a.when, a.text, '');
  });
  const fromBluesky = [];
  const postsIn = { Morning: 0, Evening: 0 };
  let blueskyError = '';
  try {
    Object.keys(BLUESKY_ACCOUNTS).forEach(function (account) {
      blueskyPosts_(account + '.bsky.social', day).forEach(function (post) {
        postsIn[windowOf_(post.when.slice(11, 16))]++;
        addEvent_(fromBluesky, post.when, alertText_(post.text, ''), BLUESKY_ACCOUNTS[account]);
      });
    });
    // Eight accounts and not one post, on any subject? That is not a good day
    // on the railroad, it is a broken source. (See December 17, 2026.)
    if (postsIn.Morning + postsIn.Evening === 0) blueskyError = 'all accounts silent';
  } catch (e) {
    blueskyError = String(e.message || e).slice(0, 200);
    fromBluesky.length = 0;   // half a source would look like a full one
    if (canWait) return;
  }

  const sum = function (list, field) { return list.reduce(function (t, e) { return t + e[field]; }, 0); };
  const dollars = function (list) { return Math.round(sum(list, 'cost')); };
  const rss = countOnce_(fromRss);
  const bluesky = countOnce_(fromBluesky);
  const events = countOnce_(fromRss.concat(fromBluesky));
  const costIn = function (name) { return dollars(events.filter(function (e) { return e.window === name; })); };
  const inRss = {};
  const inBluesky = {};
  rss.forEach(function (e) { inRss[e.id] = true; });
  bluesky.forEach(function (e) { inBluesky[e.id] = true; });
  const source = function (e) { return inRss[e.id] && inBluesky[e.id] ? 'Both' : inRss[e.id] ? 'RSS' : 'Bluesky'; };
  const trains = function (which) {
    return events.filter(function (e) { return e.train && source(e) === which; })
      .map(function (e) { return e.train; }).sort(function (a, b) { return a - b; });
  };

  // How long did today's train alerts stay up, among those since taken down?
  const lives = alerts.filter(function (a) {
    return a.firstSeen.slice(0, 10) === day && /^train_/.test(a.kind) && a.lastSeen < coverage.lastOk;
  }).map(function (a) { return minutesBetween_(a.firstSeen, a.lastSeen); }).sort(function (a, b) { return a - b; });
  const mid = Math.floor(lives.length / 2);
  const median = !lives.length ? '' : lives.length % 2 ? lives[mid] : (lives[mid - 1] + lives[mid]) / 2;

  const kinds = {};
  const saved = alerts.filter(function (a) { return a.firstSeen.slice(0, 10) === day; });
  saved.forEach(function (a) { kinds[a.kind] = (kinds[a.kind] || 0) + 1; });

  // A source that failed gets blanks, never zeros. If both failed, so does the day.
  const noRss = coverage.quality === 'RSS: NO DATA';
  const unless = function (bad, n) { return bad ? '' : n; };
  const figure = function (n) { return unless(noRss && blueskyError, n); };
  const compared = function (n) { return unless(noRss || blueskyError, n); };
  const quality = coverage.quality + '; Bluesky: ' + (blueskyError ? 'NO DATA (' + blueskyError + ')'
    : !postsIn.Morning ? 'PARTIAL, silent all morning' : !postsIn.Evening ? 'PARTIAL, silent all evening' : 'good');

  const eventsTab = getTab_(EVENTS);
  const alreadyThere = readRows_(eventsTab).some(function (r) { return r[0] === day; });
  if (!alreadyThere) {
    appendRows_(eventsTab, events.map(function (e) {
      return [text_(day), text_(e.when.slice(11, 16)), e.window, e.line, text_(e.train), e.kind, e.minutes,
              e.riders, e.cost, e.kind === 'train_cancel' ? 'Yes' : 'No', text_(e.text), source(e)];
    }));
  }

  // A formula, because the original tracker reports a day later than we do.
  // It only reads that tab, and fills itself in when the figure arrives.
  const original = '=IFERROR(INDEX(Tweet_log!C:C,MATCH(DATE(' + day.split('-').map(Number).join(',') + '),Tweet_log!F:F,0)),"")';

  appendRows_(getTab_(RESULTS), [[
    text_(day), Utilities.formatDate(noon_(day), TZ, 'EEEE'), quality,
    figure(events.length), figure(Math.round(sum(events, 'hours'))), figure(dollars(events)),
    figure(costIn('Morning')), figure(costIn('Evening')), original,
    unless(noRss, dollars(rss)), unless(blueskyError, dollars(bluesky)),
    coverage.checks[0], coverage.checks[1], coverage.longestGap, coverage.failed,
    saved.length, Object.keys(kinds).sort().map(function (k) { return k + ': ' + kinds[k]; }).join(', '),
    median, lives.length ? lives[0] : '',
    compared(trains('Both').length), compared(trains('RSS').length), compared(trains('Bluesky').length),
    text_(compared(trains('RSS').join(', '))), text_(compared(trains('Bluesky').join(', '))),
  ].concat(HOUR_COLUMNS.map(function (line) {
    return figure(Math.round(sum(events.filter(function (e) { return e.line === line; }), 'hours')));
  }), [text_(eastern_(new Date()))])]);
}

/**
 * When an alert was issued, in Eastern time. We trust the feed's own stamp if
 * it makes sense, so an alert we caught a few minutes late is still filed
 * under the right hour. Failing that, the time we first saw it.
 */
function alertTime_(pubDate, firstSeen) {
  const published = feedTime_(pubDate);
  return published && published <= firstSeen ? published : firstSeen;
}

/**
 * The feed writes "Dec 24, 2026 05:40:03 PM" and does not say which time zone.
 * It is Eastern, so we read it as such ourselves; left to its own devices,
 * Google would assume whatever zone the script happens to be set to.
 */
function feedTime_(stamp) {
  const m = String(stamp).trim().match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4}) (\d{1,2}):(\d\d):(\d\d) ([AP])M$/);
  if (m) {
    const month = 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3 + 1;
    const hour = Number(m[4]) % 12 + (m[7] === 'P' ? 12 : 0);
    const two = function (n) { return String(n).padStart(2, '0'); };
    return m[3] + '-' + two(month) + '-' + two(m[2]) + ' ' + two(hour) + ':' + m[5] + ':' + m[6];
  }
  // Any other format is trusted only if it states its zone ("-0500", "GMT").
  const zoned = /(?:[+-]\d{2}:?\d{2}|GMT|UTC|Z|E[SD]T)$/.test(String(stamp).trim()) ? new Date(stamp) : new Date(NaN);
  return isNaN(zoned) ? '' : eastern_(zoned);
}

/** How well did we watch the feed during that day's rush hours? */
function coverage_(day, beats) {
  const out = { checks: [], longestGap: 0, failed: 0, lastOk: '', quality: '' };
  const good = [];
  beats.forEach(function (b) {
    const t = String(b[0]);
    if (b[1] === true && t > out.lastOk) out.lastOk = t;
    if (t.slice(0, 10) !== day) return;
    if (b[1] === true) good.push(minuteOfDay_(t.slice(11, 16)));
    else out.failed++;
  });
  good.sort(function (a, b) { return a - b; });
  WINDOWS.forEach(function (w) {
    const start = minuteOfDay_(w.start);
    const end = minuteOfDay_(w.end);
    const inside = good.filter(function (m) { return m >= start && m < end; });
    const slots = {};
    inside.forEach(function (m) { slots[Math.floor((m - start) / CHECK_EVERY_MIN)] = true; });
    out.checks.push(Object.keys(slots).length);
    let previous = start;
    inside.concat([end]).forEach(function (m) {
      out.longestGap = Math.max(out.longestGap, m - previous);
      previous = m;
    });
  });
  if (out.checks[0] + out.checks[1] === 0) out.quality = 'RSS: NO DATA';
  else if (out.longestGap > 20) out.quality = 'RSS: PARTIAL, gap over 20 min';
  else out.quality = 'RSS: good';
  return out;
}

function minuteOfDay_(clock) { return Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5)); }
function noon_(day) { return new Date(day + 'T12:00:00Z'); }   // safely mid-day in New Jersey, too
function minutesBetween_(a, b) {
  const ms = function (t) { return Date.parse(t.replace(' ', 'T') + 'Z'); };
  return Math.round((ms(b) - ms(a)) / 60000);
}

/** If an alert describes a delay we count, during rush hour, price it and add it. */
function addEvent_(list, when, text, accountLine) {
  const window = windowOf_(when.slice(11, 16));
  if (!window) return;
  const read = readAlert_(text);
  if (COUNTED.indexOf(read.kind) < 0 || read.minutes < MIN_DELAY) return;
  list.push(price_({
    window: window, when: when, kind: read.kind, train: read.train, minutes: read.minutes, text: text,
    line: read.line === 'Unknown' && accountLine ? accountLine : read.line,
  }));
}

/**
 * One account's posts from one day's rush hours. Pages back until it passes
 * the start of the day, rather than stopping at a fixed number of posts;
 * a fixed number is what quietly blinded the original tracker in August.
 */
function blueskyPosts_(handle, day) {
  const found = [];
  let cursor = '';
  for (let page = 0; page < 30; page++) {
    const response = UrlFetchApp.fetch(
      'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?limit=100&filter=posts_no_replies&actor=' +
      encodeURIComponent(handle) + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      { muteHttpExceptions: true });
    if (response.getResponseCode() !== 200) throw new Error(handle + ' answered with HTTP ' + response.getResponseCode());
    const data = JSON.parse(response.getContentText());
    let oldest = '9999';
    (data.feed || []).forEach(function (entry) {
      const when = eastern_(new Date(entry.post.record.createdAt));
      if (when < oldest) oldest = when;
      if (when.slice(0, 10) === day && windowOf_(when.slice(11, 16))) {
        found.push({ when: when, text: entry.post.record.text || '' });
      }
    });
    cursor = data.cursor;
    if (!cursor || !data.feed.length || oldest < day) return found;
  }
  throw new Error(handle + ' has too many posts to read back to ' + day);
}

// ── Calendar ────────────────────────────────────────────────────────────────

/** Weekdays that are not federal holidays, as in src/federal_holidays.py. */
function isWorkday_(day) {
  const weekday = noon_(day).getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  const year = Number(day.slice(0, 4));
  return [year, year + 1].every(function (y) { return federalHolidays_(y).indexOf(day) < 0; });
}

function federalHolidays_(year) {
  const iso = function (d) { return d.toISOString().slice(0, 10); };
  const nth = function (month, weekday, n) {      // e.g. the 3rd Monday of January
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    return iso(new Date(Date.UTC(year, month - 1, 1 + (weekday - first + 7) % 7 + 7 * (n - 1))));
  };
  const fixed = function (month, date) {          // Saturday moves to Friday, Sunday to Monday
    const w = new Date(Date.UTC(year, month - 1, date)).getUTCDay();
    return iso(new Date(Date.UTC(year, month - 1, date + (w === 6 ? -1 : w === 0 ? 1 : 0))));
  };
  const may31 = new Date(Date.UTC(year, 4, 31)).getUTCDay();
  const memorialDay = iso(new Date(Date.UTC(year, 4, 31 - (may31 + 6) % 7)));
  return [fixed(1, 1), nth(1, 1, 3), nth(2, 1, 3), memorialDay, fixed(6, 19), fixed(7, 4),
          nth(9, 1, 1), nth(10, 1, 2), fixed(11, 11), nth(11, 4, 4), fixed(12, 25)];
}

/**
 * Fill in recent weekdays from Bluesky, which, unlike the RSS feed, remembers.
 * Those rows honestly say "RSS: NO DATA". Days already written are skipped.
 */
function fillInRecentDays() {
  const done = {};
  readRows_(getTab_(RESULTS)).forEach(function (r) { done[r[0]] = true; });
  const beats = readRows_(getTab_(HEARTBEAT), 3000);
  const today = eastern_(new Date()).slice(0, 10);
  const days = [];
  for (let back = 1; days.length < FILL_IN_DAYS; back++) {
    const day = new Date(noon_(today).getTime() - back * 864e5).toISOString().slice(0, 10);
    if (isWorkday_(day)) days.push(day);
  }
  days.reverse().forEach(function (day) { if (!done[day]) writeDay_(day, beats, true); });
}

// ── On and off switches ─────────────────────────────────────────────────────

/**
 * Run this once. It checks that Google can read the feed, saves what is there
 * now, and only then sets the timers. If NJ Transit turns Google away, it
 * says so and leaves the timers off.
 */
function startTracker() {
  const first = collect();
  if (!first || !first.ok) {
    throw new Error('NOT started. The first check of the feed failed: ' +
      (first ? first.error : 'another check was already running; wait a minute and try again') + '.');
  }
  getTab_(RESULTS);
  getTab_(EVENTS);
  stopTracker();   // so that clicking Run twice does not leave two sets of timers
  ScriptApp.newTrigger('collect').timeBased().everyMinutes(CHECK_EVERY_MIN).create();
  ScriptApp.newTrigger('writeResults').timeBased().inTimezone(TZ).everyDays(1).atHour(21).nearMinute(30).create();
  fillInRecentDays();   // last, so that if it runs long the timers are already on
  console.log('Started. The feed had ' + first.items + ' items. It will be checked every ' + CHECK_EVERY_MIN +
    ' minutes, and each weekday\'s results are written around 9:30 p.m.');
}

/** Turns the timers off. Saved data stays put, as does anyone else's timer. */
function stopTracker() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (['collect', 'writeResults'].indexOf(trigger.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(trigger);
  });
  console.log('Any earlier RSS tracker timers are off.');
}
