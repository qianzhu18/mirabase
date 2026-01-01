import { expect, test } from "vitest"

import { durableMemoryFacts } from "./content-attribution.js"

test("confirmed agent memory remains fact-eligible when attribution describes another person", () => {
  // Given: a trusted connector confirmed a conversation as durable agent memory,
  // while the classifier correctly says the remembered event is not the user's own life.
  const fact = {
    id: "fact-agent-memory",
    kind: "summary",
    statement: "Priya attended a book club meeting on 7 May 2023",
    sources: [{ rawEventId: "conversation-1" }],
  }
  const attributions = new Map([
    [
      "conversation-1",
      {
        rawEventId: "conversation-1",
        collection: "notes",
        topics: ["reading"],
        contentRole: "consumed" as const,
        userRelation: "external" as const,
        relationReason: "The remembered event concerns Priya, not the local user.",
        sourceMetadata: {
          sourceType: "amb",
          captureKind: "text",
          capturedAt: "2023-05-08T13:56:00.000Z",
        },
      },
    ],
  ])

  // When: fact eligibility is evaluated with the confirmed-memory evidence set.
  const eligible = durableMemoryFacts([fact], attributions, new Set(["conversation-1"]))

  // Then: the fact is retained as agent memory without being re-labelled as a user fact.
  expect(eligible).toEqual([fact])
})
