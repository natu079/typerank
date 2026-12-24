import * as crypto from "node:crypto";
import * as vscode from "vscode";
import {
  LeaderboardViewProvider,
  type LeaderboardViewHost,
} from "./leaderboardView";
import {
  displayCountsFor,
  zeroCounts,
  type Boards,
  type ConnectionState,
  type MeRanks,
  type ServerBoards,
  type ViewState,
  type WindowKey,
} from "./protocol";
import { normalizeServerUrl, RankClient } from "./rankClient";
import { countKeyLikeChanges, RollingCounter } from "./rollingCounter";
import { WINDOW_KEYS, WINDOW_LABELS } from "./windowKeys";

const CONFIG_SECTION = "typeRank";
const CLIENT_ID_KEY = "typerank.clientId";
const NICKNAME_KEY = "typerank.nickname";
const STATUS_INTERVAL_MS = 1000;
const TICK_INTERVAL_MS = 1100;
const COUNTED_SCHEMES = new Set([
  "file",
  "untitled",
  "vscode-remote",
  "vscode-vfs",
  "vscode-notebook-cell",
]);

function sanitizeNickname(value: unknown, fallbackId: string): string {
  let name =
    typeof value === "string"
      ? value
          .normalize("NFKC")
          .replace(
            /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g,
            ""
          )
          .replace(/\s+/g, " ")
          .trim()
      : "";
  name = [...name].slice(0, 20).join("").trim();
  if (!name) {
    const suffix = fallbackId
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(-4)
      .padStart(4, "0");
    name = `ゲスト-${suffix}`;
  }
  return name;
}

function formatCount(value: number): string {
  return Math.max(0, Math.floor(Number(value) || 0)).toLocaleString("ja-JP");
}

function connectionLabel(connection: ConnectionState): string {
  switch (connection) {
    case "unconfigured":
      return "サーバー URL 未設定 (ローカル計測中)";
    case "connecting":
      return "サーバーに接続中…";
    case "online":
      return "オンライン";
    case "offline":
      return "オフライン (自動再接続中)";
    case "disabled":
    default:
      return "無効";
  }
}

class TypeRankController implements LeaderboardViewHost, vscode.Disposable {
  private readonly context: vscode.ExtensionContext;
  private readonly counter = new RollingCounter();
  private readonly client: RankClient;
  private readonly statusItem: vscode.StatusBarItem;
  readonly viewProvider: LeaderboardViewProvider;
  private readonly statusTimer: NodeJS.Timeout;
  private readonly tickTimer: NodeJS.Timeout;
  private readonly clientId: string;
  private nickname: string;
  private enabled = false;
  private serverConfigured = false;
  private normalizedServerUrl: string | null = null;
  private connection: ConnectionState = "disabled";
  private error: string | null = null;
  private serverBoards: ServerBoards | null = null;
  private serverMe: MeRanks | null = null;
  private updatedAt: number | null = null;
  private localCounts: Record<WindowKey, number> = zeroCounts();

  constructor(context: vscode.ExtensionContext) {
    this.context = context;

    const savedId = context.globalState.get<string>(CLIENT_ID_KEY);
    this.clientId =
      savedId && /^[A-Za-z0-9_-]{8,64}$/.test(savedId)
        ? savedId
        : crypto.randomUUID();
    if (this.clientId !== savedId) {
      void context.globalState.update(CLIENT_ID_KEY, this.clientId);
    }

    const savedNickname = context.globalState.get<string>(NICKNAME_KEY);
    this.nickname = sanitizeNickname(savedNickname, this.clientId);
    if (this.nickname !== savedNickname) {
      void context.globalState.update(NICKNAME_KEY, this.nickname);
    }

    this.client = new RankClient({
      onConnection: (connection, error) => {
        this.connection = connection;
        this.error = error;
        this.pushState();
        this.updateStatusBar();
        if (connection === "online" && this.enabled) {
          this.sendTick();
        }
      },
      onHello: (nickname) => {
        this.applyNicknameFromServer(nickname);
      },
      onNickname: (nickname) => {
        this.applyNicknameFromServer(nickname);
      },
      onLeaderboard: (boards, at) => {
        this.serverBoards = boards;
        this.updatedAt = at;
        this.pushState();
        this.updateStatusBar();
      },
      onMe: (me, at) => {
        this.serverMe = me;
        this.updatedAt = at;
        this.pushState();
        this.viewProvider.updateCounts(this.getDisplayCounts());
        this.updateStatusBar();
      },
      onServerError: (message) => {
        console.warn(`TypeRank server error: ${message}`);
      },
    });

    this.statusItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusItem.command = "typerank.open";
    this.statusItem.show();
    context.subscriptions.push(this.statusItem);

    this.viewProvider = new LeaderboardViewProvider(context, this);

    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(CONFIG_SECTION)) this.syncConfig();
      }),
      vscode.workspace.onDidChangeTextDocument((event) =>
        this.handleDocumentChange(event)
      )
    );

    this.statusTimer = setInterval(() => this.onStatusTimer(), STATUS_INTERVAL_MS);
    this.tickTimer = setInterval(() => this.sendTick(), TICK_INTERVAL_MS);
    context.subscriptions.push(this);

    this.syncConfig();
    this.updateStatusBar();
  }

  openPanel(): void {
    this.viewProvider.reveal();
  }

  getState(): ViewState {
    let boards: Boards | null = null;
    if (this.serverBoards) {
      boards = {} as Boards;
      for (const key of WINDOW_KEYS) {
        const board = this.serverBoards[key];
        boards[key] = {
          top: Array.isArray(board?.top) ? board.top : [],
          total: Number.isFinite(Number(board?.total))
            ? Number(board.total)
            : 0,
          me: this.serverMe?.[key] ?? null,
        };
      }
    }
    return {
      enabled: this.enabled,
      serverConfigured: this.serverConfigured,
      connection: this.connection,
      nickname: this.nickname,
      counts: this.getDisplayCounts(),
      boards,
      updatedAt: this.updatedAt,
      error: this.error,
    };
  }

  async onEnable(): Promise<void> {
    if (this.enabled) return;
    await vscode.workspace
      .getConfiguration(CONFIG_SECTION)
      .update("enabled", true, vscode.ConfigurationTarget.Global);
    this.syncConfig();
  }

  async onDisable(): Promise<void> {
    if (!this.enabled) return;
    const choice = await vscode.window.showWarningMessage(
      "TypeRank をやめてランキングから退出しますか？",
      {
        modal: true,
        detail:
          "入力数の送信を停止し、サーバー上のあなたのスコアを削除します。",
      },
      "退出する"
    );
    if (choice !== "退出する") return;
    await vscode.workspace
      .getConfiguration(CONFIG_SECTION)
      .update("enabled", false, vscode.ConfigurationTarget.Global);
    if (this.enabled) this.syncConfig();
  }

  async onSetNickname(raw: string): Promise<void> {
    const next = sanitizeNickname(raw, this.clientId);
    if (next !== this.nickname) {
      this.nickname = next;
      await this.context.globalState.update(NICKNAME_KEY, next);
      this.client.setNickname(next);
    }
    this.pushState();
    this.updateStatusBar();
  }

  onOpenSettings(): void {
    void vscode.commands.executeCommand(
      "workbench.action.openSettings",
      "typeRank.serverUrl"
    );
  }

  dispose(): void {
    clearInterval(this.statusTimer);
    clearInterval(this.tickTimer);
    this.client.dispose();
    this.viewProvider.dispose();
  }

  private clearBoards(): void {
    this.serverBoards = null;
    this.serverMe = null;
    this.updatedAt = null;
  }

  private syncConfig(): void {
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const enabledNow = config.get<boolean>("enabled", false) === true;
    const rawUrl = config.get<string>("serverUrl", "") ?? "";
    const normalized = normalizeServerUrl(rawUrl);
    const wasEnabled = this.enabled;
    const previousUrl = this.normalizedServerUrl;

    this.serverConfigured = normalized !== null;
    this.normalizedServerUrl = normalized;

    if (!enabledNow) {
      this.enabled = false;
      this.counter.reset();
      this.localCounts = zeroCounts();
      this.clearBoards();
      this.client.configure({
        enabled: false,
        serverUrl: normalized,
        clientId: this.clientId,
        nickname: this.nickname,
      });
    } else {
      if (!wasEnabled) {
        this.counter.reset();
        this.localCounts = zeroCounts();
        this.clearBoards();
      } else if (previousUrl !== normalized) {
        this.clearBoards();
      }
      this.enabled = true;
      this.client.configure({
        enabled: true,
        serverUrl: normalized,
        clientId: this.clientId,
        nickname: this.nickname,
      });
      this.localCounts = this.counter.counts();
    }

    this.updateStatusBar();
    this.pushState();
    this.viewProvider.updateCounts(this.getDisplayCounts());
  }

  private applyNicknameFromServer(nickname: string): void {
    const next = sanitizeNickname(nickname, this.clientId);
    if (next !== this.nickname) {
      this.nickname = next;
      void this.context.globalState.update(NICKNAME_KEY, next);
    }
    this.pushState();
    this.updateStatusBar();
  }

  private handleDocumentChange(event: vscode.TextDocumentChangeEvent): void {
    if (!this.enabled) return;
    if (!COUNTED_SCHEMES.has(event.document.uri.scheme)) return;

    let reason: number | undefined;
    if (event.reason === vscode.TextDocumentChangeReason.Undo) reason = 1;
    else if (event.reason === vscode.TextDocumentChangeReason.Redo) reason = 2;

    const count = countKeyLikeChanges(event.contentChanges, reason);
    if (count > 0) this.counter.add(count);
  }

  private sendTick(): void {
    if (!this.enabled) return;
    if (this.connection !== "online") return;
    const delta = this.counter.consumePending();
    const sent = this.client.send({ type: "tick", delta });
    if (!sent) this.counter.restorePending(delta);
  }

  private onStatusTimer(): void {
    if (!this.enabled) return;
    this.localCounts = this.counter.counts();
    this.updateStatusBar();
    this.viewProvider.updateCounts(this.getDisplayCounts());
  }

  private getDisplayCounts(): Record<WindowKey, number> {
    return displayCountsFor(
      this.connection,
      this.serverMe,
      this.localCounts
    );
  }

  private pushState(): void {
    this.viewProvider.update(this.getState());
  }

  private updateStatusBar(): void {
    if (!this.enabled) {
      this.statusItem.text = "⌨ TypeRank";
      this.statusItem.tooltip = [
        "TypeRank — 入力ランキング",
        "クリックして参加 (オプトイン)",
      ].join("\n");
      return;
    }

    const counts = this.getDisplayCounts();
    const lines = ["TypeRank — 入力ランキング"];
    for (const key of WINDOW_KEYS) {
      const rank = this.serverMe?.[key]?.rank;
      lines.push(
        `${WINDOW_LABELS[key]}: ${formatCount(counts[key])}${
          rank ? ` (${formatCount(rank)}位)` : ""
        }`
      );
    }
    const connection = connectionLabel(this.connection);
    lines.push(
      this.connection === "offline" && this.error
        ? `${connection}: ${this.error}`
        : connection
    );
    lines.push("クリックでランキングを開く");

    const oneMinute = counts["60"] ?? 0;
    const rank = this.connection === "online" ? this.serverMe?.["60"]?.rank : undefined;
    this.statusItem.text = `⌨ 1分 ${formatCount(oneMinute)}${
      rank ? ` · ${formatCount(rank)}位` : ""
    }`;
    this.statusItem.tooltip = lines.join("\n");
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const controller = new TypeRankController(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      LeaderboardViewProvider.viewId,
      controller.viewProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    vscode.commands.registerCommand("typerank.open", () => {
      controller.openPanel();
    })
  );
}

export function deactivate(): void {
  // controller は context.subscriptions 経由で破棄される
}
