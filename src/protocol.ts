export const WINDOW_KEYS = ["60", "300", "1800", "3600", "86400"] as const;
export type WindowKey = (typeof WINDOW_KEYS)[number];

export interface LeaderboardEntry {
  rank: number;
  nickname: string;
  count: number;
}

export interface ServerWindowBoard {
  top: LeaderboardEntry[];
  total: number;
}

export type ServerBoards = Record<WindowKey, ServerWindowBoard>;

export interface MeRank {
  rank: number;
  count: number;
}

export type MeRanks = Record<WindowKey, MeRank | null>;

export interface WindowBoard extends ServerWindowBoard {
  me: MeRank | null;
}

export type Boards = Record<WindowKey, WindowBoard>;

export type ConnectionState =
  | "disabled"
  | "unconfigured"
  | "connecting"
  | "online"
  | "offline";

export interface ViewState {
  enabled: boolean;
  serverConfigured: boolean;
  connection: ConnectionState;
  nickname: string;
  localCounts: Record<WindowKey, number>;
  boards: Boards | null;
  updatedAt: number | null;
  error: string | null;
}

export type HostToWebviewMessage =
  | { type: "state"; state: ViewState }
  | { type: "local"; counts: Record<WindowKey, number> };

export type WebviewToHostMessage =
  | { type: "ready" }
  | { type: "enable" }
  | { type: "disable" }
  | { type: "setNickname"; nickname: string }
  | { type: "openSettings" };

export type ServerToClientMessage =
  | {
      type: "hello";
      nickname: string;
      serverTime: number;
      broadcastIntervalMs: number;
      windows: number[];
    }
  | { type: "leaderboard"; at: number; boards: ServerBoards }
  | { type: "me"; at: number; me: MeRanks }
  | { type: "nickname"; nickname: string }
  | { type: "left" }
  | { type: "pong"; at: number }
  | { type: "error"; message: string };

export type ClientToServerMessage =
  | { type: "hello"; clientId: string; nickname: string }
  | { type: "tick"; delta: number }
  | { type: "setNickname"; nickname: string }
  | { type: "leave" }
  | { type: "ping" };

export function zeroCounts(): Record<WindowKey, number> {
  return { "60": 0, "300": 0, "1800": 0, "3600": 0, "86400": 0 };
}
