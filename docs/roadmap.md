# Roadmap

What we plan to work on after the first public release, and what we do not plan to do. Everything on this page is a
decided direction; there are no dates, and the order inside a section is not a promise. What has shipped is in
[CHANGELOG.md](../CHANGELOG.md).

The public board at [mirabase.io/roadmap](https://mirabase.io/roadmap) shows what is in progress, what is planned and
what people have asked for; vote there for the directions you want. To request a feature, open a
[feature request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml) that starts with the
problem you want solved; for an open question, start a discussion in
[Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas).
Changes to the public API or the data model go through the `rfc` process in [GOVERNANCE.md](../GOVERNANCE.md). If you
want to help with an item, say so in its issue or discussion; most of them have smaller pieces that make good first
contributions.

## With the first release

The release workflow publishes these from the release tag itself ([releasing.md](releasing.md)); they are listed here
because, until that tag exists, the repository builds everything locally.

- **The engine image**, for amd64 and arm64, signed, with an SBOM, on a public registry, built and started with the
  quickstart on both platforms before it gets a tag. Until the tag the Compose files build the image locally.
- **The packages.** The same tag publishes the TypeScript SDK to npm, the Python SDK to PyPI, the CLI to the GitHub
  release, to npm as `@mirabase/cli` and, once `mirabase/homebrew-tap` exists, to the Homebrew tap, and tags the Go
  SDK, with trusted publishing and no long-lived tokens.
- **The Helm chart** as an OCI artifact next to the image. CI already installs it on a kind cluster with
  `values-minimal.yaml` and runs the same checks as the starter; other values have not been run on a cluster yet.

## Near term (the first weeks after the release)

**Operating it**

- **Backup and restore commands for Kubernetes and AWS** (the Compose stack already has `./scripts/self-host.sh backup`
  and `restore`), replacing the manual steps in [self-hosting.md](self-hosting.md#backups), and a command that rebuilds
  the vector index from the database.
- **A dashboard and alert rules** for the metrics the engine already exposes on `/metrics` (queue depth, failures,
  latency), shipped with the repository.
- **`doctor` for Kubernetes and AWS**, like `./scripts/self-host.sh doctor`: one command that checks a deployment
  (database, object store, vector index, model endpoints, migrations) and says what is wrong in plain words.

**Using it**

- **Scenario guides**: memory for a chat application, several agents working on the same files, and bringing in
  existing documents.
- **A clearer configuration reference**: every environment variable marked as required, common or advanced.

## Mid term

- **A plugin SDK.** The provider plugin interfaces (`MIRABASE_PROVIDER_PLUGINS`, gathered today in one source module,
  `apps/mirabase-engine/src/adapters/registry/plugin-api.ts`) published as a versioned package, so a plugin no longer
  copies the types and knows when they change.
- **A cleaner engine layering.** Port interfaces moved out of `adapters/` next to the code that uses them, and the
  engine's dependency container split by layer, so that the upward dependencies listed in
  `scripts/architecture/engine-upward-edges.json` go to zero and the modules stop forming one cycle
  ([Architecture](architecture.md#layers-and-the-dependency-rule)).
- **Named extension points.** Registries for file types (parsers), chunkers and memory kinds, and for retrieval sources,
  vector indexes and object stores, as documented interfaces, each with a loading convention and start and stop hooks,
  so they can live in their own packages.
- **Processing hooks.** Calls before ingest and after retrieval, for example to redact or tag content, or to filter
  results. Today retrieval profiles and filters cover thresholds and scoping ([providers.md](providers.md#hooks)).
- **The API and the engine as separate containers, with one configuration.** The HTTP API in its own container in front
  of the engine, both read from one configuration file, so each part can be deployed and scaled on its own.
- **A minimal local web interface** for browsing files, versions, memories and where each memory came from, for
  self-hosted deployments.
- **More measurements** on [measuring.md](measuring.md): further benchmarks, always with accuracy, tokens and latency
  for the same run, on a held-out set.

## Not planned

- Replacing PostgreSQL as the main database.
- Training our own extraction, reranking or embedding models.
- Keeping core features (versions, branches, provenance, forgetting) only in the hosted service.
