#!/usr/bin/env node
// Collects the evidence for a family-tree log review. Read-only: it only calls
// describe/get/filter/lookup operations and sends GET requests to the public site.
//
//   node collect.mjs                      last 24 hours
//   node collect.mjs --hours 72
//   node collect.mjs --since 2026-12-24T00:00Z --until 2026-12-24T12:00Z
//   node collect.mjs --out <dir>          where to save the full events
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { businessLines, findRuns, group, groupLines, healthLines, isProblem, iso, joinPageErrors, mask, previousEnd, requestLines, toRecords, versionText } from "./analyze.mjs";

const { values: opt } = parseArgs({
  options: {
    hours: { type: "string", default: "24" },
    since: { type: "string" },
    until: { type: "string" },
    out: { type: "string", default: join(tmpdir(), "family-tree-logs") },
    profile: { type: "string", default: "alex-rusin-read-only" },
    region: { type: "string", default: "us-west-2" },
    group: { type: "string", default: "/aws/ec2/family-tree-app" },
    pipeline: { type: "string", default: "/aws/codepipeline/family-tree-app" },
    instance: { type: "string", default: "web-server-1" }, // EC2 Name tag
    url: { type: "string", default: "https://allfamilytree.com/en" },
  },
});

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const until = opt.until ? Date.parse(opt.until) : Date.now();
const since = opt.since ? Date.parse(opt.since) : until - Number(opt.hours) * HOUR;
if (!(since < until)) {
  console.error("Bad time range. Use --hours N, or ISO times with --since and --until.");
  process.exit(2);
}

const section = (title) => console.log(`\n## ${title}`);
const print = (lines) => console.log(lines.join("\n"));

const run = promisify(execFile);
async function aws(...args) {
  const { stdout: out } = await run(
    "aws",
    [...args, "--profile", opt.profile, "--region", opt.region, "--output", "json"],
    {
      encoding: "utf8",
      maxBuffer: 1 << 30,
      // Without UTF-8 the CLI stops on Windows at the "▲" in the Next.js banner.
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", AWS_CLI_OUTPUT_ENCODING: "UTF-8", AWS_PAGER: "",
        // CloudWatch Logs has a low request limit, so wait and retry when it throttles.
        AWS_RETRY_MODE: "standard", AWS_MAX_ATTEMPTS: "8" },
    },
  );
  return out.trim() ? JSON.parse(out) : {};
}

// One failed secondary source must not hide the others.
async function attempt(label, fn) {
  try {
    return await fn();
  } catch (e) {
    console.log(`UNAVAILABLE ${label}: ${String(e.stderr || e.message).trim().split("\n").pop()}`);
    return undefined;
  }
}

const getEvents = async (from, to) =>
  (await aws("logs", "filter-log-events", "--log-group-name", opt.group,
    "--start-time", String(from), "--end-time", String(to))).events ?? [];

process.on("uncaughtException", (e) => {
  console.error(`FAILED: ${String(e.stderr || e.stack).trim()}`);
  process.exit(1);
});

section("Window");
console.log(`${iso(since)} .. ${iso(until)}`);
const info = (await aws("logs", "describe-log-groups", "--log-group-name-prefix", opt.group))
  .logGroups.find((g) => g.logGroupName === opt.group);
if (!info) {
  console.error(`Log group ${opt.group} does not exist in ${opt.region}.`);
  process.exit(1);
}
const oldest = info.retentionInDays ? Date.now() - info.retentionInDays * DAY : 0;
console.log(`retention: ${info.retentionInDays ?? "unlimited"} days`);
if (since < oldest) console.log(`WARNING: AWS no longer has the logs before ${iso(oldest)}`);

const baseFrom = Math.max(oldest, since - 30 * DAY);
// Independent calls run at the same time. Each one is a separate CLI process.
const [events, base] = await Promise.all([
  getEvents(since, until),
  baseFrom < since ? getEvents(baseFrom, since - 1) : [],
]);
mkdirSync(opt.out, { recursive: true });
const save = (name, list) => {
  const file = join(opt.out, name);
  writeFileSync(file, list.map((e) => `${iso(e.timestamp)} ${e.logStreamName.slice(0, 12)} ${mask(e.message)}`).join("\n"));
  return file;
};
console.log(`window events: ${events.length}, saved in ${save("window.log", events)}`);
console.log(`baseline events: ${base.length}, saved in ${save("baseline.log", base)}`);

const records = joinPageErrors(toRecords(events));
const baseRecords = joinPageErrors(toRecords(base));
const known = new Set(group(baseRecords).map((g) => g.key));
// Runs use both ranges: the run before a start can be older than the window.
const runs = findRuns(toRecords([...base, ...events]));

section("Errors and warnings in the window (JSON events, without api.request)");
print(groupLines(records.filter(isProblem), 40, known));

section("Plain text in the window (Prisma, Next.js and some app errors)");
const plain = records.filter((r) => !r.json);
if (plain.length <= 60) print(plain.length ? plain.map((r) => `${iso(r.t)}  ${mask(r.text).trimEnd()}`) : ["none"]);
else print(groupLines(plain, 40, known));

section("API requests in the window");
print(requestLines(records));

section("Business events in the window");
print(businessLines(records, until));

section("App health in the window");
print(healthLines(runs, since, until));
const current = runs.at(-1);
if (current) console.log(`latest run: started ${current.start ? iso(current.start) : "before the available logs"}, ${versionText(current)}`);

section(baseFrom < since ? `Baseline: ${iso(baseFrom)} .. ${iso(since)}` : "Baseline: no older logs available");
print(groupLines(baseRecords.filter((r) => !r.json || isProblem(r)), 25));
console.log(`API requests: ${requestLines(baseRecords)[0]}`);
console.log("starts:", runs.filter((r) => r.start < since).map((r) => iso(r.start)).join(", ") || "none");

section("App starts in the window");
const starts = runs.filter((r) => r.start >= since);
if (!starts.length) console.log("none");
const streams = await attempt("log streams", async () =>
  (await aws("logs", "describe-log-streams", "--log-group-name", opt.group,
    "--order-by", "LastEventTime", "--descending", "--max-items", "50")).logStreams) ?? [];
for (const s of starts) {
  const stream = streams.find((x) => x.logStreamName === s.stream);
  const kind = !stream ? "container age unknown"
    : s.start - stream.creationTime < 10 * 60e3 ? "NEW container (deployment or recreate)"
    : `SAME container restarted (created ${iso(stream.creationTime)})`;
  print([`${iso(s.start)}  ${s.stream.slice(0, 12)}  ${kind}`, ...[versionText(s), ...previousEnd(runs, s)].map((l) => `  ${l}`)]);
}
await attempt("pipeline log", async () => {
  const last = (await aws("logs", "describe-log-streams", "--log-group-name", opt.pipeline,
    "--order-by", "LastEventTime", "--descending", "--max-items", "1")).logStreams?.[0];
  console.log(`last pipeline activity: ${last ? iso(last.lastEventTimestamp) : "none"}`);
});

if (starts.length) {
  const id = await attempt("EC2 instance", async () => {
    const i = (await aws("ec2", "describe-instances", "--filters", `Name=tag:Name,Values=${opt.instance}`))
      .Reservations.flatMap((r) => r.Instances).find((x) => x.State.Name !== "terminated");
    if (i) console.log(`server: ${i.InstanceId} ${i.InstanceType} ${i.State.Name}, launched ${i.LaunchTime}`);
    else console.log(`UNAVAILABLE EC2 instance: no server has the Name tag ${opt.instance}`);
    return i?.InstanceId;
  });
  const metric = async (name, stat, from, to, period) =>
    ((await aws("cloudwatch", "get-metric-statistics", "--namespace", "AWS/EC2", "--metric-name", name,
      "--dimensions", `Name=InstanceId,Value=${id}`, "--start-time", iso(from), "--end-time", iso(to),
      "--period", String(period), "--statistics", stat)).Datapoints ?? [])
      .map((d) => ({ t: Date.parse(d.Timestamp), v: d[stat] })).sort((a, b) => a.t - b.t);

  if (id) {
    for (const s of starts.slice(-3)) {
      const from = Math.floor((s.start - 30 * 60e3) / 300e3) * 300e3;
      const to = from + 55 * 60e3;
      section(`Server near the start at ${iso(s.start)}`);
      await attempt("metrics", async () => {
        const mb = (list) => list.map((d) => ({ ...d, v: d.v / 1e6 }));
        const [cpu, disk, net, status] = await Promise.all([
          metric("CPUUtilization", "Maximum", from, to, 300),
          metric("EBSReadBytes", "Sum", from, to, 300),
          metric("NetworkIn", "Sum", from, to, 300),
          metric("StatusCheckFailed", "Maximum", from, to, 300),
        ]);
        const cols = {
          "cpu max %": cpu,
          "disk read MB": mb(disk),
          "net in MB": mb(net),
          "status failed": status,
        };
        console.log(["time (UTC)", ...Object.keys(cols)].join(" | "));
        for (let t = from; t < to; t += 300e3)
          console.log([iso(t).slice(0, 16), ...Object.values(cols).map((c) => c.find((d) => d.t === t)?.v.toFixed(1) ?? "-")].join(" | "));
      });
      await attempt("AWS API activity", async () => {
        const trail = (await aws("cloudtrail", "lookup-events", "--start-time", iso(from), "--end-time", iso(to))).Events ?? [];
        const beats = trail.filter((e) => e.EventName === "UpdateInstanceInformation" && e.Username === id)
          .map((e) => iso(Date.parse(e.EventTime)).slice(11, 19)).sort();
        console.log(`SSM heartbeats: ${beats.join(", ") || "none"}`);
        const writes = trail.filter((e) => e.ReadOnly === "false" && e.EventName !== "UpdateInstanceInformation");
        console.log("AWS changes:", writes.map((e) => `${iso(Date.parse(e.EventTime))} ${e.EventName} by ${mask(e.Username ?? "?")}`).join("; ") || "none");
      });
    }
    section("Highest hourly disk reads, 14 days up to the end of the window");
    await attempt("disk history", async () => {
      const end = Math.ceil(until / HOUR) * HOUR;
      for (const d of (await metric("EBSReadBytes", "Sum", end - 14 * DAY, end, 3600)).sort((a, b) => b.v - a.v).slice(0, 5))
        console.log(`${iso(d.t)}  ${(d.v / 1e9).toFixed(2)} GB`);
    });
  }
}

section(`Site now: ${opt.url}`);
for (let i = 0; i < 3; i++) {
  const t = Date.now();
  try {
    const r = await fetch(opt.url, { signal: AbortSignal.timeout(20e3) });
    await r.arrayBuffer();
    console.log(`${r.status} in ${Date.now() - t} ms`);
  } catch (e) {
    console.log(`FAILED ${e.cause?.code ?? e.message}`);
  }
}
