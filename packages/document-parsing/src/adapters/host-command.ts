import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FilePayload } from '../domain/document.js'
import type { RecognitionResult } from '../ports/media.js'
const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024
/**
 * On timeout or cancellation SIGTERM is sent first; after this grace period, SIGKILL.
 */
const KILL_GRACE_MS = 2_000
/**
 * After the command exits, background children may still hold the output pipes. The wait for them to close stops after
 * this long: the command's output was already written at exit.
 */
const PIPE_DRAIN_MS = 1_000

type ShellOptions = {
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly env?: Record<string, string>
}

/**
 * Runs a shell command in its own process group (`detached` makes sh the group leader). On timeout, cancellation,
 * output overflow, or children still holding the pipes after exit, the whole group is stopped: SIGTERM, grace period,
 * SIGKILL. Only exit code 0 counts as success; timeout, cancellation and death by signal have no exit code
 * (`status: null`) and carry `spawnError`.
 */
function runShell(command: string, options: ShellOptions): Promise<RecognitionResult> {
  if (options.signal?.aborted === true) {
    return Promise.resolve({ stdout: '', stderr: '', status: null, spawnError: 'The operation was aborted' })
  }
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    let failure: string | undefined
    let exitCode: number | null | undefined
    let exitSignal: NodeJS.Signals | null = null
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let drainTimer: ReturnType<typeof setTimeout> | undefined

    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, signal)
      } catch {
        // ESRCH: the group is already empty, which is the goal.
      }
    }
    const terminate = (reason: string): void => {
      if (failure === undefined) failure = reason
      signalGroup('SIGTERM')
      if (killTimer === undefined) killTimer = setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS)
    }
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      options.signal?.removeEventListener('abort', onAbort)
      // The command has exited; children left in the group (background jobs, grandchildren ignoring TERM) have no
      // reason to keep running.
      signalGroup('SIGKILL')
      if (killTimer !== undefined) clearTimeout(killTimer)
      child.stdout?.destroy()
      child.stderr?.destroy()
      const out = Buffer.concat(stdout).toString('utf8')
      const err = Buffer.concat(stderr).toString('utf8')
      if (failure === undefined && exitCode === 0) {
        resolve({ stdout: out, stderr: err, status: 0 })
        return
      }
      if (failure === undefined && typeof exitCode === 'number') {
        resolve({ stdout: out, stderr: err, status: exitCode })
        return
      }
      resolve({
        stdout: out,
        stderr: err,
        status: null,
        spawnError: failure ?? `Command was killed with ${exitSignal ?? 'an unknown signal'}`,
      })
    }
    const collect = (sink: Buffer[]) => (chunk: Buffer): void => {
      outputBytes += chunk.length
      if (outputBytes > MAX_COMMAND_OUTPUT_BYTES) {
        terminate(`command output exceeded ${MAX_COMMAND_OUTPUT_BYTES} bytes`)
        return
      }
      sink.push(chunk)
    }
    function onAbort(): void {
      terminate('The operation was aborted')
    }

    const timeoutTimer = setTimeout(() => terminate(`Command timed out after ${options.timeoutMs}ms`), options.timeoutMs)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', collect(stdout))
    child.stderr?.on('data', collect(stderr))
    child.on('error', (error) => {
      if (failure === undefined) failure = error.message
      exitCode = null
      finish()
    })
    child.on('exit', (code, signal) => {
      exitCode = code
      exitSignal = signal
      clearTimeout(timeoutTimer)
      // Normally 'close' follows at once; if not, a child still holds the pipes.
      drainTimer = setTimeout(finish, PIPE_DRAIN_MS)
    })
    child.on('close', finish)
  })
}

export async function runHostCommand(
  command: string,
  file: FilePayload,
  options: {
    readonly tempFilename: string
    readonly tempPrefix: string
    readonly timeoutMs: number
    /**
     * Recomputes the timeout from the input written to disk (for example scaling with audio duration). Overrides
     * `timeoutMs` when given; if it throws, `timeoutMs` applies.
     */
    readonly resolveTimeoutMs?: (inputPath: string) => Promise<number>
    readonly signal?: AbortSignal
    /**
     * Extra environment variables for the command, such as OCR_PAGE_FROM/OCR_PAGE_TO for per-slice OCR of a scanned
     * PDF. Without it only process.env is inherited.
     */
    readonly env?: Record<string, string>
  },
): Promise<RecognitionResult> {
  if (!/^[A-Za-z0-9_-]+$/.test(options.tempPrefix) || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(options.tempFilename)) {
    throw new TypeError('temporary command paths must use fixed safe names')
  }
  const dir = await mkdtemp(join(tmpdir(), options.tempPrefix))
  try {
    const inputPath = join(dir, options.tempFilename)
    await writeFile(inputPath, file.bytes)
    const timeoutMs = options.resolveTimeoutMs === undefined
      ? options.timeoutMs
      : await options.resolveTimeoutMs(inputPath).catch(() => options.timeoutMs)
    const resolved = command.includes("{input}")
      ? command.replaceAll("{input}", inputPath)
      : `${command} ${inputPath}`
    // Non-zero exit, timeout, spawn failure and cancellation are reported in the return value for the caller to tell
    // apart; nothing is thrown.
    return await runShell(resolved, {
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.env === undefined ? {} : { env: options.env }),
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
