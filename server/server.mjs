import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const WINDOW_SECONDS = [60, 300, 1800, 3600, 86400];
export const WINDOW_KEYS = WINDOW_SECONDS.map(String);

const FINE_BUCKET_SECONDS = 5;
const FINE_BUCKET_COUNT = 720; // 直近 1 時間
const COARSE_BUCKET_SECONDS = 60;
const COARSE_BUCKET_COUNT = 1440; // 直近 24 時間

const TOP_LIMIT = 20;
const MAX_TICK_DELTA = 300;
const MAX_NICKNAME_LENGTH = 20;
const MAX_CLIENT_ID_LENGTH = 64;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_MAX_CONNECTIONS = 500;
const DEFAULT_MAX_USERS = 5000;
const DEFAULT_MESSAGE_WINDOW_MS = 10_000;
const DEFAULT_MAX_MESSAGES_PER_WINDOW = 60;

/** ユーザーごとのローリング集計 */
export class UserState {
  constructor(id) {
    this.id = id;
    this.nickname = "";
    this.fineBuckets = new Int32Array(FINE_BUCKET_COUNT);
    this.fineEpochs = new Int32Array(FINE_BUCKET_COUNT);
    this.coarseBuckets = new Int32Array(COARSE_BUCKET_COUNT);
    this.coarseEpochs = new Int32Array(COARSE_BUCKET_COUNT);
    this.lastSeen = 0;
  }

  add(delta, nowMs) {
    if (!Number.isInteger(delta) || delta <= 0) return;
    const sec = Math.floor(nowMs / 1000);
    const fineEpoch = Math.floor(sec / FINE_BUCKET_SECONDS);
    const fineIdx =
      ((fineEpoch % FINE_BUCKET_COUNT) + FINE_BUCKET_COUNT) %
      FINE_BUCKET_COUNT;
    if (this.fineEpochs[fineIdx] !== fineEpoch) {
      this.fineEpochs[fineIdx] = fineEpoch;
      this.fineBuckets[fineIdx] = 0;
    }
    this.fineBuckets[fineIdx] += delta;

    const coarseEpoch = Math.floor(sec / COARSE_BUCKET_SECONDS);
    const coarseIdx =
      ((coarseEpoch % COARSE_BUCKET_COUNT) + COARSE_BUCKET_COUNT) %
      COARSE_BUCKET_COUNT;
    if (this.coarseEpochs[coarseIdx] !== coarseEpoch) {
      this.coarseEpochs[coarseIdx] = coarseEpoch;
      this.coarseBuckets[coarseIdx] = 0;
    }
    this.coarseBuckets[coarseIdx] += delta;
    this.lastSeen = sec;
  }

  counts(nowMs) {
    const sec = Math.floor(nowMs / 1000);

    const sumFine = (windowSeconds) => {
      const currentEpoch = Math.floor(sec / FINE_BUCKET_SECONDS);
      const cutoff = sec - windowSeconds;
      let total = 0;
      for (
        let i = 0;
        i < FINE_BUCKET_COUNT &&
        (currentEpoch - i + 1) * FINE_BUCKET_SECONDS > cutoff;
        i++
      ) {
        const epoch = currentEpoch - i;
        const idx =
          ((epoch % FINE_BUCKET_COUNT) + FINE_BUCKET_COUNT) %
          FINE_BUCKET_COUNT;
        if (this.fineEpochs[idx] === epoch) total += this.fineBuckets[idx];
      }
      return total;
    };

    const sumCoarse = (windowSeconds) => {
      const currentEpoch = Math.floor(sec / COARSE_BUCKET_SECONDS);
      const cutoff = sec - windowSeconds;
      let total = 0;
      for (
        let i = 0;
        i < COARSE_BUCKET_COUNT &&
        (currentEpoch - i + 1) * COARSE_BUCKET_SECONDS > cutoff;
        i++
      ) {
        const epoch = currentEpoch - i;
        const idx =
          ((epoch % COARSE_BUCKET_COUNT) + COARSE_BUCKET_COUNT) %
          COARSE_BUCKET_COUNT;
        if (this.coarseEpochs[idx] === epoch) total += this.coarseBuckets[idx];
      }
      return total;
    };

    return {
      60: sumFine(60),
      300: sumFine(300),
      1800: sumFine(1800),
      3600: sumFine(3600),
      86400: sumCoarse(86400),
    };
  }

  toJSON(nowMs = Date.now()) {
    const sec = Math.floor(nowMs / 1000);
    const minFineEpoch = Math.floor((sec - 3600) / FINE_BUCKET_SECONDS);
    const minCoarseEpoch = Math.floor((sec - 86400) / COARSE_BUCKET_SECONDS);
    const fine = [];
    for (let i = 0; i < FINE_BUCKET_COUNT; i++) {
      if (this.fineBuckets[i] > 0 && this.fineEpochs[i] >= minFineEpoch) {
        fine.push([this.fineEpochs[i], this.fineBuckets[i]]);
      }
    }
    const coarse = [];
    for (let i = 0; i < COARSE_BUCKET_COUNT; i++) {
      if (
        this.coarseBuckets[i] > 0 &&
        this.coarseEpochs[i] >= minCoarseEpoch
      ) {
        coarse.push([this.coarseEpochs[i], this.coarseBuckets[i]]);
      }
    }
    return {
      id: this.id,
      nickname: this.nickname,
      lastSeen: this.lastSeen,
      fine,
      coarse,
    };
  }

  static fromJSON(data) {
    if (!data || typeof data.id !== "string") return null;
    if (!CLIENT_ID_PATTERN.test(data.id) || data.id.length > MAX_CLIENT_ID_LENGTH) {
      return null;
    }
    const user = new UserState(data.id);
    user.nickname =
      typeof data.nickname === "string"
        ? sanitizeNickname(data.nickname, data.id)
        : sanitizeNickname("", data.id);
    user.lastSeen = Number.isSafeInteger(data.lastSeen) ? data.lastSeen : 0;
    if (Array.isArray(data.fine)) {
      for (const entry of data.fine) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [epoch, count] = entry;
        if (!Number.isInteger(epoch) || !Number.isInteger(count) || count <= 0) {
          continue;
        }
        const idx =
          ((epoch % FINE_BUCKET_COUNT) + FINE_BUCKET_COUNT) %
          FINE_BUCKET_COUNT;
        user.fineEpochs[idx] = epoch;
        user.fineBuckets[idx] = Math.min(count, 2_000_000_000);
      }
    }
    if (Array.isArray(data.coarse)) {
      for (const entry of data.coarse) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [epoch, count] = entry;
        if (!Number.isInteger(epoch) || !Number.isInteger(count) || count <= 0) {
          continue;
        }
        const idx =
          ((epoch % COARSE_BUCKET_COUNT) + COARSE_BUCKET_COUNT) %
          COARSE_BUCKET_COUNT;
        user.coarseEpochs[idx] = epoch;
        user.coarseBuckets[idx] = Math.min(count, 2_000_000_000);
      }
    }
    return user;
  }
}

export function sanitizeNickname(value, fallbackId = "") {
  let name =
    typeof value === "string"
      ? value
          .normalize("NFKC")
          .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g, "")
          .replace(/\s+/g, " ")
          .trim()
      : "";
  name = [...name].slice(0, MAX_NICKNAME_LENGTH).join("").trim();
  if (!name) {
    const suffix = String(fallbackId)
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(-4)
      .padStart(4, "0");
    name = `ゲスト-${suffix}`;
  }
  return name;
}

export function createTypeRankServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 8787;
  const broadcastIntervalMs = Math.max(20, options.broadcastIntervalMs ?? 1000);
  const minTickIntervalMs = Math.max(0, options.minTickIntervalMs ?? 900);
  const maxConnections = Math.max(
    1,
    Math.floor(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS)
  );
  const maxUsers = Math.max(1, Math.floor(options.maxUsers ?? DEFAULT_MAX_USERS));
  const messageWindowMs = Math.max(
    100,
    options.messageWindowMs ?? DEFAULT_MESSAGE_WINDOW_MS
  );
  const maxMessagesPerWindow = Math.max(
    1,
    Math.floor(
      options.maxMessagesPerWindow ?? DEFAULT_MAX_MESSAGES_PER_WINDOW
    )
  );
  const persistence = options.persistence ?? true;
  const dataFile =
    options.dataFile ??
    process.env.TYPERANK_DATA_FILE ??
    path.join(__dirname, "data", "state.json");
  const log = options.log ?? ((...args) => console.log(...args));

  const users = new Map();
  const sockets = new Map();
  let connectedCount = 0;
  let broadcastTimer = null;
  let saveTimer = null;
  let heartbeatTimer = null;

  function loadState() {
    if (!persistence || !existsSync(dataFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(dataFile, "utf8"));
      if (!parsed || !Array.isArray(parsed.users)) return;
      for (const raw of parsed.users) {
        const user = UserState.fromJSON(raw);
        if (user) users.set(user.id, user);
      }
      log(`TypeRank: restored ${users.size} users from ${dataFile}`);
    } catch (error) {
      log(`TypeRank: failed to load state: ${error?.message ?? error}`);
    }
  }

  function saveState() {
    if (!persistence) return;
    try {
      const now = Date.now();
      const payload = {
        version: 1,
        savedAt: now,
        users: [...users.values()].map((user) => user.toJSON(now)),
      };
      const dir = path.dirname(dataFile);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // パーミッション変更不可の環境では作成時モードのみ適用
      }
      const tmp = `${dataFile}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      renameSync(tmp, dataFile);
    } catch (error) {
      log(`TypeRank: failed to save state: ${error?.message ?? error}`);
    }
  }

  function send(ws, payload) {
    if (ws.readyState !== 1) return;
    try {
      ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
    } catch {
      // ignore send errors; close handler cleans up
    }
  }

  function sendError(ws, message) {
    send(ws, { type: "error", message });
  }

  function ensureUser(clientId) {
    let user = users.get(clientId);
    if (!user) {
      user = new UserState(clientId);
      user.nickname = sanitizeNickname("", clientId);
      users.set(clientId, user);
    }
    return user;
  }

  function handleHello(ws, meta, message) {
    if (meta.clientId) return;
    const clientId = message.clientId;
    if (
      typeof clientId !== "string" ||
      clientId.length > MAX_CLIENT_ID_LENGTH ||
      !CLIENT_ID_PATTERN.test(clientId)
    ) {
      sendError(ws, "invalid clientId");
      ws.close(1008, "invalid clientId");
      return;
    }
    if (!users.has(clientId) && users.size >= maxUsers) {
      sendError(ws, "server is busy");
      ws.close(1013, "server busy");
      return;
    }
    const user = ensureUser(clientId);
    if (typeof message.nickname === "string" && message.nickname.trim()) {
      user.nickname = sanitizeNickname(message.nickname, clientId);
    } else if (!user.nickname) {
      user.nickname = sanitizeNickname("", clientId);
    }
    meta.clientId = clientId;
    send(ws, {
      type: "hello",
      nickname: user.nickname,
      serverTime: Date.now(),
      broadcastIntervalMs,
      windows: WINDOW_SECONDS,
    });
    sendSnapshot(ws, meta);
  }

  function handleTick(meta, message, now) {
    if (!meta.clientId) return;
    if (now - meta.lastTickAt < minTickIntervalMs) return;
    const raw = message.delta;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return;
    const delta = Math.min(MAX_TICK_DELTA, Math.floor(raw));
    meta.lastTickAt = now;
    if (delta <= 0) return;
    const user = ensureUser(meta.clientId);
    user.add(delta, now);
  }

  function handleSetNickname(ws, meta, message) {
    if (!meta.clientId) return;
    const user = ensureUser(meta.clientId);
    user.nickname = sanitizeNickname(message.nickname, meta.clientId);
    send(ws, { type: "nickname", nickname: user.nickname });
  }

  function handleLeave(ws, meta) {
    if (!meta.clientId) return;
    users.delete(meta.clientId);
    meta.clientId = null;
    saveState();
    send(ws, { type: "left" });
  }

  function handleMessage(ws, meta, message, now) {
    switch (message.type) {
      case "hello":
        handleHello(ws, meta, message);
        break;
      case "tick":
        handleTick(meta, message, now);
        break;
      case "setNickname":
        handleSetNickname(ws, meta, message);
        break;
      case "leave":
        handleLeave(ws, meta);
        break;
      case "ping":
        send(ws, { type: "pong", at: now });
        break;
      default:
        break;
    }
  }

  function buildBoards(now) {
    const ranked = Object.fromEntries(
      WINDOW_KEYS.map((key) => [key, []])
    );
    for (const user of users.values()) {
      const counts = user.counts(now);
      user._lastCounts = counts;
      for (const key of WINDOW_KEYS) {
        const count = counts[key];
        if (count > 0) {
          ranked[key].push({
            clientId: user.id,
            nickname: user.nickname || sanitizeNickname("", user.id),
            count,
          });
        }
      }
    }

    const boards = {};
    const rankMaps = {};
    for (const key of WINDOW_KEYS) {
      const list = ranked[key];
      list.sort(
        (a, b) => b.count - a.count || a.clientId.localeCompare(b.clientId)
      );
      const rankedList = list.map((entry, index) => ({
        ...entry,
        rank: index + 1,
      }));
      boards[key] = {
        top: rankedList.slice(0, TOP_LIMIT).map(({ rank, nickname, count }) => ({
          rank,
          nickname,
          count,
        })),
        total: rankedList.length,
      };
      rankMaps[key] = new Map(
        rankedList.map((entry) => [
          entry.clientId,
          { rank: entry.rank, count: entry.count },
        ])
      );
    }
    return { boards, rankMaps };
  }

  function sendBoardMessages(ws, meta, boards, rankMaps, now) {
    send(ws, JSON.stringify({ type: "leaderboard", at: now, boards }));
    const me = {};
    for (const key of WINDOW_KEYS) {
      me[key] = rankMaps[key].get(meta.clientId) ?? null;
    }
    send(ws, JSON.stringify({ type: "me", at: now, me }));
  }

  function sendSnapshot(ws, meta) {
    const now = Date.now();
    const { boards, rankMaps } = buildBoards(now);
    sendBoardMessages(ws, meta, boards, rankMaps, now);
  }

  function broadcast() {
    const now = Date.now();
    const { boards, rankMaps } = buildBoards(now);

    for (const [ws, meta] of sockets) {
      if (ws.readyState !== 1 || !meta.clientId) continue;
      sendBoardMessages(ws, meta, boards, rankMaps, now);
    }

    // 24時間窓からも消え、接続もしていないユーザーを掃除
    const activeIds = new Set(
      [...sockets.values()]
        .map((meta) => meta.clientId)
        .filter((id) => typeof id === "string")
    );
    for (const [id, user] of users) {
      if (activeIds.has(id)) continue;
      if ((user._lastCounts?.["86400"] ?? 0) > 0) continue;
      if (user.lastSeen < Math.floor(now / 1000) - 120) {
        users.delete(id);
      }
    }
  }

  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          players: users.size,
          connections: connectedCount,
          windows: WINDOW_SECONDS,
        })
      );
      return;
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("TypeRank server\nWebSocket endpoint: /ws\nHealth: /health\n");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found\n");
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2048,
    perMessageDeflate: false,
  });

  httpServer.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (sockets.size >= maxConnections) {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    connectedCount++;
    ws.isAlive = true;
    const meta = {
      clientId: null,
      lastTickAt: 0,
      rateWindowStart: 0,
      rateCount: 0,
    };
    sockets.set(ws, meta);

    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("message", (raw) => {
      if (raw.length > 2048) return;
      let message;
      try {
        message = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      const now = Date.now();
      if (now - meta.rateWindowStart >= messageWindowMs) {
        meta.rateWindowStart = now;
        meta.rateCount = 0;
      }
      meta.rateCount += 1;
      if (meta.rateCount > maxMessagesPerWindow) {
        sendError(ws, "rate limit exceeded");
        try {
          ws.close(1008, "rate limit exceeded");
        } catch {
          // ignore
        }
        return;
      }
      try {
        handleMessage(ws, meta, message, now);
      } catch (error) {
        log(`TypeRank: message error: ${error?.message ?? error}`);
        sendError(ws, "internal error");
      }
    });
    ws.on("close", () => {
      sockets.delete(ws);
      connectedCount = Math.max(0, connectedCount - 1);
    });
    ws.on("error", () => {
      // close handler cleans up
    });
  });

  let listening = false;
  let listenInfo = { host, port: requestedPort };

  async function listen() {
    loadState();
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      httpServer.once("error", onError);
      httpServer.listen(requestedPort, host, () => {
        httpServer.off("error", onError);
        resolve();
      });
    });
    const address = httpServer.address();
    listenInfo = {
      host,
      port:
        address && typeof address === "object" ? address.port : requestedPort,
    };
    listening = true;
    broadcastTimer = setInterval(broadcast, broadcastIntervalMs);
    saveTimer = setInterval(saveState, 15000);
    heartbeatTimer = setInterval(() => {
      for (const ws of wss.clients) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }
    }, 30000);
    return listenInfo;
  }

  async function close() {
    if (broadcastTimer) clearInterval(broadcastTimer);
    if (saveTimer) clearInterval(saveTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    broadcastTimer = saveTimer = heartbeatTimer = null;
    saveState();
    for (const ws of wss.clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    if (listening) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    listening = false;
  }

  return {
    listen,
    close,
    broadcast,
    getUser: (id) => users.get(id),
    get userCount() {
      return users.size;
    },
    get connectionCount() {
      return connectedCount;
    },
    get info() {
      return listenInfo;
    },
  };
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? "127.0.0.1";
  const server = createTypeRankServer({ host, port });
  const info = await server.listen();
  console.log(
    `TypeRank server listening on http://${info.host}:${info.port} (WebSocket: ws://${info.host}:${info.port}/ws)`
  );
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
