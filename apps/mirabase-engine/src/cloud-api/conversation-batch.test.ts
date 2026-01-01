import { expect, test } from "vitest"

import { conversationBatchText } from "./conversation-batch.js"
import { redactContentSecrets } from "./content-secrets.js"
import { textPlan } from "./entry-ingest.js"

// Secrets are redacted per message only. A second pass over the rendered transcript would cross message boundaries: the
// separators of rules such as `password:` and `api_key=` (`\s*[:=]\s*`) match newlines, so a message ending in
// `Password:` would swallow the header of the next message, merge the two and report a secret that does not exist.

const HEAD = /(?:^|\n\n)\[(?:\d{4}-\d{2}-\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) \d{2}:\d{2}|message time unknown)\] (\w+): /gu
const AT = Date.UTC(2026, 10, 18, 10, 0, 30)

function batch(contents: readonly string[], redact = true) {
  const text = conversationBatchText(contents.map((content, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content, timestamp: AT + index })), redact)
  if (text === undefined) throw new Error("no message with text")
  return text
}

test.each([
  "The login form asks for two things. Username: sam. Password:",
  "What goes after api_key=",
  "The env file has a line SECRET_KEY =",
  "It says client_secret:",
  'The response starts with {"access_token":',
  "password:\n\n",
])("a message ending in %j does not swallow the next message header and the receipt count stays exact", (ending) => {
  const reply = "I can't know your password, but you can reset it from Settings."
  const stored = batch([ending, reply])
  expect([...stored.content.matchAll(HEAD)].map((head) => head[1])).toEqual(["user", "assistant"])
  expect(stored.content).toBe(`[2026-11-18 (Wed) 10:00] user: ${ending}\n\n[2026-11-18 (Wed) 10:00] assistant: ${reply}`)
  expect(stored.content).not.toContain("[redacted")
  expect(stored).toMatchObject({ redacted: 0, messages: 2 })
  // Shows that these inputs do trigger the rule when the rendered transcript is redacted as a whole.
  expect(redactContentSecrets(stored.content)).toMatchObject({ redacted: 1 })
})

test("secrets in each message are redacted and counted once, and a second pass changes nothing", () => {
  const stored = batch([
    "staging password=hunter2hunter2 and the key sk-live-abcdefghijklmnop1234",
    "Use Bearer abcDEF123456ghiJKL7890 for now. Password:",
    "ok, and api_key: zzzzzzzz1234",
  ])
  expect(stored.redacted).toBe(4)
  expect(stored.content).toBe([
    "[2026-11-18 (Wed) 10:00] user: staging password=[redacted] and the key [redacted-key]",
    "[2026-11-18 (Wed) 10:00] assistant: Use Bearer [redacted] for now. Password:",
    "[2026-11-18 (Wed) 10:00] user: ok, and api_key: [redacted]",
  ].join("\n\n"))
  expect(redactContentSecrets("staging password=[redacted] and the key [redacted-key]")).toMatchObject({ redacted: 0 })
})

test("a private key block within one message is redacted whole and is not paired across messages", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"
  expect(batch([`here it is\n${pem}`, "rotate it"])).toMatchObject({
    content: "[2026-11-18 (Wed) 10:00] user: here it is\n[redacted-private-key]\n\n[2026-11-18 (Wed) 10:00] assistant: rotate it",
    redacted: 1,
  })
  const split = batch(["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA", "what is that?", "-----END RSA PRIVATE KEY-----"])
  expect([...split.content.matchAll(HEAD)]).toHaveLength(3)
  expect(split.redacted).toBe(0)
})

test("text is untouched without redaction, messages without text are skipped, and an empty batch returns undefined", () => {
  expect(batch(["password=hunter2hunter2", "ok"], false)).toMatchObject({
    content: "[2026-11-18 (Wed) 10:00] user: password=hunter2hunter2\n\n[2026-11-18 (Wed) 10:00] assistant: ok", redacted: 0,
  })
  const kept = conversationBatchText([
    { role: "user", content: [{ text: "one" }, { text: "" }, {}, { text: "two" }] },
    { role: "assistant", content: null },
    { role: "assistant", content: " \n﻿" },
    { role: "assistant" },
    { role: "assistant", content: "three", timestamp: AT },
  ], true)
  expect(kept).toEqual({
    content: "[message time unknown] user: one\ntwo\n\n[2026-11-18 (Wed) 10:00] assistant: three", occurredAt: "2026-11-18T10:00:30.000Z", messages: 2, redacted: 0,
    roles: ["user", "assistant"],
  })
  expect(conversationBatchText([{ role: "user", content: "  " }, { role: "assistant", content: null }], true)).toBeUndefined()
})

// A `kind: "text"` write is one passage, so the paragraph after `password:` and a blank line is still redacted.
test("plain text writes are redacted as one passage", () => {
  const plan = textPlan({ kind: "text", text: "notes\npassword:\n\nhunter2hunter2 is the old one", title: "key sk-live-abcdefghijklmnop1234", redact_secrets: true }, {})
  expect(plan.capture.kind === "bytes" ? Buffer.from(plan.capture.body).toString("utf8") : "").toBe("notes\npassword:\n\n[redacted] is the old one")
  expect(plan.title).toBe("key [redacted-key]")
  expect(plan.secretsRedacted).toBe(2)
  expect(textPlan({ kind: "text", text: "password=hunter2hunter2" }, {})).not.toHaveProperty("secretsRedacted")
})
