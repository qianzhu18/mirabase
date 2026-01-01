/**
 * Installs the schema edition the suites run under, before any test reads it (`migrations/registry.ts`).
 *
 * A build that has installs that edition; a build without the file runs the default one. The
 * path is computed, so the file is neither a compile-time nor a packaging dependency of this module.
 */
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"

const editionModule = new URL(["..", "hosted", "test-edition.ts"].join("/"), import.meta.url)

if (existsSync(fileURLToPath(editionModule))) await import(editionModule.href)
