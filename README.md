# TypeRank — 入力ランキング

Visual Studio Marketplace: <https://marketplace.visualstudio.com/items?itemName=natunoastudio.typerank>

VS Code のサイドバーで、エディタへの入力数を使った匿名ランキングを表示する拡張です。
オプトイン方式で、参加するまで何も送信しません。

![TypeRank ダッシュボード](docs/images/dashboard-dark.png)

## できること

- アクティビティバーの TypeRank からサイドバーに表示（エディタのタブを占有しません）
- 1分 / 5分 / 30分 / 1時間 / 24時間のローリングランキング
- 通常のエディタ入力を集計（Backspace / Delete などの削除も含む）
- 上位20人と自分の順位を表示
- ステータスバーに直近1分の入力数と順位を表示
- ニックネームを変更可能

## 使い方

1. アクティビティバーの TypeRank アイコン、またはステータスバーの `⌨ TypeRank` をクリック
2. 同意画面を確認して **参加する** を押す
3. 期間タブを切り替えたり、ニックネームを変更して使う
4. やめるときは **退出** を押す（サーバー上のデータも削除されます）

![同意画面](docs/images/consent.png)

## 入力数の数え方

VS Code のエディタへの入力を、変更イベントからおおよそで数えています。
ペースト・整形・Undo/Redo、ターミナルや検索での入力は含みません。物理キーを直接数えているわけではないため、補完や自動で閉じる括弧などで実際の回数とずれることがあります。

## プライバシー

- オプトインです。有効にするまでデータは送信しません。
- 送信するのは入力数・ニックネーム・ランダムなクライアント ID だけです。コードやファイル名は送信しません。
- 退出するとサーバー上のあなたのデータを削除します。

## 設定

| 設定 | 既定値 | 説明 |
| --- | --- | --- |
| `typeRank.enabled` | `false` | 入力数の集計とランキングへの参加（オプトイン） |
| `typeRank.serverUrl` | `wss://typerank.natunoastudio.com/ws` | 接続先サーバーの WebSocket URL |

## 動作環境

- VS Code 1.102 以降

![ライトテーマ](docs/images/dashboard-light.png)

---

*NATUNOA Studio / natu079*
