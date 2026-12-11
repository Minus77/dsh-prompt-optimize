import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { OPTIMIZE_ROUTE, apply } from "../src/index.js";

/** Register the plugin against a stub host and hand back its route handlers. */
function createHost(stream) {
  const handlers = new Map();
  apply({
    logger: { warn() {} },
    connection: { requestRejection: () => undefined },
    webServer: {
      register: ({ path, handler }) => {
        handlers.set(path, handler);
        return () => {};
      },
    },
    effect: (register) => {
      register();
    },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      stream: stream ?? (async function* () {}),
    },
    agentDefaultModel: { currentSelection: () => null },
  });
  return handlers;
}

async function withServer(handlers, run) {
  const server = http.createServer((req, res) => handlers.get(req.url)(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test("a body over the cap is refused with 413, not a dropped socket", async () => {
  const handlers = createHost();
  await withServer(handlers, async (base) => {
    const response = await fetch(`${base}${OPTIMIZE_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(1024 * 1024 + 16),
    });
    assert.equal(response.status, 413);
    assert.match((await response.json()).message, /请求体太大/);
  });
});

test("the optimize route rejects a non-JSON content type before reading the body", async () => {
  const handlers = createHost();
  await withServer(handlers, async (base) => {
    const response = await fetch(`${base}${OPTIMIZE_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(response.status, 415);
  });
});

test("the optimize route streams a rewrite and adds a passing fidelity report", async () => {
  const handlers = createHost(async function* () {
    yield { type: "text-delta", text: "目标：写 300 字以内的产品公告。" };
    yield { type: "finish", reason: { kind: "stop" } };
  });
  await withServer(handlers, async (base) => {
    const response = await fetch(`${base}${OPTIMIZE_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        optimizationMode: "user",
        targetPrompt: "写 300 字以内的产品公告",
        templateId: "user-brief",
        provider: "stub",
        model: "stub-model",
      }),
    });
    assert.equal(response.status, 200);
    const rows = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    const done = rows.find((row) => row.type === "done");
    assert.ok(done);
    assert.equal(done.fidelity.ok, true);
    assert.deepEqual(done.fidelity.missing, []);
  });
});

test("the optimize route retries once when the first attempt fails before any delta", async () => {
  let calls = 0;
  const handlers = createHost(async function* () {
    calls += 1;
    if (calls === 1) throw new Error("transient");
    yield { type: "text-delta", text: "目标：写一段公告。" };
    yield { type: "finish", reason: { kind: "stop" } };
  });
  await withServer(handlers, async (base) => {
    const response = await fetch(`${base}${OPTIMIZE_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        optimizationMode: "user",
        targetPrompt: "写一段公告",
        templateId: "user-brief",
        provider: "stub",
        model: "stub-model",
      }),
    });
    assert.equal(response.status, 200);
    const rows = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(calls, 2);
    assert.ok(rows.some((row) => row.type === "done"));
  });
});
