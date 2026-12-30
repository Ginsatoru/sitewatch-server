// Site logs: when a website goes down, asks its SiteWatch Agent for the errors logged since the last good check.
// Works while WordPress is crashed (rescue.php). Saved with the incident, read again when the site recovers.
const db = require('./db');
const wpStore = require('./wp/store');
const wpClient = require('./wp/client');

const running = new Map(); // incidentId -> promise, so one incident is never read twice at once

function init() {
  db.raw().exec(`CREATE TABLE IF NOT EXISTS incident_logs (
    incident_id INTEGER PRIMARY KEY REFERENCES incidents(id) ON DELETE CASCADE,
    cause TEXT, error TEXT, files INTEGER NOT NULL DEFAULT 0, entries TEXT NOT NULL DEFAULT '[]', fetched_at INTEGER NOT NULL
  )`);
}

const host = (u) => new URL(u).hostname.replace(/^www\./, '').toLowerCase();
const folder = (u) => new URL(u).pathname.replace(/\/*$/, '/');

// The WordPress site on the same domain (the closest folder wins when a domain has several)
function siteFor(url) {
  return wpStore.sites.list()
    .filter((s) => host(s.url) === host(url) && folder(url).startsWith(folder(s.url)))
    .sort((a, b) => folder(b.url).length - folder(a.url).length)[0] || null;
}

function get(incidentId) {
  const inc = db.incidents.get(incidentId);
  if (!inc) return null;
  const row = db.raw().prepare('SELECT * FROM incident_logs WHERE incident_id = ?').get(incidentId);
  return { linked: !!siteFor(inc.url), ...(row ? { ...row, entries: JSON.parse(row.entries) } : { cause: null, error: null, files: 0, entries: [], fetched_at: null }) };
}

// "Plugin woocommerce: Uncaught Error: Call to undefined function x() (cart.php line 120)"
function describe(text) {
  const first = text.split('\n')[0].replace(/^(PHP )?(Fatal|Parse|Recoverable fatal|Core|Compile) error:\s*|^(CRITICAL|EMERGENCY) /i, '');
  const at = first.match(/ in (\S+\.php)(?::(\d+)| on line (\d+))/) || text.match(/ in (\S+\.php)(?::(\d+)| on line (\d+))/);
  const own = at?.[1].match(/(plugins|themes)\/([^/]+)/);
  const what = first.replace(/ in \S+\.php(:\d+| on line \d+).*$/, '').slice(0, 220);
  return `${own ? `${own[1] === 'plugins' ? 'Plugin' : 'Theme'} ${own[2]}: ` : ''}${what}${at ? ` (${at[1].split('/').pop()} line ${at[2] || at[3]})` : ''}`;
}

// Only server errors and timeouts can come from PHP: DNS, SSL or 404 problems never get a cause from the log
function findCause(reason, entries) {
  if (!/^HTTP 5|timed out|reset/i.test(reason || '')) return null;
  const most = (level) => entries.filter((e) => e.level === level).sort((a, b) => b.count - a.count)[0];
  const e = most('fatal') || most('error');
  return e ? describe(e.text) : null;
}

async function read(incidentId) {
  const inc = db.incidents.get(incidentId);
  const site = inc && siteFor(inc.url);
  if (!site) return get(incidentId);
  const ok = db.raw().prepare('SELECT MAX(ts) AS ts FROM checks WHERE monitor_id = ? AND ok = 1 AND ts < ?').get(inc.monitor_id, inc.started_at).ts;
  const from = Math.max(ok || 0, inc.started_at - 30 * 60000); // last time it worked, at most 30 minutes earlier
  const start = ok ? from : inc.started_at - 120000;
  const old = get(incidentId);
  let log;
  try {
    const r = await wpClient.logs(wpStore.sites.secret(site.id), Math.ceil((Date.now() - start) / 1000),
      inc.resolved_at ? Math.max(0, Math.floor((Date.now() - inc.resolved_at) / 1000)) : 0); // repeats after recovery don't count
    const shift = Date.now() - r.now * 1000; // the site's clock may differ from ours
    const end = inc.resolved_at || Infinity;
    const entries = r.entries.map((e) => ({ ...e, first: e.first * 1000 + shift, last: e.last * 1000 + shift })).filter((e) => e.first <= end + 5000);
    log = { error: null, files: r.files, entries: entries.length ? entries : old.entries };
  } catch (err) {
    const error = /unknown action/i.test(err.message) ? 'Update the SiteWatch Agent on this site to version 1.0.7' : `Could not read the log: ${err.message}`;
    log = { error, files: old.files, entries: old.entries };
  }
  if (!db.incidents.get(incidentId)) return null; // deleted meanwhile
  db.raw().prepare('INSERT OR REPLACE INTO incident_logs (incident_id, cause, error, files, entries, fetched_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(incidentId, findCause(inc.reason, log.entries), log.error, log.files, JSON.stringify(log.entries), Date.now());
  return get(incidentId);
}

function collect(incidentId) {
  if (!running.has(incidentId)) running.set(incidentId, read(incidentId).finally(() => running.delete(incidentId)));
  return running.get(incidentId);
}

module.exports = { init, get, collect };
