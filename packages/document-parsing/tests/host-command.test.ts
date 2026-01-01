import { expect, test } from 'vitest'
import { access, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { runHostCommand } from '../src/index.js'
const file = { filename: "uploaded'; touch /tmp/not-allowed; .png", mime: 'image/png', bytes: new TextEncoder().encode('测试内容') }
const options = { tempFilename: 'input.png', tempPrefix: 'mirabase-command-test-', timeoutMs: 1000 }

test('writes exact bytes, uses safe generated filename and removes the directory', async () => {
  const result = await runHostCommand('printf "%s\n" "{input}"; cat "{input}"', file, options)
  expect(result.status).toBe(0)
  const [path, content] = result.stdout.split('\n')
  expect(content).toBe('测试内容')
  expect(path).toMatch(/input\.png$/)
  await expect(access(dirname(path!))).rejects.toThrow()
})
test('legacy appended path and environment channel are preserved', async () => {
  const result = await runHostCommand('cat', file, { ...options, env: { MIRABASE_OUTPUT_FORMAT: 'json' } })
  expect(result.stdout).toBe('测试内容')
  const env = await runHostCommand(': "{input}"; printf "%s:%s" "$MIRABASE_OUTPUT_FORMAT" "$OCR_PAGE_FROM"', file,
    { ...options, env: { MIRABASE_OUTPUT_FORMAT: 'json', OCR_PAGE_FROM: '9' } })
  expect(env.stdout).toBe('json:9')
})
test('nonzero exit retains code and stderr and cleans input', async () => {
  const result = await runHostCommand('printf "%s" "{input}"; printf "failure" >&2; exit 7', file, options)
  expect(result).toMatchObject({ status: 7, stderr: 'failure' })
  await expect(access(dirname(result.stdout))).rejects.toThrow()
})
test('timeout returns a failed stage and cleans the temporary directory', async () => {
  const tempPrefix = `mirabase-command-timeout-${randomUUID()}-`
  const result = await runHostCommand('exec sleep 10; : "{input}"', file, { ...options, tempPrefix, timeoutMs: 30 })
  expect(result.status).toBeNull()
  expect(result.spawnError).toBeTruthy()
  // A timeout may happen before the child prints anything. Inspect this call's
  // unique directory prefix instead of treating empty stdout as a file path.
  expect((await readdir(tmpdir())).filter(name => name.startsWith(tempPrefix))).toEqual([])
})
test('a pre-aborted request does not execute and still cleans its temporary input', async () => {
  const controller = new AbortController(); controller.abort()
  const tempPrefix = `mirabase-command-abort-${randomUUID()}-`
  const result = await runHostCommand('cat "{input}"', file, { ...options, tempPrefix, signal: controller.signal })
  expect(result.status).toBeNull()
  expect(result.stdout).toBe('')
  expect((await readdir(tmpdir())).filter(name => name.startsWith(tempPrefix))).toEqual([])
})
test.each(['../escape', 'name;touch bad', 'name with space', "name'quoted"])
  ('rejects unsafe public adapter filename %s before execution', async (tempFilename) => {
    await expect(runHostCommand('true', file, { ...options, tempFilename })).rejects.toThrow('fixed safe names')
  })
test('a timeout resolved from the written input replaces the static timeout', async () => {
  const seen: string[] = []
  const fast = await runHostCommand('exec sleep 10; : "{input}"', file, {
    ...options,
    timeoutMs: 60_000,
    resolveTimeoutMs: async (inputPath) => { seen.push(inputPath); return 30 },
  })
  expect(fast.status).toBeNull()
  expect(fast.spawnError).toBeTruthy()
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatch(/input\.png$/)
  const slow = await runHostCommand('sleep 0.2; cat "{input}"', file, { ...options, timeoutMs: 30, resolveTimeoutMs: async () => 10_000 })
  expect(slow).toMatchObject({ status: 0, stdout: '测试内容' })
})
test('a command that ignores SIGTERM is killed after the grace period', async () => {
  const started = Date.now()
  const result = await runHostCommand(`trap '' TERM; sleep 8; : "{input}"`, file, { ...options, timeoutMs: 200 })
  const elapsed = Date.now() - started
  expect(result.status).toBeNull()
  expect(result.spawnError).toContain('timed out')
  expect(elapsed).toBeLessThan(5_000)
})
test('a timed-out command takes its whole process group down, including forked helpers', async () => {
  const marker = `mirabase-orphan-${randomUUID()}`
  const started = Date.now()
  // The marker sits in a helper shell's own command line. `exec -a` is a bash extension (dash, Ubuntu's /bin/sh,
  // rejects it), and the trailing `: marker` keeps the helper alive as the sleep's parent instead of exec'ing it.
  const result = await runHostCommand(`sh -c 'sleep 30; : ${marker}' & wait; : "{input}"`, file, { ...options, timeoutMs: 200 })
  expect(result.status).toBeNull()
  expect(Date.now() - started).toBeLessThan(5_000)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const { execFileSync } = await import('node:child_process')
  let survivors = ''
  try { survivors = execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' }).trim() } catch { survivors = '' }
  expect(survivors).toBe('')
})
test('a background helper that keeps stdout open does not hold a finished command hostage', async () => {
  const started = Date.now()
  const result = await runHostCommand(`sleep 20 & printf done; : "{input}"`, file, { ...options, timeoutMs: 10_000 })
  expect(result).toMatchObject({ status: 0, stdout: 'done' })
  expect(Date.now() - started).toBeLessThan(5_000)
})
test('aborting a running command kills it promptly', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const pending = runHostCommand(`sleep 30; : "{input}"`, file, { ...options, timeoutMs: 60_000, signal: controller.signal })
  setTimeout(() => controller.abort(), 100)
  const result = await pending
  expect(result.status).toBeNull()
  expect(result.spawnError).toContain('aborted')
  expect(Date.now() - started).toBeLessThan(5_000)
})
