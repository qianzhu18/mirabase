import { describe, expect, test } from "vitest"

import { resolveListenPort } from "./listen-port.js"

describe("resolveListenPort", () => {
  test("defaults to 4010 when unset or empty", () => {
    expect(resolveListenPort({})).toBe(4010)
    expect(resolveListenPort({ MIRABASE_PORT: "  " })).toBe(4010)
  })

  test("reads a port number", () => {
    expect(resolveListenPort({ MIRABASE_PORT: "8080" })).toBe(8080)
    expect(resolveListenPort({ MIRABASE_PORT: " 0 " })).toBe(0)
  })

  // What the kubelet injects for a Service named `mirabase`; it reached `listen` as NaN before.
  test("a Kubernetes service link is refused with the variable's name and the way out", () => {
    expect(() => resolveListenPort({ MIRABASE_PORT: "tcp://10.96.12.7:80" })).toThrow(
      /MIRABASE_PORT must be a port number.*tcp:\/\/10\.96\.12\.7:80.*enableServiceLinks: false/u,
    )
  })

  test("other values that are not ports are refused", () => {
    for (const value of ["65536", "40x0", "-1", "4010.5"]) {
      expect(() => resolveListenPort({ MIRABASE_PORT: value })).toThrow(/MIRABASE_PORT must be a port number/u)
    }
  })
})
