import { spawn } from "node:child_process"
import { constants } from "node:fs"
import { lstat, mkdtemp, mkdir, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, extname, join } from "node:path"
import { pathToFileURL } from "node:url"

import type { FilePayload } from "@mirabase/document-parsing"

import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { ProviderRateLimitError } from "../processing-contracts/rate-limit.js"
import { MAX_UPLOAD_BYTES } from "./upload-limits.js"
import { classifyLegacyOffice } from "./legacy-office-config.js"
import { OFFICE_MIME } from "./office.js"

export type LegacyOfficeConversionFailure =
  | "legacy_office_convert_failed"
  | "legacy_office_convert_timeout"
  | "legacy_office_convert_unavailable"
  | "legacy_office_input_too_large"
  | "legacy_office_output_too_large"

export class LegacyOfficeConversionError extends PermanentProcessingError {
  constructor(readonly code: LegacyOfficeConversionFailure, detail = "could not read this file") {
    super(`${code}: ${detail}`)
  }
}

export type LegacyOfficeConversionOptions = {
  readonly signal?: AbortSignal
  /** Host executable seam; production uses soffice on PATH. Never accepts document input. */
  readonly executable?: string
  readonly tempRoot?: string
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
}

// Settings are declared in LibreOffice's officecfg/registry/schema/org/openoffice/
// Office/{Common,Writer,Calc}.xcs and Inet.xcs. Writer Never=2; Calc Never=1.
// https://github.com/LibreOffice/core/tree/master/officecfg/registry/schema/org/openoffice
// A fresh profile has no trusted locations/certificates. This disables macros,
// DDE/OLE active content and automatic link updates; proxies fail closed for HTTP(S).
// These are application controls, NOT an OS network/filesystem sandbox: the engine
// task still has egress. A compromised soffice can bypass them. Do not claim otherwise.
const PROFILE_SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">
 <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
 <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
 <prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop>
 <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update">
 <prop oor:name="Link" oor:op="fuse"><value>2</value></prop>
 <prop oor:name="Field" oor:op="fuse"><value>false</value></prop>
 <prop oor:name="Chart" oor:op="fuse"><value>false</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update">
 <prop oor:name="Link" oor:op="fuse"><value>1</value></prop>
</item>
<item oor:path="/org.openoffice.Inet/Settings">
 <prop oor:name="ooInetProxyType" oor:op="fuse"><value>2</value></prop>
 <prop oor:name="ooInetHTTPProxyName" oor:op="fuse"><value>127.0.0.1</value></prop>
 <prop oor:name="ooInetHTTPProxyPort" oor:op="fuse"><value>9</value></prop>
 <prop oor:name="ooInetHTTPSProxyName" oor:op="fuse"><value>127.0.0.1</value></prop>
 <prop oor:name="ooInetHTTPSProxyPort" oor:op="fuse"><value>9</value></prop>
 <prop oor:name="ooInetNoProxy" oor:op="fuse"><value></value></prop>
</item>
</oor:items>`

// One CPU-heavy child per worker process, shared across all parser instances.
// Ownership is handed directly to the next waiter; new arrivals cannot jump it.
let running = false
const waiting: Array<() => void> = []

async function acquireConversion(signal: AbortSignal | undefined, timeoutMs: number): Promise<() => void> {
  signal?.throwIfAborted()
  if (running) {
    await new Promise<void>((resolve, reject) => {
      const leave = (error: unknown): void => {
        const index = waiting.indexOf(grant)
        if (index !== -1) waiting.splice(index, 1)
        cleanup()
        reject(error)
      }
      const abort = (): void => leave(signal?.reason)
      // Saturation says nothing about this input: hand it back to the same
      // retryable busy channel used by OCR instead of permanently failing it.
      const timer = setTimeout(() => leave(new ProviderRateLimitError("legacy_office_convert_busy: conversion queue wait exceeded", 90)), timeoutMs)
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
      }
      const grant = (): void => { cleanup(); resolve() }
      waiting.push(grant)
      signal?.addEventListener("abort", abort, { once: true })
    })
  } else running = true
  return () => {
    const next = waiting.shift()
    if (next === undefined) running = false
    else next()
  }
}

function conversionEnvironment(directory: string): NodeJS.ProcessEnv {
  // Do not inherit provider credentials, NODE_OPTIONS, loader paths, display, or
  // the worker's proxy bypasses. HOME/TMPDIR point only at this private run.
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: directory,
    TMPDIR: directory,
    XDG_CONFIG_HOME: directory,
    XDG_CACHE_HOME: directory,
    LANG: "C.UTF-8",
    SAL_USE_VCLPLUGIN: "svp",
    http_proxy: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9",
    all_proxy: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9",
    no_proxy: "",
    NO_PROXY: "",
  }
}

async function readOutput(path: string, maximum: number): Promise<Uint8Array> {
  // Reject symlinks/FIFOs before reading; the child must leave one regular output.
  const output = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await output.stat()
    if (!info.isFile() || info.size === 0) throw new LegacyOfficeConversionError("legacy_office_convert_failed")
    if (info.size > maximum) throw new LegacyOfficeConversionError("legacy_office_output_too_large")
    // Bound the read itself even if an output changes after stat().
    const buffer = Buffer.alloc(info.size + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await output.read(buffer, size, buffer.length - size, null)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size > info.size) throw new LegacyOfficeConversionError("legacy_office_output_too_large")
    return buffer.subarray(0, size)
  } finally {
    await output.close()
  }
}

/** Original bytes are only copied into a private scratch directory, never overwritten. */
export async function convertLegacyOffice(file: FilePayload, options: LegacyOfficeConversionOptions = {}): Promise<FilePayload> {
  if (file.bytes.byteLength > MAX_UPLOAD_BYTES) throw new LegacyOfficeConversionError("legacy_office_input_too_large")
  const release = await acquireConversion(options.signal, options.timeoutMs ?? 90_000)
  try {
    return await convertInSlot(file, options)
  } finally {
    release()
  }
}

async function convertInSlot(file: FilePayload, options: LegacyOfficeConversionOptions): Promise<FilePayload> {
  options.signal?.throwIfAborted()
  const type = classifyLegacyOffice(file.filename, file.mime)
  if (type === undefined) throw new LegacyOfficeConversionError("legacy_office_convert_failed", "unsupported source type")
  let directory: string | undefined
  try {
    const scratch = await mkdtemp(join(options.tempRoot ?? tmpdir(), "mirabase-office-"))
    directory = scratch
    const profile = join(scratch, "profile")
    const output = join(scratch, "output")
    const outputPath = join(output, `input.${type.format}`)
    const maxOutputBytes = options.maxOutputBytes ?? 64 * 1024 * 1024
    await mkdir(join(profile, "user"), { recursive: true, mode: 0o700 })
    await mkdir(output, { mode: 0o700 })
    await writeFile(join(profile, "user", "registrymodifications.xcu"), PROFILE_SETTINGS, { mode: 0o600 })
    const input = join(scratch, `input${type.extension}`)
    await writeFile(input, file.bytes, { mode: 0o600, flag: "wx" })
    options.signal?.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const child = spawn(options.executable ?? "soffice", [
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        "--headless", "--nologo", "--nodefault", "--norestore",
        "--convert-to", type.format, "--outdir", output, input,
      ], { cwd: scratch, env: conversionEnvironment(scratch), detached: true, stdio: "ignore" })
      let failure: Error | undefined
      let closed = false
      const killGroup = (): void => {
        if (child.pid === undefined) return
        try { process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") }
      }
      const abort = (): void => {
        failure ??= options.signal?.reason instanceof Error ? options.signal.reason : new Error("The operation was aborted")
        killGroup()
      }
      const timer = setTimeout(() => {
        failure ??= new LegacyOfficeConversionError("legacy_office_convert_timeout")
        killGroup()
      }, options.timeoutMs ?? 90_000)
      // Stop a growing output before the time limit. The final descriptor read
      // remains bounded even when soffice exits between polling intervals.
      const outputTimer = setInterval(() => {
        void lstat(outputPath).then((info) => {
          if (closed || (info.isFile() && info.size <= maxOutputBytes)) return
          failure ??= new LegacyOfficeConversionError(info.isFile() ? "legacy_office_output_too_large" : "legacy_office_convert_failed")
          killGroup()
        }, () => { /* output is absent until the export starts */ })
      }, 100)
      options.signal?.addEventListener("abort", abort, { once: true })
      child.once("error", () => { failure ??= new LegacyOfficeConversionError("legacy_office_convert_unavailable") })
      child.once("close", (code) => {
        closed = true
        clearTimeout(timer)
        clearInterval(outputTimer)
        options.signal?.removeEventListener("abort", abort)
        // A wrapper may exit while soffice.bin is alive; never leave descendants
        // holding this profile or running after we release the conversion slot.
        killGroup()
        if (failure !== undefined) reject(failure)
        else if (code === 0) resolve()
        else reject(new LegacyOfficeConversionError("legacy_office_convert_failed"))
      })
      if (options.signal?.aborted) abort()
    })
    const bytes = await readOutput(outputPath, maxOutputBytes)
    const mime = [...OFFICE_MIME].find(([, format]) => format === type.format)?.[0]
    if (mime === undefined) throw new LegacyOfficeConversionError("legacy_office_convert_failed")
    return { bytes, filename: `${basename(file.filename, extname(file.filename))}.${type.format}`, mime }
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason
    if (error instanceof LegacyOfficeConversionError) throw error
    throw new LegacyOfficeConversionError("legacy_office_convert_failed")
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
}
