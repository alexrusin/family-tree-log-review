// Turns raw CloudWatch events into the summaries that collect.mjs prints.
// No AWS calls here, so analyze.test.mjs can check it with sample lines.
//
// An event is { timestamp, logStreamName, message }. The app writes JSON lines
// ({ level, event, ...fields }). Prisma, Next.js and older app versions write
// plain text.

const MINUTE = 60e3;
// The app logs app.health every 5 minutes.
export const HEALTH_GAP = 6 * MINUTE;
// The app fails a picture job that is still pending after 15 minutes.
const PICTURE_LIMIT = 15 * MINUTE;

export const iso = (t) => new Date(t).toISOString();
export const mask = (s) => s.replace(/[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}/gi, "<email>");
const oneLine = (s) => mask(String(s)).replace(/\s+/g, " ").trim();
const duration = (ms) => (ms < 2 * MINUTE ? `${Math.round(ms / 1e3)} s` : `${Math.round(ms / MINUTE)} min`);

// Map.groupBy needs Node 21, and the GitHub runner can have an older version.
function groupBy(list, key) {
  const groups = new Map();
  for (const item of list) {
    const k = key(item);
    if (groups.has(k)) groups.get(k).push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

export function parseLine(message) {
  if (!message.trimStart().startsWith("{")) return null;
  try {
    const json = JSON.parse(message);
    return typeof json?.event === "string" ? json : null;
  } catch {
    return null; // a cut line: treat it as text
  }
}

export const toRecords = (events) =>
  events
    .map((e) => ({ t: e.timestamp, stream: e.logStreamName, text: e.message, json: parseLine(e.message) }))
    .sort((a, b) => a.t - b.t);

// ---------------------------------------------------------------- grouping

const KEY_FIELDS = ["method", "route", "routeType", "status", "errorCode", "operation", "code", "type", "kind", "signal", "digest", "message"];
const withoutIds = (s) => s.replace(/\b[0-9a-f]{8,}\b/gi, "#").replace(/\d+/g, "#").slice(0, 200);

function describe(json) {
  const parts = [`${json.level} ${json.event}`];
  for (const f of KEY_FIELDS) if (json[f] !== undefined) parts.push(`${f}=${oneLine(json[f])}`);
  const { error } = json;
  if (error && typeof error === "object") parts.push(`error=${oneLine(`${error.name}: ${error.message}`)}${error.code ? ` (${oneLine(error.code)})` : ""}`);
  else if (error !== undefined) parts.push(`error=${oneLine(error)}`);
  return parts.join(" ");
}

const isStackLine = (line) => !line || /^(at |Read more: |digest: |\[?cause\]?:|[{}\]],?$)/.test(line);

// Next.js prints a page error as text, and the app then logs request.error with
// the same digest. Join the two: the JSON event gets the text, the text goes away.
export function joinPageErrors(records) {
  const drop = new Set();
  const headline = new Map();
  const byStream = groupBy(records, (r) => r.stream);
  for (const list of byStream.values()) {
    list.forEach((r, i) => {
      if (r.json?.event !== "request.error" || !r.json.digest) return;
      const digest = String(r.json.digest);
      let j = i - 1;
      while (j >= 0 && i - j < 200 && !(!list[j].json && !drop.has(list[j]) && list[j].text.includes(digest))) j--;
      if (j < 0 || i - j >= 200) return;
      const block = list.slice(j + 1, i).filter((x) => !x.json && isStackLine(x.text.trim()));
      for (; j >= 0 && !list[j].json && !drop.has(list[j]) && block.length < 200; j--) {
        block.push(list[j]);
        const line = list[j].text.trim();
        if (/^⨯|^\w*Error\b/.test(line)) {
          headline.set(r, line);
          block.forEach((x) => drop.add(x));
          return;
        }
      }
    });
  }
  return records
    .filter((r) => !drop.has(r))
    .map((r) => (headline.has(r) ? { ...r, json: { ...r.json, error: headline.get(r) } } : r));
}

export function group(records) {
  const groups = new Map();
  for (const r of records) {
    const line = r.json ? describe(r.json) : oneLine(r.text);
    if (!r.json && isStackLine(line)) continue;
    const key = withoutIds(line);
    const g = groups.get(key) ?? { key, n: 0, first: r.t, last: r.t, sample: line.slice(0, 300) };
    g.n++;
    g.last = r.t;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.n - a.n);
}

const LOOKS_BAD = /error|fail|required|invalid|⨯|"level":"(error|warn)"/i;

/** Lines for groups, the ones that look bad first. `known` holds the baseline keys. */
export function groupLines(records, max, known) {
  const all = group(records).sort((a, b) => LOOKS_BAD.test(b.sample) - LOOKS_BAD.test(a.sample) || b.n - a.n);
  const lines = all.slice(0, max).map((g) =>
    `${g.n}x  ${iso(g.first)} .. ${iso(g.last)}  ${known && !known.has(g.key) ? "[not in baseline] " : ""}${g.sample}`);
  if (all.length > max) lines.push(`(${all.length - max} more groups, see the saved file)`);
  return lines.length ? lines : ["none"];
}

// api.request has its own summary, so a failure is not listed twice.
export const isProblem = (r) => !!r.json && r.json.level !== "info" && !["api.request", "app.start"].includes(r.json.event);

// ---------------------------------------------------------------- requests

export function requestLines(records) {
  const reqs = records.filter((r) => r.json?.event === "api.request").map((r) => r.json);
  if (!reqs.length) return ["none"];
  const classes = groupBy(reqs, (q) => `${Math.floor(q.status / 100)}xx`);
  const users = new Set(reqs.map((q) => q.userId).filter(Boolean));
  const lines = [`${reqs.length} requests: ${[...classes].sort().map(([c, l]) => `${l.length} ${c}`).join(", ")}; ${users.size} signed-in users`];

  const count = (list, key) => [...groupBy(list, key)].sort((a, b) => b[1].length - a[1].length);
  const failed = reqs.filter((q) => q.status >= 400);
  const byKey = count(failed, (q) => `${q.status} ${q.method} ${oneLine(q.route)} ${q.errorCode ?? ""}`.trim())
    .sort((a, b) => (b[1][0].status >= 500) - (a[1][0].status >= 500));
  for (const [key, list] of byKey.slice(0, 30)) lines.push(`${list.length}x  ${key}`);
  if (byKey.length > 30) lines.push(`(${byKey.length - 30} more groups of 4xx/5xx)`);

  const slow = count(reqs, (q) => `${q.method} ${oneLine(q.route)}`)
    .map(([key, list]) => ({ key, n: list.length, max: Math.max(...list.map((q) => q.durationMs ?? 0)) }))
    .sort((a, b) => b.max - a.max).slice(0, 5);
  lines.push("slowest routes:", ...slow.map((s) => `  max ${s.max} ms, ${s.n} requests  ${s.key}`));
  return lines;
}

// ---------------------------------------------------------------- runs

/**
 * One run is one life of the server process. The container command runs
 * "prisma migrate deploy" first, so that line starts each run. A restart keeps
 * the log stream, and a deployment gets a new one.
 */
export function findRuns(records) {
  const runs = [];
  for (const [stream, list] of groupBy(records, (r) => r.stream)) {
    let run;
    for (const r of list) {
      const event = r.json?.event;
      const starts = /Loaded Prisma config/.test(r.text) || (event === "app.start" && run?.appStart);
      if (!run || starts) {
        run = { stream, first: r.t, start: starts ? r.t : undefined, health: [], structured: false };
        runs.push(run);
      }
      run.last = r.t;
      if (r.json) run.structured = true;
      if (event === "app.start") { run.appStart = r; run.start ??= r.t; }
      if (event === "app.stop") run.appStop = r;
      if (event === "app.health") run.health.push(r);
    }
  }
  return runs.sort((a, b) => a.first - b.first);
}

const healthText = ({ t, json: h }) => `${iso(t)} freeMemMb=${h.freeMemMb} of ${h.totalMemMb}, rssMb=${h.rssMb}, heapUsedMb=${h.heapUsedMb}`;

/** How the run before `run` ended, and the last memory values that it logged. */
export function previousEnd(runs, run) {
  const prev = runs[runs.indexOf(run) - 1];
  if (!prev) return ["previous run: not in the available logs"];
  const up = run.appStart?.t ?? run.start;
  let end;
  if (prev.appStop) end = `CONTROLLED stop: app.stop ${prev.appStop.json.signal} at ${iso(prev.appStop.t)}, ${duration(up - prev.appStop.t)} before this start`;
  else if (prev.structured) end = `NO app.stop: crash or kill. Last event at ${iso(prev.last)}, ${duration(up - prev.last)} before this start`;
  else end = "UNKNOWN: that app version did not write app.stop";
  return [`previous run: ${end}`, ...prev.health.slice(-3).map((h) => `  before it ended: ${healthText(h)}`)];
}

export function versionText(run) {
  const s = run.appStart?.json;
  if (!s) return "app.start: none";
  return `app.start: version ${oneLine(s.version)}, node ${oneLine(s.nodeVersion)}, missingSettings: ${s.missingSettings?.length ? oneLine(s.missingSettings.join(", ")) : "none"}`;
}

export function healthLines(runs, since, until) {
  const lines = [];
  const all = runs.flatMap((r) => r.health).filter((h) => h.t >= since && h.t <= until);
  if (all.length) {
    const by = (f) => all.reduce((a, b) => (f(b.json) < f(a.json) ? b : a));
    lines.push(`${all.length} health events`,
      `lowest free memory:  ${healthText(by((h) => h.freeMemMb))}`,
      `highest app memory:  ${healthText(by((h) => -h.rssMb))}`,
      `latest:              ${healthText(all.reduce((a, b) => (b.t > a.t ? b : a)))}`);
  } else lines.push("no health events");

  runs.forEach((run, i) => {
    if (!run.appStart && !run.health.length) return; // an older version
    const latest = i === runs.length - 1;
    const marks = [run.appStart?.t, ...run.health.map((h) => h.t), run.appStop?.t ?? (latest ? until : undefined)]
      .filter((t) => t !== undefined);
    for (let k = 1; k < marks.length; k++) {
      if (marks[k] - marks[k - 1] > HEALTH_GAP && marks[k] >= since)
        lines.push(`GAP in app.health: ${iso(marks[k - 1])} .. ${iso(marks[k])} (${duration(marks[k] - marks[k - 1])})`);
    }
    if (latest && run.appStop) lines.push(`APP STOPPED at ${iso(run.appStop.t)}, and no later start is in the logs`);
  });
  return lines;
}

// ---------------------------------------------------------------- business events

export function businessLines(records, until) {
  const info = records.filter((r) => r.json?.level === "info" && !/^(app\.|api\.request$)/.test(r.json.event));
  const counts = groupBy(info, ({ json: j }) => [j.event, j.type, j.kind].filter(Boolean).map(oneLine).join(" "));
  const lines = [...counts].sort().map(([key, list]) => `${list.length}x  ${key}`);

  const ended = new Set(records.filter((r) => /^picture\.(succeeded|failed|crashed|stranded)$/.test(r.json?.event)).map((r) => r.json.generationId));
  for (const r of records) {
    if (r.json?.event !== "picture.started" || ended.has(r.json.generationId)) continue;
    const state = until - r.t < PICTURE_LIMIT ? "can still be in progress" : "LOST";
    lines.push(`picture.started without a result: ${oneLine(r.json.generationId)} at ${iso(r.t)}, ${state}`);
  }
  return lines.length ? lines : ["none"];
}
