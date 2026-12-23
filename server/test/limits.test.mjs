import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { createTypeRankServer } from "../server.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class WsClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.messages = [];
    this.waiters = [];
    this.closed = false;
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
    this.ws.on("close", () => {
      this.closed = true;
    });
    this.ws.on("error", () => {});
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

async function waitClosed(client, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!client.closed && Date.now() < deadline) {
    await sleep(15);
  }
  assert.equal(client.closed, true, "expected socket to be closed");
}

test("server enforces connection, user and message rate limits", async () => {
  const server = createTypeRankServer({
    host: "127.0.0.1",
    port: 0,
    broadcastIntervalMs: 1000,
    minTickIntervalMs: 0,
    persistence: false,
    log: () => {},
    maxConnections: 2,
    maxUsers: 1,
    messageWindowMs: 60_000,
    maxMessagesPerWindow: 3,
  });
  const info = await server.listen();
  const url = `ws://127.0.0.1:${info.port}/ws`;
  const first = new WsClient(url);
  const second = new WsClient(url);
  try {
    await Promise.all([first.opened, second.opened]);

    const thirdStatus = await new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(
        () => reject(new Error("timeout waiting for 503")),
        3000
      );
      ws.on("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        res.resume();
        resolve(res.statusCode);
        ws.terminate();
      });
      ws.on("open", () => {
        clearTimeout(timer);
        ws.close();
        reject(new Error("third connection unexpectedly opened"));
      });
      ws.on("error", () => {});
    });
    assert.equal(thirdStatus, 503);

    first.send({
      type: "hello",
      clientId: "limit-client-0001",
      nickname: "First",
    });
    await first.waitFor((m) => m.type === "hello");

    second.send({
      type: "hello",
      clientId: "limit-client-0002",
      nickname: "Second",
    });
    const busy = await second.waitFor((m) => m.type === "error");
    assert.match(busy.message, /busy/);
    await waitClosed(second);

    first.send({ type: "ping" });
    await first.waitFor((m) => m.type === "pong");
    first.send({ type: "ping" });
    await first.waitFor((m) => m.type === "pong");
    first.send({ type: "ping" });
    const limited = await first.waitFor((m) => m.type === "error");
    assert.match(limited.message, /rate limit/);
    await waitClosed(first);
  } finally {
    first.close();
    second.close();
    await server.close();
  }
});
