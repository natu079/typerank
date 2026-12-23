import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

export function getLeaderboardHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri
): string {
  const distUri = vscode.Uri.joinPath(extensionUri, "dist");
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(distUri, "webview.js")
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(distUri, "webview.css")
  );
  const nonce = randomBytes(16).toString("base64");
  const cspSource = webview.cspSource;

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource}; font-src ${cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <title>TypeRank — 入力ランキング</title>
</head>
<body>
  <div id="app" class="app">
    <div id="loading" class="loading">読み込み中…</div>

    <section id="consent" class="consent hidden" aria-labelledby="consent-title">
      <h1 id="consent-title">TypeRank</h1>
      <p class="lead">VS Code のエディタへの入力を匿名で集計し、1分・5分・30分・1時間・24時間のランキングに参加します。</p>
      <ul class="points">
        <li><strong>送信するのは入力数だけ</strong>入力数・ニックネーム・ランダム ID のみ送信します。コードやファイル名は送信しません。</li>
        <li><strong>匿名で参加</strong>ログインやアカウントは不要です。</li>
        <li><strong>いつでも退出できる</strong>退出すると、サーバー上のデータも削除されます。</li>
        <li><strong>対象はエディタへの入力のみ</strong>ターミナルや検索での入力は含みません。物理キーではなく、編集イベントから近似で数えます。</li>
      </ul>
      <div class="consent-actions">
        <button id="enable-btn" class="btn primary" type="button">参加する</button>
        <button id="consent-settings-btn" class="btn secondary" type="button">サーバー設定を開く</button>
      </div>
      <p id="consent-note" class="note"></p>
    </section>

    <section id="dashboard" class="dashboard hidden" aria-label="TypeRank">
      <header class="header">
        <div class="header-top">
          <h1 class="title">TypeRank</h1>
          <div class="header-actions">
            <span id="conn-pill" class="conn"><span class="conn-dot" aria-hidden="true"></span><span id="conn-text"></span></span>
            <button id="disable-btn" class="btn secondary small" type="button" title="集計をやめてランキングから退出する">退出</button>
          </div>
        </div>
        <label class="nickname" for="nickname-input">
          <span class="nickname-label">ニックネーム</span>
          <input id="nickname-input" class="input" type="text" maxlength="20" autocomplete="off" spellcheck="false">
        </label>
      </header>

      <div id="banner" class="banner hidden" role="status">
        <span id="banner-text"></span>
        <button id="banner-action" class="btn secondary small hidden" type="button"></button>
      </div>

      <nav id="window-tabs" class="tabs" role="tablist" aria-label="集計期間"></nav>

      <section class="summary" aria-label="自分の成績">
        <div class="summary-head">
          <span id="me-window-label" class="summary-window">1分</span>
          <span id="me-rolling" class="muted">直近 60秒</span>
        </div>
        <div class="summary-stats">
          <div class="stat">
            <span class="stat-label">順位</span>
            <span class="stat-value"><span id="me-rank" class="no-rank">—</span><span class="stat-unit">位</span></span>
          </div>
          <div class="stat">
            <span class="stat-label">入力数</span>
            <span class="stat-value"><span id="me-count">0</span><span class="stat-unit">回</span></span>
          </div>
        </div>
        <div id="me-meta" class="muted summary-meta"></div>
      </section>

      <section id="board-card" class="board" aria-label="ランキング">
        <div class="board-head">
          <h2 id="board-title">1分ランキング</h2>
          <span id="board-total" class="muted"></span>
        </div>
        <div class="board-cols" aria-hidden="true">
          <span>順位</span>
          <span>プレイヤー</span>
          <span class="right">入力数</span>
        </div>
        <div id="board-list" class="board-list" role="list"></div>
        <div id="board-me" class="board-row me hidden" role="listitem"></div>
      </section>

      <footer class="foot">
        <span>送信するのは入力数のみ。コードやファイル名は送信しません。</span>
        <span id="updated-at"></span>
      </footer>
    </section>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
