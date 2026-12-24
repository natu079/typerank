import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "typerank-unit-"));
const counterBundle = path.join(tempDir, "rollingCounter.js");
const rankBundle = path.join(tempDir, "rankClient.js");

try {
  await esbuild.build({
    entryPoints: [
      path.join(root, "src/rollingCounter.ts"),
      path.join(root, "src/rankClient.ts"),
      path.join(root, "src/protocol.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "cjs",
    outdir: tempDir,
    logLevel: "silent",
    entryNames: "[name]",
  });

  const require = createRequire(import.meta.url);
  const { countKeyLikeChanges, RollingCounter } = require(counterBundle);
  const { normalizeServerUrl } = require(rankBundle);

  // キー入力の近似カウント
  assert.equal(countKeyLikeChanges([{ text: "a", rangeLength: 0 }]), 1);
  assert.equal(countKeyLikeChanges([{ text: "ab", rangeLength: 0 }]), 2);
  assert.equal(countKeyLikeChanges([{ text: "\n", rangeLength: 0 }]), 1);
  assert.equal(countKeyLikeChanges([{ text: "", rangeLength: 1 }]), 1);
  assert.equal(countKeyLikeChanges([{ text: "", rangeLength: 2 }]), 1);
  assert.equal(countKeyLikeChanges([{ text: "", rangeLength: 5 }]), 0);
  assert.equal(countKeyLikeChanges([{ text: "hello", rangeLength: 0 }]), 0);
  assert.equal(countKeyLikeChanges([{ text: "", rangeLength: 0 }]), 0);
  assert.equal(countKeyLikeChanges([{ text: "a", rangeLength: 10 }]), 1);
  assert.equal(
    countKeyLikeChanges([
      { text: "a", rangeLength: 0 },
      { text: "", rangeLength: 1 },
      { text: "pasted text", rangeLength: 0 },
    ]),
    2
  );
  assert.equal(countKeyLikeChanges([{ text: "a", rangeLength: 0 }], 1), 0);
  assert.equal(countKeyLikeChanges([{ text: "a", rangeLength: 0 }], 2), 0);

  // ローリング集計
  const base = 1_700_000_040_000;
  const counter = new RollingCounter();
  counter.add(10, base);
  assert.deepEqual(counter.counts(base), {
    "60": 10,
    "300": 10,
    "1800": 10,
    "3600": 10,
    "86400": 10,
  });
  counter.add(5, base + 10_000);
  assert.equal(counter.counts(base + 10_000)["60"], 15);
  assert.equal(counter.counts(base + 66_000)["60"], 5);
  assert.equal(counter.counts(base + 76_000)["60"], 0);
  assert.equal(counter.counts(base + 76_000)["300"], 15);
  assert.equal(counter.counts(base + 316_000)["300"], 0);
  assert.equal(counter.counts(base + 601_000 + 86_400_000 + 180_000)["86400"], 0);

  // 送信待ちは上限 300、consume/restore/reset
  counter.reset();
  counter.add(250, base);
  assert.equal(counter.consumePending(), 250);
  assert.equal(counter.consumePending(), 0);
  counter.add(100, base);
  counter.add(100, base);
  counter.add(100, base);
  counter.add(100, base);
  assert.equal(counter.consumePending(), 300);
  counter.restorePending(42);
  assert.equal(counter.consumePending(), 42);
  counter.restorePending(500);
  assert.equal(counter.consumePending(), 300);
  counter.reset();
  assert.equal(counter.consumePending(), 0);
  assert.equal(counter.counts(base)["60"], 0);

  const { displayCountsFor } = require(path.join(tempDir, "protocol.js"));
  // 表示数: オンラインはサーバーの me、それ以外はローカル
  const localSample = { "60": 5, "300": 10, "1800": 20, "3600": 30, "86400": 40 };
  const serverSample = {
    "60": { rank: 1, count: 24 },
    "300": null,
    "1800": { rank: 3, count: 99 },
    "3600": null,
    "86400": { rank: 9, count: 240 },
  };
  assert.deepEqual(displayCountsFor("online", serverSample, localSample), {
    "60": 24,
    "300": 0,
    "1800": 99,
    "3600": 0,
    "86400": 240,
  });
  assert.deepEqual(displayCountsFor("online", null, localSample), localSample);
  assert.deepEqual(displayCountsFor("offline", serverSample, localSample), localSample);
  assert.deepEqual(displayCountsFor("connecting", serverSample, localSample), localSample);
  assert.deepEqual(displayCountsFor("unconfigured", null, localSample), localSample);
  assert.deepEqual(displayCountsFor("disabled", null, localSample), localSample);

  // サーバー URL 正規化
  assert.equal(normalizeServerUrl(""), null);
  assert.equal(normalizeServerUrl("   "), null);
  assert.equal(normalizeServerUrl("ftp://example.com/ws"), null);
  assert.equal(normalizeServerUrl("not a url"), null);
  assert.equal(
    normalizeServerUrl("wss://typerank.example.com/ws"),
    "wss://typerank.example.com/ws"
  );
  assert.equal(
    normalizeServerUrl("https://typerank.example.com"),
    "wss://typerank.example.com/ws"
  );
  assert.equal(
    normalizeServerUrl("http://localhost:8787"),
    "ws://localhost:8787/ws"
  );
  assert.equal(
    normalizeServerUrl("ws://127.0.0.1:8787/custom"),
    "ws://127.0.0.1:8787/custom"
  );

  console.log("unit tests passed");
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
