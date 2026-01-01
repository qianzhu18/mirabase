// Deployment contract entry point: deploy templates run `node dist/migrate.js`, so this path must not move. It only
// forwards to bootstrap/migrate.ts.
import "./bootstrap/migrate.js"
