import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { createTypeRankServer, UserState } from "../server.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class WsClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.messages = [];
    this.waiters = [];
    this.closed = false;
    this.closeInfo = null;
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
    this.ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(message)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    this.ws.on("close", (code) => {
      this.closed = true;
      this.closeInfo = { code };
    });
  }
  send(message) {
    this.ws.send(JSON.stringify(message));
  }
  waitFor(predicate, timeoutMs = 3000) {
    const existing = this.messages.find(predicate);
    if (existing) {
      this.messages.splice(this.messages.indexOf(existing), 1);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: (message) => {
          clearTimeout(timer);
          this.messages.splice(this.messages.indexOf(message), 1);
          resolve(message);
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error("timeout waiting for websocket message"));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

test("UserState rolling windows", () => {
  const base = 1_700_000_040_000; // 60 秒境界に揃えた時刻
  const user = new UserState("abcdef1234567890");
  user.add(10, base);
  assert.deepEqual(user.counts(base), {
    60: 10,
    300: 10,
    1800: 10,
    3600: 10,
    86400: 10,
  });

  user.add(5, base + 10_000);
  const at10 = user.counts(base + 10_000);
  assert.equal(at10[60], 15);
  assert.equal(at10[300], 15);

  // 最初の 10 は 60 秒を過ぎて消え、10 秒後の 5 だけが残る
  const at66 = user.counts(base + 66_000);
  assert.equal(at66[60], 5);
  assert.equal(at66[300], 15);
  assert.equal(at66[3600], 15);
  // さらに 10 秒経つと 1 分窓は 0
  const at76 = user.counts(base + 76_000);
  assert.equal(at76[60], 0);
  assert.equal(at76[300], 15);

  // 最後の入力から 5 分を過ぎると 5 分窓からも消える
  const at316 = user.counts(base + 316_000);
  assert.equal(at316[300], 0);
  assert.equal(at316[1800], 15);
  assert.equal(at316[3600], 15);

  // 1 時間で 1 時間窓から消える
  user.add(20, base + 601_000);
  const at3661 = user.counts(base + 3_661_000);
  assert.equal(at3661[3600], 20);
  assert.equal(at3661[86400], 35);

  // 最後の入力から 24 時間 + 余裕で 24 時間窓から消える
  const at24h = user.counts(base + 601_000 + 86_400_000 + 180_000);
  assert.equal(at24h[86400], 0);
});

test("UserState JSON round trip", () => {
  const base = 1_700_000_040_000;
  const user = new UserState("roundtrip-0001");
  user.nickname = "Alice";
  user.add(12, base);
  user.add(7, base + 65_000);
  const restored = UserState.fromJSON(JSON.parse(JSON.stringify(user.toJSON(base + 65_000))));
  assert.ok(restored);
  assert.equal(restored.nickname, "Alice");
  assert.deepEqual(restored.counts(base + 65_000), user.counts(base + 65_000));
});

async function waitClosed(client, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!client.closed && Date.now() < deadline) {
    await sleep(15);
  }
  assert.equal(client.closed, true, "expected socket to be closed");
}

test("WebSocket leaderboard, nickname, rate limit and leave", async () => {
  const server = createTypeRankServer({
    host: "127.0.0.1",
    port: 0,
    broadcastIntervalMs: 40,
    minTickIntervalMs: 0,
    persistence: false,
    log: () => {},
  });
  const info = await server.listen();
  const url = `ws://127.0.0.1:${info.port}/ws`;
  const alice = new WsClient(url);
  const bob = new WsClient(url);
  try {
    await Promise.all([alice.opened, bob.opened]);

    alice.send({ type: "hello", clientId: "alice-client-0001", nickname: "Alice" });
    bob.send({ type: "hello", clientId: "bob-client-0002", nickname: "Bob" });
    const aliceHello = await alice.waitFor((m) => m.type === "hello");
    const bobHello = await bob.waitFor((m) => m.type === "hello");
    assert.equal(aliceHello.nickname, "Alice");
    assert.equal(bobHello.nickname, "Bob");
    assert.deepEqual(aliceHello.windows, [60, 300, 1800, 3600, 86400]);

    alice.send({ type: "tick", delta: 10 });
    bob.send({ type: "tick", delta: 4 });

    const board = await alice.waitFor(
      (m) => m.type === "leaderboard" && m.boards["60"].top.length === 2
    );
    assert.equal(board.boards["60"].total, 2);
    assert.deepEqual(board.boards["60"].top, [
      { rank: 1, nickname: "Alice", count: 10 },
      { rank: 2, nickname: "Bob", count: 4 },
    ]);
    assert.equal(board.boards["300"].top[0].count, 10);
    assert.equal(board.boards["86400"].top[1].count, 4);

    const aliceMe = await alice.waitFor(
      (m) => m.type === "me" && m.me["60"]?.rank === 1 && m.me["60"]?.count === 10
    );
    assert.deepEqual(aliceMe.me["60"], { rank: 1, count: 10 });
    const bobMe = await bob.waitFor(
      (m) => m.type === "me" && m.me["60"]?.rank === 2 && m.me["60"]?.count === 4
    );
    assert.deepEqual(bobMe.me["60"], { rank: 2, count: 4 });

    // 不正な delta は無視される
    alice.send({ type: "tick", delta: -100 });
    alice.send({ type: "tick", delta: "oops" });
    await sleep(90);
    assert.equal(server.getUser("alice-client-0001").counts(Date.now())["60"], 10);

    // 上限 (300) に丸められる
    alice.send({ type: "tick", delta: 9999 });
    await sleep(90);
    assert.equal(server.getUser("alice-client-0001").counts(Date.now())["60"], 310);

    // ニックネームはサニタイズされる
    alice.send({ type: "setNickname", nickname: "  Alice   2  " });
    const nickAck = await alice.waitFor((m) => m.type === "nickname");
    assert.equal(nickAck.nickname, "Alice 2");
    const updated = await bob.waitFor(
      (m) =>
        m.type === "leaderboard" &&
        m.boards["60"].top.some((entry) => entry.nickname === "Alice 2")
    );
    assert.equal(updated.boards["60"].top[0].count, 310);

    // leave でランキングから消える
    alice.send({ type: "leave" });
    await alice.waitFor((m) => m.type === "left");
    assert.equal(server.getUser("alice-client-0001"), undefined);
    const afterLeave = await bob.waitFor(
      (m) => m.type === "leaderboard" && m.boards["60"].total === 1
    );
    assert.equal(afterLeave.boards["60"].top[0].nickname, "Bob");

    // health endpoint
    const health = await fetch(`http://127.0.0.1:${info.port}/health`).then((r) =>
      r.json()
    );
    assert.equal(health.ok, true);
    assert.equal(health.players, 1);
    assert.equal(health.connections, 2);

    // 不正な clientId は拒否
    const evil = new WsClient(url);
    await evil.opened;
    evil.send({ type: "hello", clientId: "x", nickname: "evil" });
    const error = await evil.waitFor((m) => m.type === "error");
    assert.match(error.message, /invalid clientId/);
    await sleep(50);
    assert.equal(evil.closed, true);
    evil.close();
  } finally {
    alice.close();
    bob.close();
    await server.close();
  }
});

test("server persists users across restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "typerank-test-"));
  const dataFile = path.join(dir, "state.json");
  const create = () =>
    createTypeRankServer({
      host: "127.0.0.1",
      port: 0,
      broadcastIntervalMs: 40,
      minTickIntervalMs: 0,
      dataFile,
      log: () => {},
    });

  try {
    const first = create();
    let info = await first.listen();
    let client = new WsClient(`ws://127.0.0.1:${info.port}/ws`);
    await client.opened;
    client.send({ type: "hello", clientId: "persist-client-01", nickname: "Persist" });
    await client.waitFor((m) => m.type === "hello");
    client.send({ type: "tick", delta: 15 });
    await client.waitFor((m) => m.type === "leaderboard" && m.boards["60"].top.length === 1);
    client.close();
    await sleep(40);
    await first.close();
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(dataFile).mode & 0o777, 0o600);
    }

    const second = create();
    info = await second.listen();
    const restored = second.getUser("persist-client-01");
    assert.ok(restored);
    assert.equal(restored.nickname, "Persist");
    assert.equal(restored.counts(Date.now())["60"], 15);
    client = new WsClient(`ws://127.0.0.1:${info.port}/ws`);
    await client.opened;
    client.send({ type: "hello", clientId: "persist-client-01", nickname: "" });
    const hello = await client.waitFor((m) => m.type === "hello");
    assert.equal(hello.nickname, "Persist");
    const board = await client.waitFor((m) => m.type === "leaderboard");
    assert.equal(board.boards["60"].top[0].count, 15);
    client.close();
    await second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
