import { WebSocket, type RawData } from "ws";
import type {
  ClientToServerMessage,
  ConnectionState,
  LeaderboardEntry,
  MeRank,
  MeRanks,
  ServerBoards,
  ServerToClientMessage,
  ServerWindowBoard,
} from "./protocol";
import { WINDOW_KEYS } from "./protocol";

const MAX_BOARD_ENTRIES = 50;

function normalizeCount(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(num));
}

function normalizeBoardEntry(
  raw: unknown,
  position: number
): LeaderboardEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const count = normalizeCount(entry.count);
  if (count <= 0) return null;
  const nickname =
    typeof entry.nickname === "string" ? entry.nickname.slice(0, 80) : "";
  return {
    rank: position + 1,
    nickname: nickname.trim() ? nickname : "ゲスト",
    count,
  };
}

function normalizeBoards(raw: unknown): ServerBoards | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const result = {} as ServerBoards;
  for (const key of WINDOW_KEYS) {
    const value = source[key];
    if (!value || typeof value !== "object") return null;
    const board = value as Record<string, unknown>;
    const top = Array.isArray(board.top)
      ? board.top
          .map((entry, index) => normalizeBoardEntry(entry, index))
          .filter((entry): entry is LeaderboardEntry => entry !== null)
          .slice(0, MAX_BOARD_ENTRIES)
      : [];
    const total = Math.max(top.length, normalizeCount(board.total));
    const normalized: ServerWindowBoard = { top, total };
    result[key] = normalized;
  }
  return result;
}

function normalizeMeRank(raw: unknown): MeRank | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const rankNum = typeof value.rank === "number" ? value.rank : Number(value.rank);
  if (!Number.isInteger(rankNum) || rankNum < 1) return null;
  const count = normalizeCount(value.count);
  return { rank: Math.min(1_000_000_000, rankNum), count };
}

function normalizeMe(raw: unknown): MeRanks | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const result = {} as MeRanks;
  for (const key of WINDOW_KEYS) {
    result[key] = normalizeMeRank(source[key]);
  }
  return result;
}

export interface RankClientCallbacks {
  onConnection(connection: ConnectionState, error: string | null): void;
  onHello(nickname: string): void;
  onNickname(nickname: string): void;
  onLeaderboard(boards: ServerBoards, at: number): void;
  onMe(me: MeRanks, at: number): void;
  onServerError?: (message: string) => void;
}

export interface RankClientOptions {
  enabled: boolean;
  serverUrl: string | null;
  clientId: string;
  nickname: string;
}

const HELLO_TIMEOUT_MS = 8000;
const RECONNECT_MAX_MS = 15000;

export function normalizeServerUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") url.protocol = "wss:";
    else if (url.protocol === "http:") url.protocol = "ws:";
    else if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
    if (url.pathname === "/" || url.pathname === "") url.pathname = "/ws";
    return url.toString();
  } catch {
    return null;
  }
}

export class RankClient {
  private enabled = false;
  private url: string | null = null;
  private clientId = "";
  private nickname = "";
  private socket: WebSocket | null = null;
  private connection: ConnectionState = "disabled";
  private errorMessage: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private helloTimeout: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private disposed = false;

  constructor(private readonly callbacks: RankClientCallbacks) {}

  get currentConnection(): ConnectionState {
    return this.connection;
  }

  get currentError(): string | null {
    return this.errorMessage;
  }

  configure(options: RankClientOptions): void {
    if (this.disposed) return;
    const previousEnabled = this.enabled;
    const previousUrl = this.url;
    const previousClientId = this.clientId;

    this.nickname = options.nickname;

    if (!options.enabled) {
      this.enabled = false;
      if (previousEnabled && (this.socket || this.reconnectTimer)) {
        this.disconnect(true);
      } else {
        this.disconnect(false);
      }
      this.url = options.serverUrl;
      this.setConnection("disabled", null);
      return;
    }

    this.enabled = true;
    this.clientId = options.clientId;

    if (!options.serverUrl) {
      if (previousEnabled && (this.socket || this.reconnectTimer)) {
        this.disconnect(true);
      } else {
        this.disconnect(false);
      }
      this.url = null;
      this.setConnection("unconfigured", null);
      return;
    }

    const needsReconnect =
      !previousEnabled ||
      previousUrl !== options.serverUrl ||
      previousClientId !== this.clientId;

    this.url = options.serverUrl;
    if (needsReconnect) {
      if (this.socket || this.reconnectTimer) this.disconnect(true);
      this.reconnectAttempt = 0;
      this.connect();
    }
  }

  setNickname(nickname: string): void {
    this.nickname = nickname;
    this.send({ type: "setNickname", nickname });
  }

  send(message: ClientToServerMessage): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private connect(): void {
    if (this.disposed || !this.enabled || !this.url) return;
    this.clearReconnect();
    this.setConnection("connecting", null);

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url, {
        handshakeTimeout: HELLO_TIMEOUT_MS,
        maxPayload: 32 * 1024,
        perMessageDeflate: false,
      });
    } catch (error) {
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.setConnection("offline", this.errorMessage);
      this.scheduleReconnect();
      return;
    }

    this.socket = socket;

    socket.on("open", () => {
      if (socket !== this.socket) return;
      this.send({
        type: "hello",
        clientId: this.clientId,
        nickname: this.nickname,
      });
      if (this.helloTimeout) clearTimeout(this.helloTimeout);
      this.helloTimeout = setTimeout(() => {
        this.helloTimeout = null;
        if (socket !== this.socket || this.connection === "online") return;
        this.errorMessage = "サーバーからの応答がありません";
        try {
          socket.terminate();
        } catch {
          // ignore
        }
      }, HELLO_TIMEOUT_MS);
    });

    socket.on("message", (data: RawData) => {
      if (socket !== this.socket) return;
      this.handleMessage(data);
    });

    socket.on("error", (error: Error) => {
      if (socket !== this.socket) return;
      this.errorMessage = error.message || "接続エラー";
    });

    socket.on("close", () => {
      if (socket !== this.socket) return;
      this.socket = null;
      if (this.helloTimeout) {
        clearTimeout(this.helloTimeout);
        this.helloTimeout = null;
      }
      if (!this.enabled || !this.url || this.disposed) {
        this.setConnection("disabled", null);
        return;
      }
      this.setConnection("offline", this.errorMessage ?? "接続が切れました");
      this.scheduleReconnect();
    });
  }

  private handleMessage(data: RawData): void {
    let message: ServerToClientMessage;
    try {
      const parsed = JSON.parse(data.toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object") return;
      message = parsed as ServerToClientMessage;
    } catch {
      return;
    }

    switch (message.type) {
      case "hello": {
        if (this.helloTimeout) {
          clearTimeout(this.helloTimeout);
          this.helloTimeout = null;
        }
        this.reconnectAttempt = 0;
        this.callbacks.onHello(message.nickname);
        this.setConnection("online", null);
        break;
      }
      case "leaderboard": {
        const boards = normalizeBoards(message.boards);
        if (boards) {
          this.callbacks.onLeaderboard(boards, Number(message.at) || Date.now());
        }
        break;
      }
      case "me": {
        const me = normalizeMe(message.me);
        if (me) {
          this.callbacks.onMe(me, Number(message.at) || Date.now());
        }
        break;
      }
      case "nickname":
        if (typeof message.nickname === "string") {
          this.nickname = message.nickname;
          this.callbacks.onNickname(message.nickname);
        }
        break;
      case "error":
        this.callbacks.onServerError?.(String(message.message ?? "サーバーエラー"));
        break;
      case "left":
      case "pong":
      default:
        break;
    }
  }

  private scheduleReconnect(): void {
    if (
      this.disposed ||
      !this.enabled ||
      !this.url ||
      this.reconnectTimer ||
      this.socket
    ) {
      return;
    }
    const base = Math.min(
      RECONNECT_MAX_MS,
      1000 * Math.pow(2, Math.min(this.reconnectAttempt, 4))
    );
    this.reconnectAttempt++;
    const delay = base + Math.floor(Math.random() * 300);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private disconnect(sendLeave: boolean): void {
    this.clearReconnect();
    if (this.helloTimeout) {
      clearTimeout(this.helloTimeout);
      this.helloTimeout = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    if (sendLeave && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "leave" }));
      } catch {
        // ignore
      }
    }
    try {
      socket.close(1000);
    } catch {
      // ignore
    }
  }

  private setConnection(state: ConnectionState, error: string | null): void {
    const changed = this.connection !== state || this.errorMessage !== error;
    this.connection = state;
    this.errorMessage = error;
    if (changed) this.callbacks.onConnection(state, error);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.disconnect(false);
  }
}
