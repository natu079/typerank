import * as vscode from "vscode";
import type {
  HostToWebviewMessage,
  ViewState,
  WebviewToHostMessage,
  WindowKey,
} from "./protocol";
import { getLeaderboardHtml } from "./webviewHtml";

export interface LeaderboardViewHost {
  getState(): ViewState;
  onEnable(): Promise<void> | void;
  onDisable(): Promise<void> | void;
  onSetNickname(nickname: string): Promise<void> | void;
  onOpenSettings(): void;
}

export class LeaderboardViewProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  /** サイドバーに表示するビューの ID (package.json の contributes.views と一致) */
  public static readonly viewId = "typerank.sidebar";

  private view: vscode.WebviewView | undefined;
  private ready = false;
  private messageSubscription: vscode.Disposable | undefined;
  private titleDisposable: vscode.Disposable | undefined;
  private visibilityDisposable: vscode.Disposable | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly host: LeaderboardViewHost
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    const distUri = vscode.Uri.joinPath(this.context.extensionUri, "dist");
    const mediaUri = vscode.Uri.joinPath(this.context.extensionUri, "media");

    this.view = webviewView;
    this.ready = false;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [distUri, mediaUri],
    };
    webviewView.webview.html = getLeaderboardHtml(
      webviewView.webview,
      this.context.extensionUri
    );
    webviewView.title = "TypeRank";
    webviewView.description = "";

    this.messageSubscription?.dispose();
    this.messageSubscription = webviewView.webview.onDidReceiveMessage(
      (raw: unknown) => this.handleMessage(raw)
    );
    this.titleDisposable?.dispose();
    this.titleDisposable = undefined;
    this.visibilityDisposable?.dispose();
    this.visibilityDisposable = webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible && this.ready) {
        this.update(this.host.getState());
      }
    });
    this.titleDisposable = webviewView.onDidDispose(() => {
      if (this.view !== webviewView) return;
      this.view = undefined;
      this.ready = false;
      this.messageSubscription?.dispose();
      this.messageSubscription = undefined;
      this.visibilityDisposable?.dispose();
      this.visibilityDisposable = undefined;
    });
  }

  /** サイドバーのビューを表示してフォーカスする */
  reveal(): void {
    void Promise.resolve(
      vscode.commands.executeCommand(`${LeaderboardViewProvider.viewId}.focus`)
    ).catch(() => {
      void vscode.commands.executeCommand("workbench.view.extension.typerank");
    });
  }

  update(state: ViewState): void {
    this.post({ type: "state", state });
  }

  updateCounts(counts: Record<WindowKey, number>): void {
    this.post({ type: "counts", counts });
  }

  dispose(): void {
    this.messageSubscription?.dispose();
    this.messageSubscription = undefined;
    this.visibilityDisposable?.dispose();
    this.visibilityDisposable = undefined;
    this.titleDisposable?.dispose();
    this.titleDisposable = undefined;
    this.view = undefined;
    this.ready = false;
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const message = raw as Partial<WebviewToHostMessage>;
    switch (message.type) {
      case "ready":
        this.ready = true;
        this.update(this.host.getState());
        break;
      case "enable":
        void this.host.onEnable();
        break;
      case "disable":
        void this.host.onDisable();
        break;
      case "setNickname":
        if (typeof message.nickname === "string") {
          void this.host.onSetNickname(message.nickname);
        }
        break;
      case "openSettings":
        this.host.onOpenSettings();
        break;
      default:
        break;
    }
  }

  private post(message: HostToWebviewMessage): void {
    const view = this.view;
    if (!view || !this.ready) return;
    void Promise.resolve(view.webview.postMessage(message)).catch(() => {});
  }
}
