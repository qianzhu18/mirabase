// Deployment contract entry point: deploy scripts run `node dist/migrate-rolling.js` for zero-downtime upgrades. It
// only forwards to bootstrap/migrate-rolling.ts. Do not remove: the rolling path relies on this file being absent from
// old images, where it fails instead of migrating.
import "./bootstrap/migrate-rolling.js"
