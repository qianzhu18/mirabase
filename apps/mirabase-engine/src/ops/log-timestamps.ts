// Stamps every line of the process log with a time.
//
// Wraps `console` instead of changing each call site, so no site is missed. Native V8 crash output (such as a fatal
// OOM) writes to the fd directly and gets no stamp, but the surrounding lines do.
const pad = (value: number, width = 2): string => String(value).padStart(width, "0")

// Local time with milliseconds. Local rather than UTC: the reader sits at this machine and matches against the moment
// of an action.
export function logTimestamp(now: Date): string {
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.` +
    `${pad(now.getMilliseconds(), 3)}`
  )
}

let installed = false

// Idempotent: repeated calls do not nest prefixes such as `[t] [t] message`.
export function installTimestampedLogging(clock: () => Date = () => new Date()): void {
  if (installed) return
  installed = true
  const original = {
    log: console.log.bind(console),
    error: console.error.bind(console),
    warn: console.warn.bind(console),
  }
  console.log = (...args: readonly unknown[]): void => original.log(`[${logTimestamp(clock())}]`, ...args)
  console.error = (...args: readonly unknown[]): void => original.error(`[${logTimestamp(clock())}]`, ...args)
  console.warn = (...args: readonly unknown[]): void => original.warn(`[${logTimestamp(clock())}]`, ...args)
}
