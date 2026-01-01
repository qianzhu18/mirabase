/**
 * vitest setupFiles: replaces the database driver so suites use isolated schemas on a real PostgreSQL, without changing
 * the production open path.
 */

import "./install-test-edition.js"

import { useDbDriver } from "../db/db.js"

import { openTestDb } from "./pg-test-db.js"

useDbDriver(openTestDb)
