import type { WindowKey } from "./protocol";
import { WINDOW_KEYS, WINDOW_SECONDS } from "./windowKeys";

export const BUCKET_SECONDS = 5;
const FINE_WINDOW_SECONDS = 86400;
const PENDING_CAP = 300;

export interface TextChangeLike {
  readonly text: string;
  readonly rangeLength: number;
}

/**
 * ドキュメント変更から「キー入力」に近い回数を推定する。
 * - 1〜2 文字の挿入は文字数ぶん
 * - 1〜2 文字の削除は 1 回
 * - それ以上のペーストや整形は 0
 * - Undo / Redo (reason 1 / 2) は 0
 */
export function countKeyLikeChanges(
  changes: readonly TextChangeLike[],
  reason?: number
): number {
  if (reason === 1 || reason === 2) return 0;
  let count = 0;
  for (const change of changes) {
    const textLength = change.text.length;
    if (textLength === 0) {
      if (change.rangeLength >= 1 && change.rangeLength <= 2) {
        count += 1;
      }
    } else if (textLength <= 2) {
      count += textLength;
    }
  }
  return count;
}

/**
 * ローカル側のローリング集計 (5 秒バケット) と、サーバーへ送る未送信数。
 */
export class RollingCounter {
  private readonly buckets = new Map<number, number>();
  private pending = 0;

  constructor(
    private readonly windows: Record<WindowKey, number> = WINDOW_SECONDS
  ) {}

  add(count: number, nowMs = Date.now()): void {
    if (!Number.isInteger(count) || count <= 0) return;
    const bucket = Math.floor(nowMs / (BUCKET_SECONDS * 1000));
    this.buckets.set(bucket, (this.buckets.get(bucket) ?? 0) + count);
    this.pending = Math.min(PENDING_CAP, this.pending + count);
    this.prune(nowMs);
  }

  private prune(nowMs: number): void {
    const sec = Math.floor(nowMs / 1000);
    const cutoffBucket = Math.floor(
      (sec - FINE_WINDOW_SECONDS) / BUCKET_SECONDS
    );
    for (const bucket of this.buckets.keys()) {
      if (bucket <= cutoffBucket) this.buckets.delete(bucket);
      else break;
    }
  }

  counts(nowMs = Date.now()): Record<WindowKey, number> {
    const sec = Math.floor(nowMs / 1000);
    const result = {
      "60": 0,
      "300": 0,
      "1800": 0,
      "3600": 0,
      "86400": 0,
    } as Record<WindowKey, number>;

    for (const [bucket, count] of this.buckets) {
      const bucketEnd = (bucket + 1) * BUCKET_SECONDS;
      for (const key of WINDOW_KEYS) {
        if (bucketEnd > sec - (this.windows[key] ?? 0)) {
          result[key] = (result[key] ?? 0) + count;
        }
      }
    }
    return result;
  }

  consumePending(): number {
    const value = this.pending;
    this.pending = 0;
    return value;
  }

  restorePending(count: number): void {
    if (!Number.isInteger(count) || count <= 0) return;
    this.pending = Math.min(PENDING_CAP, this.pending + count);
  }

  reset(): void {
    this.buckets.clear();
    this.pending = 0;
  }
}
