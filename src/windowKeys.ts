import type { WindowKey } from "./protocol";

export const WINDOW_KEYS: readonly WindowKey[] = [
  "60",
  "300",
  "1800",
  "3600",
  "86400",
];

export const WINDOW_SECONDS: Record<WindowKey, number> = {
  "60": 60,
  "300": 300,
  "1800": 1800,
  "3600": 3600,
  "86400": 86400,
};

export const WINDOW_LABELS: Record<WindowKey, string> = {
  "60": "1分",
  "300": "5分",
  "1800": "30分",
  "3600": "1時間",
  "86400": "24時間",
};
