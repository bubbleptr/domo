export function noticeTitle(title: string): string {
  const line = title.trim().replace(/\s+/gu, " ");
  const chars = Array.from(line);
  return chars.length > 60 ? chars.slice(0, 60).join("") + "…" : line;
}

export function elapsedTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}
