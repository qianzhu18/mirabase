import { defineConfig } from "vitest/config"

// Stops vitest's upward config lookup inside the package; otherwise `pnpm -C sdk test` would pick up the root projects
// config and resolve its globs against sdk.
export default defineConfig({
  test: {},
})
