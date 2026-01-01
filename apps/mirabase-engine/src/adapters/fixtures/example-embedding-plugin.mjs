// An embedding provider plugin. Load it with MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/this-file.mjs and select it
// with MIRABASE_EMBEDDING=example-trigrams. It hashes letter trigrams into a fixed number of dimensions, so it needs no
// network and no model: useful to try the plugin interface, not to rank by meaning.
import { createHash } from "node:crypto"

function embedOne(text, dimensions) {
  const vector = new Array(dimensions).fill(0)
  const padded = ` ${text.toLowerCase()} `
  for (let index = 0; index + 3 <= padded.length; index += 1) {
    const digest = createHash("sha256").update(padded.slice(index, index + 3)).digest()
    vector[digest.readUInt32BE(0) % dimensions] += 1
  }
  const norm = Math.hypot(...vector) || 1
  return vector.map((value) => value / norm)
}

export default {
  name: "example-trigrams",
  register(api) {
    api.embedding.register("example-trigrams", ({ env }) => {
      const dimensions = Number(env.MIRABASE_EXAMPLE_EMBED_DIM ?? "256")
      if (!Number.isInteger(dimensions) || dimensions < 8 || dimensions > 4096) {
        throw new Error("MIRABASE_EXAMPLE_EMBED_DIM must be an integer from 8 to 4096")
      }
      return {
        model: "example-trigrams-v1",
        dimensions,
        async embed(texts, _kind, signal) {
          signal?.throwIfAborted()
          return texts.map((text) => embedOne(text, dimensions))
        },
      }
    })
  },
}
