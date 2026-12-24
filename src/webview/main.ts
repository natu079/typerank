import type {
  HostToWebviewMessage,
  LeaderboardEntry,
  ViewState,
  WindowKey,
} from "../protocol";
import "./style.css";

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

const WINDOWS: Array<{ key: WindowKey; label: string; rolling: string }> = [
  { key: "60", label: "1分", rolling: "直近 60秒" },
  { key: "300", label: "5分", rolling: "直近 5分" },
  { key: "1800", label: "30分", rolling: "直近 30分" },
  { key: "3600", label: "1時間", rolling: "直近 1時間" },
  { key: "86400", label: "24時間", rolling: "直近 24時間" },
];

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

const loadingEl = byId<HTMLDivElement>("loading");
const consentEl = byId<HTMLElement>("consent");
const dashboardEl = byId<HTMLElement>("dashboard");
const enableBtn = byId<HTMLButtonElement>("enable-btn");
const consentSettingsBtn = byId<HTMLButtonElement>("consent-settings-btn");
const consentNoteEl = byId<HTMLParagraphElement>("consent-note");
const connPill = byId<HTMLSpanElement>("conn-pill");
const connText = byId<HTMLSpanElement>("conn-text");
const nicknameInput = byId<HTMLInputElement>("nickname-input");
const disableBtn = byId<HTMLButtonElement>("disable-btn");
const bannerEl = byId<HTMLDivElement>("banner");
const bannerText = byId<HTMLSpanElement>("banner-text");
const bannerAction = byId<HTMLButtonElement>("banner-action");
const windowTabsEl = byId<HTMLElement>("window-tabs");
const meWindowLabel = byId<HTMLSpanElement>("me-window-label");
const meRolling = byId<HTMLSpanElement>("me-rolling");
const meRankEl = byId<HTMLSpanElement>("me-rank");
const meCountEl = byId<HTMLSpanElement>("me-count");
const meMetaEl = byId<HTMLDivElement>("me-meta");
const boardCard = byId<HTMLElement>("board-card");
const boardTitle = byId<HTMLHeadingElement>("board-title");
const boardTotal = byId<HTMLSpanElement>("board-total");
const boardList = byId<HTMLDivElement>("board-list");
const boardMe = byId<HTMLDivElement>("board-me");
const updatedAtEl = byId<HTMLSpanElement>("updated-at");

let currentState: ViewState | null = null;
let displayCounts = {
  "60": 0,
  "300": 0,
  "1800": 0,
  "3600": 0,
  "86400": 0,
} as Record<WindowKey, number>;
let activeWindow: WindowKey = "60";
let lastNicknameSent = "";
const tabButtons = new Map<WindowKey, HTMLButtonElement>();
const tabCountEls = new Map<WindowKey, HTMLSpanElement>();

function formatCount(value: number): string {
  return Math.max(0, Math.floor(Number(value) || 0)).toLocaleString("ja-JP");
}

function windowDef(key: WindowKey) {
  return WINDOWS.find((entry) => entry.key === key) ?? WINDOWS[0]!;
}

function ensureTabs(): void {
  if (tabButtons.size > 0) return;
  for (const entry of WINDOWS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tab";
    button.dataset.window = entry.key;
    button.setAttribute("role", "tab");
    const name = document.createElement("span");
    name.className = "tab-name";
    name.textContent = entry.label;
    const count = document.createElement("span");
    count.className = "tab-count";
    count.textContent = "0";
    button.append(name, count);
    button.addEventListener("click", () => {
      activeWindow = entry.key;
      render();
    });
    windowTabsEl.appendChild(button);
    tabButtons.set(entry.key, button);
    tabCountEls.set(entry.key, count);
  }
}

function setBanner(
  text: string,
  kind: "info" | "warn" | "error",
  action?: string
): void {
  if (!text) {
    bannerEl.classList.add("hidden");
    bannerEl.classList.remove("warn", "error");
    bannerText.textContent = "";
    return;
  }
  bannerEl.classList.remove("hidden", "warn", "error");
  if (kind === "warn") bannerEl.classList.add("warn");
  if (kind === "error") bannerEl.classList.add("error");
  bannerText.textContent = text;
  if (action) {
    bannerAction.textContent = action;
    bannerAction.classList.remove("hidden");
  } else {
    bannerAction.classList.add("hidden");
  }
}

function setConnectionPill(state: ViewState): void {
  const labels: Record<ViewState["connection"], string> = {
    disabled: "無効",
    unconfigured: "未設定",
    connecting: "接続中…",
    online: "オンライン",
    offline: "オフライン",
  };
  const titles: Record<ViewState["connection"], string> = {
    disabled: "無効",
    unconfigured: "サーバー URL 未設定",
    connecting: "サーバーに接続中…",
    online: "オンライン",
    offline: "オフライン (自動再接続中)",
  };
  connPill.classList.remove(
    "online",
    "offline",
    "connecting",
    "unconfigured",
    "disabled"
  );
  connPill.classList.add(state.connection);
  connText.textContent = labels[state.connection];
  connPill.title =
    state.connection === "offline" && state.error
      ? state.error
      : titles[state.connection];
}

function buildBoardRow(
  entry: LeaderboardEntry,
  isMe: boolean
): HTMLDivElement {
  const row = document.createElement("div");
  row.className = `board-row${isMe ? " me" : ""}`;
  row.setAttribute("role", "listitem");

  const rank = document.createElement("span");
  rank.className = "rank";
  rank.textContent = String(entry.rank);

  const player = document.createElement("div");
  player.className = "player";
  const name = document.createElement("span");
  name.className = "player-name";
  name.textContent = entry.nickname || "ゲスト";
  name.title = entry.nickname || "ゲスト";
  player.appendChild(name);
  if (isMe) {
    const you = document.createElement("span");
    you.className = "you";
    you.textContent = "あなた";
    player.appendChild(you);
  }

  const count = document.createElement("span");
  count.className = "count";
  count.textContent = formatCount(entry.count);

  row.append(rank, player, count);
  return row;
}

function renderBoard(state: ViewState): void {
  const def = windowDef(activeWindow);
  boardTitle.textContent = `${def.label}ランキング`;
  const board = state.boards?.[activeWindow] ?? null;
  const me = board?.me ?? null;
  const top = board?.top ?? [];

  boardTotal.textContent =
    board && board.total > 0 ? `${formatCount(board.total)}人` : "";

  boardList.replaceChildren();
  const meInTop = !!me && top.some((entry) => entry.rank === me.rank);

  if (top.length === 0) {
    const empty = document.createElement("div");
    empty.className = "board-empty";
    if (!state.serverConfigured) {
      empty.textContent = "サーバー URL が未設定です。";
    } else if (state.connection === "connecting") {
      empty.textContent = "読み込み中…";
    } else if (state.connection === "offline") {
      empty.textContent = "サーバーに接続できません。";
    } else if (state.connection === "online") {
      empty.textContent = "まだ誰もいません。";
    } else {
      empty.textContent = "ランキングはまだありません。";
    }
    boardList.appendChild(empty);
  } else {
    for (const entry of top) {
      boardList.appendChild(buildBoardRow(entry, me?.rank === entry.rank));
    }
  }

  if (me && !meInTop) {
    boardMe.replaceChildren(
      ...buildBoardRow(
        { rank: me.rank, nickname: state.nickname, count: me.count },
        true
      ).childNodes
    );
    boardMe.className = "board-row me";
    boardMe.classList.remove("hidden");
  } else {
    boardMe.classList.add("hidden");
    boardMe.replaceChildren();
  }

  boardCard.classList.toggle("stale", state.connection !== "online");
}

function render(): void {
  const state = currentState;
  if (!state) {
    loadingEl.classList.remove("hidden");
    consentEl.classList.add("hidden");
    dashboardEl.classList.add("hidden");
    return;
  }
  loadingEl.classList.add("hidden");

  if (!state.enabled) {
    consentEl.classList.remove("hidden");
    dashboardEl.classList.add("hidden");
    consentNoteEl.textContent = state.serverConfigured
      ? "参加ボタンを押すまでデータは送信されません。"
      : "サーバー URL が未設定です。設定するまでローカル計測のみになります。";
    consentSettingsBtn.classList.toggle("hidden", state.serverConfigured);
    return;
  }

  consentEl.classList.add("hidden");
  dashboardEl.classList.remove("hidden");
  ensureTabs();

  if (document.activeElement !== nicknameInput) {
    nicknameInput.value = state.nickname;
  }
  setConnectionPill(state);

  for (const entry of WINDOWS) {
    const button = tabButtons.get(entry.key);
    const countEl = tabCountEls.get(entry.key);
    if (button) {
      const active = entry.key === activeWindow;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    }
    if (countEl) countEl.textContent = formatCount(displayCounts[entry.key]);
  }

  if (!state.serverConfigured) {
    setBanner(
      "サーバー URL が未設定です。ローカル計測のみ行っています。",
      "warn",
      "設定を開く"
    );
  } else if (state.connection === "offline") {
    setBanner(
      `サーバーに接続できません。自動で再接続しています。${
        state.error ? ` (${state.error})` : ""
      }`,
      "error"
    );
  } else {
    setBanner("", "info");
  }

  const def = windowDef(activeWindow);
  const board = state.boards?.[activeWindow] ?? null;
  const me = board?.me ?? null;
  const local = displayCounts[activeWindow] ?? 0;
  const hasRank =
    !!me &&
    local > 0 &&
    (state.connection === "online" || state.connection === "offline");

  meWindowLabel.textContent = def.label;
  meRolling.textContent = def.rolling;
  meCountEl.textContent = formatCount(local);
  meRankEl.textContent = hasRank && me ? formatCount(me.rank) : "—";
  meRankEl.classList.toggle("no-rank", !hasRank);

  if (!state.serverConfigured) {
    meMetaEl.textContent = "ローカル計測中（サーバー未設定）";
  } else if (state.connection === "offline") {
    meMetaEl.textContent = "ローカル計測中（再接続待ち）";
  } else if (state.connection === "connecting") {
    meMetaEl.textContent = "ローカル計測中（接続中）";
  } else if (state.connection === "online") {
    meMetaEl.textContent =
      local > 0 && me ? "オンライン集計中" : "ローカル計測中";
  } else {
    meMetaEl.textContent = "ローカル計測中";
  }

  renderBoard(state);

  if (state.updatedAt) {
    const time = new Date(state.updatedAt).toLocaleTimeString("ja-JP", {
      hour12: false,
    });
    updatedAtEl.textContent = `更新 ${time}`;
  } else {
    updatedAtEl.textContent = "";
  }
}

enableBtn.addEventListener("click", () => {
  vscode.postMessage({ type: "enable" });
});
consentSettingsBtn.addEventListener("click", () => {
  vscode.postMessage({ type: "openSettings" });
});
bannerAction.addEventListener("click", () => {
  vscode.postMessage({ type: "openSettings" });
});
disableBtn.addEventListener("click", () => {
  vscode.postMessage({ type: "disable" });
});
nicknameInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    nicknameInput.blur();
  }
});
nicknameInput.addEventListener("change", () => {
  const value = nicknameInput.value.trim();
  if (!value) {
    nicknameInput.value = currentState?.nickname ?? "";
    return;
  }
  if (value === lastNicknameSent) return;
  lastNicknameSent = value;
  vscode.postMessage({ type: "setNickname", nickname: value });
});
nicknameInput.addEventListener("blur", () => {
  if (currentState && nicknameInput.value.trim() === "") {
    nicknameInput.value = currentState.nickname;
  }
});

window.addEventListener("message", (event: MessageEvent<HostToWebviewMessage>) => {
  const message = event.data;
  if (!message || typeof message !== "object") return;
  if (message.type === "state") {
    currentState = message.state;
    displayCounts = { ...message.state.counts };
    if (currentState.nickname && document.activeElement !== nicknameInput) {
      lastNicknameSent = currentState.nickname;
    }
    render();
    return;
  }
  if (message.type === "counts") {
    displayCounts = { ...message.counts };
    if (currentState) render();
  }
});

render();
vscode.postMessage({ type: "ready" });
