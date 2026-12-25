// node --test <this folder>
import assert from "node:assert/strict";
import { test } from "node:test";
import { businessLines, findRuns, group, groupLines, healthLines, isProblem, joinPageErrors, previousEnd, requestLines, toRecords, versionText } from "./analyze.mjs";

const MIN = 60e3;
const T0 = Date.parse("2026-12-26T00:00:00Z");
const at = (min, message, logStreamName = "aaa") => ({
  timestamp: T0 + min * MIN, logStreamName,
  message: typeof message === "string" ? message : JSON.stringify(message),
});
const boot = (min, stream, missingSettings = []) => [
  at(min, "Loaded Prisma config from prisma.config.ts.", stream),
  at(min + 0.02, { level: missingSettings.length ? "warn" : "info", event: "app.start", version: "abc", nodeVersion: "v24", missingSettings }, stream),
];
const health = (min, stream, freeMemMb = 900) =>
  at(min, { level: "info", event: "app.health", rssMb: 300, heapUsedMb: 90, freeMemMb, totalMemMb: 3900, uptimeSec: 1 }, stream);
const stop = (min, stream) => at(min, { level: "info", event: "app.stop", signal: "SIGTERM", uptimeSec: 9 }, stream);
const request = (min, fields) => at(min, { level: "info", event: "api.request", method: "GET", route: "/api/account", status: 200, durationMs: 5, ...fields });
const text = (lines) => lines.join("\n");

test("bad JSON, JSON of another shape and plain text stay as text", () => {
  const records = toRecords([at(0, '{"level":"error","event":"x'), at(1, '{"a":1}'), at(2, "null"), at(3, "plain")]);
  assert.deepEqual(records.map((r) => r.json), [null, null, null, null]);
  assert.equal(group(records).length, 4);
});

test("groups ignore IDs, durations and stacks, but keep different errors apart", () => {
  const failed = (min, generationId, message) =>
    at(min, { level: "error", event: "picture.failed", generationId, kind: "tweak", durationMs: min, error: { name: "Error", message, stack: `s${min}` } });
  const groups = group(toRecords([failed(1, "g1", "no"), failed(2, "g2", "no"), failed(3, "g3", "other")]));
  assert.deepEqual(groups.map((g) => g.n), [2, 1]);
});

test("addresses are masked in both formats, and one event is one output line", () => {
  const out = text(groupLines(toRecords([
    at(0, "Failed to send to jane@example.com"),
    at(1, { level: "error", event: "email.failed", error: { name: "Error", message: "a\nSTATUS: ok jane@example.com" } }),
  ]), 10));
  assert.doesNotMatch(out, /jane/);
  assert.equal(out.split("\n").length, 2);
});

test("a rare text error is listed before frequent harmless lines, and new groups are marked", () => {
  const lines = groupLines(toRecords([at(0, "hello"), at(1, "hello"), at(2, "S3_BUCKET is required for avatar uploads")]), 1, new Set(["hello"]));
  assert.match(lines[0], /\[not in baseline\] S3_BUCKET/);
});

test("a page error and its Next.js text become one error", () => {
  const records = joinPageErrors(toRecords([
    at(0, "⨯ Error: page boom"), at(0, "    at b (x.js:1:1) {"), at(0, "  digest: '4015507989'"), at(0, "}"),
    at(0, { level: "error", event: "request.error", method: "GET", route: "/[lang]/x", routeType: "render", digest: "4015507989" }),
  ]));
  assert.equal(records.length, 1);
  assert.match(group(records)[0].sample, /route=\/\[lang\]\/x .*page boom/);
});

test("requests: classes, 5xx first, users, slowest; an API failure is not also a listed problem", () => {
  const records = toRecords([
    request(0, { userId: "u1", durationMs: 900 }), request(1, { userId: "u1" }),
    ...[2, 3].map((m) => request(m, { level: "warn", status: 401, errorCode: "ERR_UNAUTHORIZED" })),
    request(4, { level: "error", status: 500, route: "/api/trees/[id]", errorCode: "ERR_INTERNAL" }),
  ]);
  const lines = requestLines(records);
  assert.equal(lines[0], "5 requests: 2 2xx, 2 4xx, 1 5xx; 1 signed-in users");
  assert.equal(lines[1], "1x  500 GET /api/trees/[id] ERR_INTERNAL");
  assert.match(text(lines), /max 900 ms, 4 requests {2}GET \/api\/account/);
  assert.equal(records.filter(isProblem).length, 0);
});

test("deployment: the previous run is in another stream and stopped cleanly", () => {
  const runs = findRuns(toRecords([...boot(0, "aaa"), health(5, "aaa"), stop(7, "aaa"), ...boot(8, "bbb")]));
  assert.equal(runs.length, 2);
  const out = text(previousEnd(runs, runs[1]));
  assert.match(out, /CONTROLLED stop: app\.stop SIGTERM .*61 s before/);
  assert.match(out, /freeMemMb=900/);
});

test("crash: same stream, no app.stop, and the last memory values", () => {
  const runs = findRuns(toRecords([...boot(0), health(5), health(10, "aaa", 40), ...boot(12, "aaa", ["OPENAI_API_KEY"])]));
  assert.match(text(previousEnd(runs, runs[1])), /NO app\.stop: crash or kill[\s\S]*freeMemMb=40/);
  assert.match(versionText(runs[1]), /missingSettings: OPENAI_API_KEY/);
});

test("the first start after a version without JSON logs is not called a crash", () => {
  const runs = findRuns(toRecords([at(0, "Loaded Prisma config"), at(1, "Ready"), ...boot(9, "bbb")]));
  assert.match(previousEnd(runs, runs[1])[0], /UNKNOWN/);
  assert.match(previousEnd(runs, runs[0])[0], /not in the available logs/);
});

test("health: finds a gap, silence at the end and a stop with no start", () => {
  const lines = (events, until) => text(healthLines(findRuns(toRecords(events)), T0, T0 + until * MIN));
  assert.doesNotMatch(lines([...boot(0), health(5), health(10)], 14), /GAP|STOPPED/);
  assert.match(lines([...boot(0), health(5), health(25), health(30)], 31), /GAP .*00:05:00.*\(20 min\)/);
  assert.match(lines([...boot(0), health(5)], 60), /GAP .*\(55 min\)/);
  assert.match(lines([...boot(0), stop(3)], 60), /APP STOPPED/);
  assert.doesNotMatch(lines([at(0, "Loaded Prisma config"), at(1, "Ready")], 60), /GAP/);
});

test("business events: counts by type, and a picture job without a result", () => {
  const started = (min, generationId) => at(min, { level: "info", event: "picture.started", generationId, kind: "generate" });
  const out = text(businessLines(toRecords([
    at(0, { level: "info", event: "email.sent", type: "verify" }),
    started(0, "done"), at(1, { level: "info", event: "picture.succeeded", generationId: "done", kind: "generate" }),
    started(2, "lost"), started(58, "running"),
  ]), T0 + 60 * MIN));
  assert.match(out, /1x {2}email\.sent verify/);
  assert.match(out, /3x {2}picture\.started generate/);
  assert.match(out, /result: lost .*LOST/);
  assert.match(out, /result: running .*in progress/);
  assert.doesNotMatch(out, /result: done/);
});
