// In-memory ring buffer of the plugin's own log lines, so diagnostic reports work without
// asking the user to enable Zotero's global Debug Output Logging.

const MAX_LOGS = 80
const MAX_LINE_LEN = 300

const entries: string[] = []

export function pushLog(message: string, now: Date = new Date()): void {
  const time = now.toISOString().slice(11, 19)
  const clean = message.replace(/[\r\n]+/g, ' ').trim()
  const line = `${time} ${clean}`
  const clipped = line.length > MAX_LINE_LEN ? `${line.slice(0, MAX_LINE_LEN - 1)}…` : line
  entries.push(clipped)
  if (entries.length > MAX_LOGS) entries.splice(0, entries.length - MAX_LOGS)
}

export function getRecentLogs(): string[] {
  return entries.slice()
}

export function clearLogs(): void {
  entries.length = 0
}
