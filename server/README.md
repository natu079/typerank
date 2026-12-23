# TypeRank Ranking Server

TypeRank 拡張のための、依存が軽い Node.js 製 WebSocket ランキングサーバーです。

- Node.js 22.14 以降（開発・テストは Node.js 24 で実施）
- 実行時の依存は `ws` のみ
- 保存先は `server/data/state.json`（無効化・変更可能）
- WebSocket: `/ws`
- ヘルスチェック: `/health` → `{"ok":true,"players":N,"connections":M,"windows":[60,300,1800,3600,86400]}`

## 起動

```sh
cd typerank/server
npm install
PORT=8787 HOST=127.0.0.1 npm start
```

| 環境変数 | 既定値 | 説明 |
| --- | --- | --- |
| `PORT` | `8787` | 待ち受けポート |
| `HOST` | `127.0.0.1` | 待ち受けアドレス。インターネット公開時はリバースプロキシの背後に置く |
| `TYPERANK_DATA_FILE` | `server/data/state.json` | 集計状態の保存ファイル |

データは 15 秒ごとと終了時に一時ファイル経由で安全に書き換え、退出時にも即時保存します。

## 集計方式

ユーザーごとに以下のバケットで入力数を保持します。

- 5 秒バケット × 720（直近 1 時間）— 1分 / 5分 / 30分 / 1時間の窓に使用
- 60 秒バケット × 1440（直近 24 時間）— 24時間の窓に使用

送信する `tick.delta` は 0〜300 に制限され、最小 tick 間隔（既定 900ms）より短い連続送信は無視されます。
クライアント ID は `^[A-Za-z0-9_-]{8,64}$`、ニックネームは NFKC 正規化して制御文字を除き 20 コードポイントまでに制限されます。

## セキュリティと防御

- **公開ポートは SSH (22) のみ**: ランキングサーバーは `127.0.0.1:8787`、nginx は `127.0.0.1:80`、GoatCounter は `127.0.0.1:8080` にバインドし、外部からは Cloudflare Tunnel 経由でのみ到達します
- **TLS / DDoS 対策**: Cloudflare が TLS 終端と DDoS 保護を担当します（オリジンへ直接接続させない）
- **WebSocket 上限**:
  - 同時接続数: 既定 500（超過分は HTTP 503 で拒否）
  - 登録ユーザー数: 既定 5,000（超過時は `server is busy` で拒否）
  - メッセージ: 1 接続あたり 10 秒間で 60 通まで（超過時は切断）
  - ペイロード: 最大 2,048 バイト
  - `tick.delta`: 最大 300 / 最小間隔 900ms
- **入力の検証**: `clientId` は正規表現チェック、ニックネームは NFKC 正規化・制御文字除去・20 コードポイント上限。HTML は Webview 側で `textContent` と CSP により描画
- **保存データ**: `state.json` は `0600`、データディレクトリは `0700`、一時ファイルは `0600` で作成してアトミックに置換
- **systemd の制限**: `NoNewPrivileges=yes`、`PrivateTmp=yes`、`UMask=0077`、`MemoryMax=256M`、`TasksMax=64`、`LimitNOFILE=4096`
- **SSH**: パスワード認証・root ログイン無効、鍵認証のみ（既存設定）。インターネットからの探索 SSH 試行はあるため、必要なら fail2ban や接続元 IP 制限を追加してください
- **依存関係**: 実行時の依存は `ws` のみ（`npm audit --omit=dev` で既知脆弱性 0 件を確認）

## プロトコル

接続先は `ws(s)://<host>/ws`。メッセージは JSON テキストです。

クライアント → サーバー:

| `type` | 内容 |
| --- | --- |
| `hello` | `clientId`, `nickname` — 初回に 1 回送る |
| `tick` | `delta` — 前回以降の入力数（数値のみ） |
| `setNickname` | `nickname` |
| `leave` | 退出。サーバー上のユーザーデータを削除 |
| `ping` | 死活確認（`pong` が返る） |

サーバー → クライアント:

| `type` | 内容 |
| --- | --- |
| `hello` | `nickname`, `serverTime`, `broadcastIntervalMs`, `windows` |
| `leaderboard` | `at`, `boards` — 各期間の上位 20 人と総人数。クライアント ID は含めない |
| `me` | `at`, `me` — 接続ユーザー自身の順位と入力数（各期間） |
| `nickname` | 正規化後のニックネーム |
| `left` | 退出完了 |
| `pong` | `at` |
| `error` | `message` |

## VPS へのデプロイ例 (Ubuntu + systemd + Caddy)

本番環境は `typerank.natunoastudio.com` として Cloudflare Tunnel 経由で公開しています。
以下は一般的な VPS へのデプロイ例です。ドメインの例として `typerank.example.com` を使います。実際のドメインに置き換えてください。

### 1. Node.js とサーバーの配置

```sh
sudo apt-get update
sudo apt-get install -y nodejs npm
sudo useradd --system --home /opt/typerank --shell /usr/sbin/nologin typerank
sudo mkdir -p /opt/typerank
sudo cp -a /path/to/typerank/server/. /opt/typerank/server/
cd /opt/typerank/server
sudo npm ci --omit=dev
sudo mkdir -p data
sudo chown -R typerank:typerank /opt/typerank
```

### 2. systemd サービス

`/etc/systemd/system/typerank.service`:

```ini
[Unit]
Description=TypeRank ranking server
After=network-online.target
Wants=network-online.target

[Service]
User=typerank
WorkingDirectory=/opt/typerank/server
Environment=HOST=127.0.0.1
Environment=PORT=8787
Environment=TYPERANK_DATA_FILE=/opt/typerank/server/data/state.json
Environment=NODE_ENV=production
ExecStart=/usr/bin/node server.mjs
Restart=on-failure
NoNewPrivileges=yes
PrivateTmp=yes
UMask=0077
MemoryMax=256M
TasksMax=64
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now typerank
curl -s http://127.0.0.1:8787/health
```

### 3. Caddy で TLS 終端 + WebSocket プロキシ

`/etc/caddy/Caddyfile`:

```caddyfile
typerank.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

```sh
sudo systemctl reload caddy
curl -s https://typerank.example.com/health
```

Caddy は WebSocket の `Upgrade` を自動でプロキシし、Let's Encrypt の証明書も取得します。
公開 URL は `wss://typerank.example.com/ws` になります。

### Nginx を使う場合

```nginx
server {
    listen 443 ssl http2;
    server_name typerank.example.com;

    # ssl_certificate / ssl_certificate_key は certbot などで設定

    location /ws {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 120s;
    }

    location /health {
        proxy_pass http://127.0.0.1:8787;
    }
}
```

### 4. 拡張側の設定

TypeRank の既定サーバー URL は公開ドメイン決定後に `package.json` の `typeRank.serverUrl` 既定値へ設定します。
ローカル開発時は VS Code の設定で `typeRank.serverUrl` を `ws://127.0.0.1:8787/ws` にしてください。

## 運用メモ

- 状態ファイルは `server/data/state.json` に 1 ファイルで保存されます。バックアップする場合はこのファイルをコピーします。
- プロセスの異常終了などで最終 15 秒の更新が失われる可能性があります。
- 公開後は `curl https://<domain>/health` で死活確認できます。
- リバースプロキシのアクセスログには接続元 IP が記録されます。プライバシーポリシーに記載してください。

## テスト

```sh
cd typerank/server
npm test
```
