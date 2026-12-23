import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { createTypeRankServer } from "../server/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

async function loadRankClient() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "typerank-e2e-"));
  try {
    const outfile = path.join(dir, "rankClient.cjs");
    await esbuild.build({
      entryPoints: [path.join(root, "src/rankClient.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile,
      logLevel: "silent",
    });
    return createRequire(import.meta.url)(outfile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function waitFor(check, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timeout: ${message}`);
}

test("RankClient end-to-end against the real WebSocket server", async () => {
  const { RankClient, normalizeServerUrl } = await loadRankClient();
  const server = createTypeRankServer({
    host: "127.0.0.1",
    port: 0,
    broadcastIntervalMs: 40,
    minTickIntervalMs: 0,
    persistence: false,
    log: () => {},
  });
  const info = await server.listen();
  const serverUrl = normalizeServerUrl(`http://127.0.0.1:${info.port}`);
  assert.equal(serverUrl, `ws://127.0.0.1:${info.port}/ws`);

  const connections = [];
  const helloNicknames = [];
  const nicknameAcks = [];
  const leaderboards = [];
  const meMessages = [];
  const serverErrors = [];
  let onlineResolve;
  const online = new Promise((resolve) => {
    onlineResolve = resolve;
  });

  const client = new RankClient({
    onConnection(state, error) {
      connections.push({ state, error });
      if (state === "online") onlineResolve();
    },
    onHello(nickname) {
      helloNicknames.push(nickname);
    },
    onNickname(nickname) {
      nicknameAcks.push(nickname);
    },
    onLeaderboard(boards, at) {
      leaderboards.push({ boards, at });
    },
    onMe(me, at) {
      meMessages.push({ me, at });
    },
    onServerError(message) {
      serverErrors.push(message);
    },
  });

  const options = {
    enabled: true,
    serverUrl,
    clientId: "e2e-client-0001",
    nickname: "E2E",
  };

  try {
    client.configure(options);
    assert.equal(client.currentConnection, "connecting");
    await online;
    await waitFor(() => helloNicknames.includes("E2E"), "hello nickname");

    assert.equal(client.send({ type: "tick", delta: 7 }), true);
    await waitFor(
      () =>
        leaderboards.find(
          (entry) =>
            entry.boards["60"].top.length === 1 &&
            entry.boards["60"].top[0].count === 7
        ),
      "leaderboard reflects tick"
    );
    const boardEntry = leaderboards.at(-1).boards;
    assert.deepEqual(boardEntry["60"].top[0], {
      rank: 1,
      nickname: "E2E",
      count: 7,
    });
    assert.equal(boardEntry["86400"].total, 1);
    await waitFor(
      () =>
        meMessages.find(
          (entry) => entry.me["60"]?.rank === 1 && entry.me["60"]?.count === 7
        ),
      "me rank reflects tick"
    );

    const user = server.getUser("e2e-client-0001");
    assert.ok(user);
    assert.equal(user.counts(Date.now())["60"], 7);

    client.setNickname("  E2E   2  ");
    await waitFor(() => nicknameAcks.includes("E2E 2"), "nickname ack");
    await waitFor(
      () => leaderboards.at(-1).boards["60"].top[0]?.nickname === "E2E 2",
      "leaderboard reflects nickname"
    );

    // 無効化すると leave が送られ、サーバーからユーザーが削除される
    client.configure({ ...options, enabled: false });
    assert.equal(client.currentConnection, "disabled");
    await waitFor(
      () => server.getUser("e2e-client-0001") === undefined,
      "leave removes user"
    );
    assert.deepEqual(serverErrors, []);
  } finally {
    client.dispose();
    await server.close();
  }
});

test("RankClient reports unconfigured and offline states", async () => {
  const { RankClient, normalizeServerUrl } = await loadRankClient();
  const connections = [];

  const unconfigured = new RankClient({
    onConnection(state, error) {
      connections.push({ state, error });
    },
    onHello() {},
    onNickname() {},
    onLeaderboard() {},
    onMe() {},
  });
  try {
    unconfigured.configure({
      enabled: true,
      serverUrl: null,
      clientId: "offline-client-01",
      nickname: "Offline",
    });
    assert.equal(unconfigured.currentConnection, "unconfigured");
    // 接続先がないときの送信は失敗を返す
    assert.equal(unconfigured.send({ type: "tick", delta: 1 }), false);

    unconfigured.configure({
      enabled: true,
      serverUrl: normalizeServerUrl("ws://127.0.0.1:1"),
      clientId: "offline-client-01",
      nickname: "Offline",
    });
    await waitFor(
      () => unconfigured.currentConnection === "offline",
      "offline after failed connect",
      5000
    );
    unconfigured.configure({
      enabled: false,
      serverUrl: null,
      clientId: "offline-client-01",
      nickname: "Offline",
    });
    assert.equal(unconfigured.currentConnection, "disabled");
  } finally {
    unconfigured.dispose();
  }
});
