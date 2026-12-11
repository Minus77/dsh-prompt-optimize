import assert from "node:assert/strict";
import test from "node:test";

import { auditFidelity } from "../src/fidelity.js";

const pairs = (result) => result.missing.map((row) => `${row.kind}:${row.value}`);

test("returns the documented shape and keeps every token of an unchanged draft", () => {
  const draft = [
    "帮我写一篇 300 字的产品公告，版本 4.1，接口 v2，10:30 上线，2026-12-11 发布。",
    "链接 https://example.com/a?id=42，联系 release@example.com。",
    "要求：「不要编造功能」，字段 user_id、order.total、api/v2/users，配置 config.yaml，用 readFileSync 读取，AI 生成。",
  ].join("\n");
  const rewrite = [
    "目标：写一篇 300 字公告，版本 4.1 与接口 v2，2026-12-11 发布，10:30 上线。",
    "链接 https://example.com/a?id=42，邮箱 release@example.com。",
    "保留「不要编造功能」，字段 user_id、order.total、api/v2/users，配置 config.yaml，用 readFileSync 读取，AI 生成。",
  ].join("\n");

  const result = auditFidelity(draft, rewrite);
  assert.deepEqual(Object.keys(result).sort(), ["checked", "missing", "ok", "truncated"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
  assert.equal(result.truncated, false);
  assert.ok(result.checked > 10);
});

test("reports numbers and numeric identifiers that disappear", () => {
  const result = auditFidelity("控制在 300 字，版本 4.1，接口 v2", "控制在合理篇幅，版本不变，接口不变");
  assert.equal(result.ok, false);
  assert.deepEqual(pairs(result), ["number:300", "number:4.1", "identifier:v2"]);
});

test("reports dates and times that disappear, keeps the ones left", () => {
  const dropped = auditFidelity("2026-12-11 10:30 上线", "近期上线");
  assert.deepEqual(pairs(dropped), ["date:2026-12-11", "date:10:30"]);

  const kept = auditFidelity("2026-12-11 10:30 上线", "2026-12-11 上线");
  assert.deepEqual(pairs(kept), ["date:10:30"]);
});

test("reports a dropped URL or email without swallowing punctuation", () => {
  const result = auditFidelity(
    "见 https://example.com/a?id=42，然后发 release@example.com。",
    "见文档后发邮件。",
  );
  assert.deepEqual(pairs(result), ["url:https://example.com/a?id=42", "url:release@example.com"]);

  const period = auditFidelity("见 https://example.com/a.", "见文档");
  assert.deepEqual(pairs(period), ["url:https://example.com/a"]);
});

test("quoted spans must survive as a whole, in any quote style", () => {
  const before =
    '「不要编造功能」，然后 “保持简洁”，再 "keep it short"，还有 \'精确\'，命令 `npm test`。';
  const result = auditFidelity(before, "要求清晰。");
  assert.deepEqual(pairs(result), [
    "quoted:不要编造功能",
    "quoted:保持简洁",
    "quoted:keep it short",
    "quoted:精确",
    "quoted:npm test",
  ]);

  const restyled = auditFidelity("「保持简洁」", "“保持简洁”");
  assert.deepEqual(pairs(restyled), []);
  assert.equal(restyled.ok, true);
});

test("skips quoted spans shorter than two characters", () => {
  const result = auditFidelity("「a」和「ab」", "无");
  assert.deepEqual(pairs(result), ["quoted:ab"]);
});

test("reports identifiers that carry a signal and ignores plain prose", () => {
  const before = "用 user_id、config.yaml、api/v2/users、gpt4、readFileSync、AI、HTTP 生成结果。";
  const kept = auditFidelity(
    before,
    "先读 config.yaml，再看 user_id，走 api/v2/users，模型 gpt4，用 readFileSync 读，AI 与 HTTP 都保留。",
  );
  assert.deepEqual(pairs(kept), []);

  const dropped = auditFidelity(before, "用字段生成结果。");
  assert.deepEqual(pairs(dropped), [
    "identifier:user_id",
    "identifier:config.yaml",
    "identifier:api/v2/users",
    "identifier:gpt4",
    "identifier:readFileSync",
    "identifier:AI",
    "identifier:HTTP",
  ]);
});

test("plain English prose, contractions and dotted abbreviations are not facts", () => {
  const result = auditFidelity(
    "It's fine, e.g. don't add more. Write a clear prompt.",
    "That is fine, for example do not add more. Make the draft clearer.",
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
});

test("deduplicates a repeated token by kind and value", () => {
  const before = "300 字，300 字；user_id、user_id；https://x.dev、https://x.dev";
  const result = auditFidelity(before, "无");
  assert.deepEqual(pairs(result), ["number:300", "identifier:user_id", "url:https://x.dev"]);
});

test("caps missing at eight and marks truncation", () => {
  const before = Array.from({ length: 20 }, (_, index) => String(1000 + index)).join(" ");
  const result = auditFidelity(before, "无");
  assert.equal(result.missing.length, 8);
  assert.equal(result.truncated, true);
  assert.ok(result.checked <= 200);
});

test("caps checked at two hundred and marks truncation", () => {
  const before = Array.from({ length: 250 }, (_, index) => String(1000 + index)).join(" ");
  const result = auditFidelity(before, before);
  assert.equal(result.checked, 200);
  assert.deepEqual(result.missing, []);
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
});

test("an empty rewrite loses every eligible token", () => {
  const result = auditFidelity("300 字，见 https://example.com，要求「不要编造功能」", "");
  assert.equal(result.ok, false);
  assert.deepEqual(pairs(result), [
    "number:300",
    "url:https://example.com",
    "quoted:不要编造功能",
  ]);
  assert.equal(result.checked, 3);
  assert.equal(result.truncated, false);
});

test("Chinese prose with no checkable facts stays clean", () => {
  const before = "帮我写一封给老用户的公告，语气客气，说明项目延期两周，不要夸张。";
  const after = "请写一份面向老用户的公告，语气客气，说明项目延期两周，避免夸张。";
  const result = auditFidelity(before, after);
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
  assert.equal(result.checked, 0);
});

test("a 60k input is checked without exploding", () => {
  const chunk =
    "请把这段改写得更清楚：保留 300 字和 2026-12-11，字段 user_id，链接 https://example.com/a?id=42，引用「不要编造功能」。\n";
  const before = chunk.repeat(Math.ceil(60_000 / chunk.length)).slice(0, 60_000);
  const cases = [before, "a".repeat(60_000), "「".repeat(60_000), "https://".repeat(6_000)];

  const started = process.hrtime.bigint();
  for (const input of cases) {
    const result = auditFidelity(input, input.slice(0, 30_000));
    assert.equal(typeof result.ok, "boolean");
    assert.ok(result.missing.length <= 8);
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 1000, `four 60k audits took ${elapsedMs.toFixed(1)}ms`);
});
