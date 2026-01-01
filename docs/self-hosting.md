# Self-hosting

Run Mirabase on your own machine or servers. One container image serves every deployment; what differs is where originals and vectors are stored and how many replicas run.

| Deployment | Runs | For |
|---|---|---|
| [Starter](#starter) | The engine, PostgreSQL, a small local embedding model and a stand-in answer model. Originals on a local volume, search inside PostgreSQL. | Trying Mirabase and development. Not for real data |
| [Docker Compose](#docker-compose-one-machine) | The engine, PostgreSQL, Qdrant (vector index), SeaweedFS (S3-compatible object store), a small local embedding model, an optional TLS proxy | A small team on one machine |
| [Kubernetes](#kubernetes) | API and worker replicas; the database, vector index and object store you already run; the model endpoints you name | A company with a platform team |
| [AWS](#aws) | ECS Fargate, RDS PostgreSQL, S3, a load balancer; the model endpoints you name | A team that wants its own AWS account |

Three stacks run on one machine. They use different settings files, and the first two publish the same API port, so run one of them at a time. To use other ports, put `MIRABASE_PORT` (and, for the one-machine stack, `MIRABASE_OBJECTS_PORT`, the object store's published port, before the first `init`, which writes it into `.self-host/engine.env`) in `.env` at the repository root: Compose reads that file on every command and `scripts/self-host.sh` reads it too. A port set only in your shell is lost the next time you run `docker compose up` without it, and the API moves back to 4010 while `client-env` still names the old port. The starter and the one-machine stack read the same `.env`, so to run both at once, start one of them with the port set in the shell instead:

| Stack | Start | API | Settings | Other published ports |
|---|---|---|---|---|
| The starter | `docker compose -f compose.quickstart.yml up -d --wait` | `127.0.0.1:4010` | `.env` next to `compose.quickstart.yml` | None |
| The one-machine Compose stack | `./scripts/self-host.sh up` | `127.0.0.1:4010` | `.self-host/engine.env` | `127.0.0.1:8333` (object store, for signed URLs); 80 and 443 with the `tls` profile |
| The source stack (for working on Mirabase) | `pnpm dev:stack` | `127.0.0.1:4379` | `.env.dev` | `127.0.0.1:54379` (PostgreSQL), `63379` (vector index), `9379` (object store) |

[Configuration](configuration.md#where-to-put-settings) says how each one reads its settings.

## What you need

For the starter and the one-machine Compose stack. `./scripts/self-host.sh doctor` (add `--starter` for the starter) checks this list on your machine, then the running stack and its models.

| | Needed | Why |
|---|---|---|
| Machine | macOS on Apple Silicon or Intel, or Linux on amd64 or arm64. On Windows, use WSL2 with Docker Desktop's WSL integration and run every command inside WSL; native PowerShell is not supported (the scripts are Bash). | Every image in the stack is published for amd64 and arm64. We test on macOS arm64 and Linux amd64. |
| Docker | Docker Engine 20.10 or newer with Docker Compose 2.24 or newer. Docker Desktop, OrbStack and Colima include both; on a Linux server install `docker-ce` and `docker-compose-plugin`. | `host.docker.internal` on Linux needs Engine 20.10; `up --wait` and optional `env_file` entries need Compose 2.24. |
| Memory | 6 GiB for Docker with the bundled embedding model; 4 GiB with `MIRABASE_EMBEDDING=hash` or a hosted embedder; 8 GiB when you upload Office files and PDFs in bulk. The Docker Desktop default is often half of the machine's memory. | The embedding model takes about 1.5 GiB; parsing takes up to 1 GiB per document, two at a time. [Sizing](#sizing) has the measurements. |
| Disk | 12 GB free before the first start. | The engine image is 2.05 GB and building it keeps a few GB of cache; the other images are 1.2 GB and the embedding model 0.6 GB. |
| Tools | `git`, `curl` and `bash` (all three are on macOS and on most Linux systems). The one-machine stack also needs `openssl` (LibreSSL, which macOS ships, works). | `self-host.sh` generates secrets and certificates with `openssl` and talks to the API with `curl`. |
| Optional | `jq`: the documentation's `curl` examples use it to pick fields; the scripts do not need it. Node.js 24 and pnpm, Python 3.11+, or Go: only to use the [SDKs](sdks.md) from your own code or to work on Mirabase itself. | |
| Network | The first start downloads the images, the parsing tools the build installs, and the embedding model (610 MiB from Hugging Face, or ModelScope when Hugging Face fails or is slow; `MIRABASE_EMBED_MODEL_URL` names a mirror, see [Configuration](configuration.md#by-hand)). Nothing is downloaded after that. | |

No Node.js, Python or database on the host: everything runs in containers.

## Starter

The starter (`compose.quickstart.yml`) runs four containers: the engine, PostgreSQL, a small embedding model, so that search ranks by meaning, and a stand-in answer model, so that answers and memories work without a model key. [What you need](#what-you-need) lists the prerequisites: Git and Docker, nothing else.

> **The starter is for trying Mirabase, not for real data.** Its database passwords are fixed and written in `compose.quickstart.yml`, and the API and its signed upload URLs are plain HTTP. It publishes only on `127.0.0.1`; keep it that way, and do not put it behind a public address. Its data does not move to the one-machine stack ([below](#from-the-starter-to-the-one-machine-stack)).

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"   # MIRABASE_API_URL, MIRABASE_API_KEY
docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js demo             # the core loop, end to end
```

From the first release on, `scripts/install.sh` does the clone and the `up` without Git: `curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh` downloads the latest release into `./mirabase` (`MIRABASE_DIR`, `MIRABASE_VERSION` choose another place or release), pulls the release's published engine image when there is one, starts the starter and prints the `eval` and demo lines. It checks Docker and Compose first, does not use `sudo`, and refuses a directory that holds something else. Run it again in the same place to start the install, or with a newer `MIRABASE_VERSION` to [upgrade](#upgrading) it.

Until the first release no engine image is published, so the first `up` builds it from your checkout. It downloads the parsing tools (ffmpeg, LibreOffice, fonts) and takes 10 to 15 minutes; it also downloads the embedding model once (610 MiB; `docker compose -f compose.quickstart.yml logs -f embed-model` shows the progress). A coding agent should run `up` in the background and poll: a command that times out has not failed. Later starts take about 15 seconds. The demo writes a file, edits it, shows its history, its memories and a cited answer, and ends with this line:

```text
Done. The file, its versions and its memories stay in the Space "Starter demo" (…).
```

The start banner (`docker compose -f compose.quickstart.yml logs engine`) says which models are on, and `./scripts/self-host.sh doctor --starter` checks the prerequisites, the containers and each model with a live call. If `up` fails, read its last lines first: `port is already allocated` means another program, often the one-machine stack, holds port 4010; stop it, or put `MIRABASE_PORT=4020` in `.env` and run `up` again. If the engine started but a later command fails, `docker compose -f compose.quickstart.yml logs engine` shows why. The [quickstart](quickstart.md) walks through the same loop with `curl`.

On its first start the engine (`dist/starter/main.js`) does what the [manual steps](#manual-docker-deployment) below do one by one: it generates the deployment secrets into its data volume (`/var/lib/mirabase/starter/secrets.json`), runs the migrations, opens a tenant named `local` (`MIRABASE_STARTER_TENANT`) with the `default` Space, and creates a root API key, kept in `/var/lib/mirabase/starter/credentials.json` (the `env` command prints it; the log shows only a prefix). It holds a lock in the database for as long as it runs, so a second starter engine on the same database refuses to start.

| Setting | Starter value | Why |
|---|---|---|
| `MIRABASE_OBJECT_STORE_DRIVER` | `local` | Originals in `MIRABASE_OBJECT_STORE_LOCAL_DIR` on the engine's volume. Signed upload and download URLs point back at the engine (`MIRABASE_PUBLIC_BASE_URL`). |
| `MIRABASE_SEARCH_PROJECTION_STORE` | `pg` | Search projections in PostgreSQL. |
| `MIRABASE_PG_DENSE_SEARCH` | `on` | Exact dense search over those projections, in the engine process. |
| `MIRABASE_EMBEDDING` | `local`, the `embeddings` service | Qwen3-Embedding-0.6B (Apache-2.0, 1024 dimensions) served by llama.cpp on the CPU. `MIRABASE_EMBEDDING=hash` in `.env` turns it off: no download, about 1.5 GiB less memory, and search ranks by shared words instead of by meaning. |
| `LLM_*` | the stand-in model | `examples/stub-model`: quotes the best matching sentence and, with `STUB_MODEL_DOCUMENTS=on`, keeps each sentence of a file as a memory. Not a language model. |

**Limits.** One engine process on one machine, and one disk with no replication. Exact dense search scores every chunk in the query's scope: in our test on an Apple M-series laptop with 1,024-dimension vectors, a warm query took tens of milliseconds at 50,000 chunks; the first query after a start reads and parses the vectors once and takes seconds, and the cache holds about 4 KB per chunk. A scope larger than `MIRABASE_PG_DENSE_MAX_POINTS` (50,000 by default) fails the dense branch and search reports a degraded, text-only result. Past that, move to [Docker Compose](#docker-compose-one-machine) with the vector index.

**A real model.** Export one provider key, or run Ollama, and let the setup command do the rest:

```bash
export OPENAI_API_KEY=...        # or ANTHROPIC_API_KEY, GEMINI_API_KEY, DASHSCOPE_API_KEY, OPENROUTER_API_KEY, …
./scripts/setup-models.sh
```

It writes the settings to `.env` next to `compose.quickstart.yml` (every variable in that file reaches the engine), restarts the engine and checks each model with a live call. [Configuration](configuration.md#models) lists what it finds, what each provider turns on, and the lines to write by hand instead. Pick the embedder before you write data: changing it re-embeds existing content in the background.

### From the starter to the one-machine stack

Starter data does not carry over. The two stacks keep originals in different places (a directory, an object store) under names derived from different secrets, and index vectors in different stores. To move, export each Space as an archive from the starter, start the one-machine stack, and import the archive there ([Exports and imports](api.md)); or write your files to the new stack again. Stop the starter first, since both publish port 4010.

`./scripts/self-host.sh backup --starter` copies both volumes together (`pgdata` and `storage`, which holds the originals, the secrets and the root key); see [Backups](#backups). `down` keeps the volumes; `down -v` deletes them, the API key included.

## Docker Compose (one machine)

`docker-compose.yml` at the repository root runs PostgreSQL, Qdrant, SeaweedFS (S3-compatible), a small embedding model and the engine. [What you need](#what-you-need) lists the prerequisites. The starter and this stack both publish `127.0.0.1:4010`: stop the starter first (`docker compose -f compose.quickstart.yml down`) or put `MIRABASE_PORT` in `.env` at the repository root. `up` checks both of its ports before it starts anything and says which one is taken.

One command sets everything up, starts the stack and saves the first tenant's root key:

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
./scripts/self-host.sh up
eval "$(./scripts/self-host.sh client-env)"   # MIRABASE_API_URL and the root key, from .self-host/client.env
curl -fsS "$MIRABASE_API_URL/v2/whoami" -H "Authorization: Bearer $MIRABASE_API_KEY" | jq .
```

Run the `eval` line in every shell that runs a client. **Without `MIRABASE_API_URL` the SDKs and the CLI send requests, with your key, to Mirabase Cloud (`https://api.mirabase.io`)**, which refuses the key with `401`; the error then says that the address was the default. The last command answers with the tenant (`my-org`, or `MIRABASE_TENANT` when you set it) and the key's capabilities. `MIRABASE_API_KEY` in your shell is the tenant's root key from `.self-host/root-key.json`. The variable of the same name in `.self-host/engine.env` is a different secret: the operator key that protects `/metrics`, which `/v2` and `/mcp` do not accept.

Until the first release no engine image is published, so the first `up` builds it from your checkout; it downloads the parsing tools (ffmpeg, LibreOffice, fonts) and takes 10 to 15 minutes, and downloads the embedding model once (610 MiB). Run it in the background from a coding agent and poll; a timeout is not a failure. With the image built, `up` takes about half a minute.

`up` ends by saying what is configured, from a live check inside the engine:

```text
Mirabase is running at http://127.0.0.1:4010. Models:

  embeddings    ok       local:qwen3-embedding-0.6b, 1024 dimensions, 58 ms
  answers       off      no LLM: answers return 503 answer_not_configured and no memories or summaries are made. Set LLM_BASE_URL, LLM_MODEL and LLM_API_KEY
  ...
```

Search by meaning works at once. Answers and memories need an LLM: export one provider key (or run Ollama) and run `./scripts/self-host.sh models`, which finds it, writes `.self-host/engine.env`, restarts the engine and checks each model ([Configuration](configuration.md#models)). `./scripts/self-host.sh doctor` checks the prerequisites, file permissions, certificates, containers and models at any time. Then continue with the [quickstart](quickstart.md) from step 2.

The steps `up` runs, if you prefer to run them yourself:

```bash
./scripts/self-host.sh init          # writes .self-host/: generated secrets, a private certificate authority, database roles
docker compose up -d --wait          # builds the image, creates the bucket, migrates, starts the engine
(set -C; umask 077; docker compose run --rm -T bootstrap --tenant my-org --key-name admin > .self-host/root-key.json)   # set -C: never overwrite a saved key
export MIRABASE_API_URL=http://127.0.0.1:4010
export MIRABASE_API_KEY="$(jq -er .key.token .self-host/root-key.json)"
curl -fsS "$MIRABASE_API_URL/ready"
curl -fsS "$MIRABASE_API_URL/v2/whoami" -H "Authorization: Bearer $MIRABASE_API_KEY" | jq .
```

`bootstrap` prints the root key once, as JSON (the key is `.key.token`); running it again for the same tenant fails with `tenant_not_empty`, so keep `.self-host/root-key.json`. `/ready` returns `"ready":true` when the database is reachable and migrated, object storage and the embedder are configured, and the worker pool is running.

- **Configuration** is `.self-host/engine.env`, written once and then yours to edit; run `docker compose up -d --wait` after a change (`./scripts/self-host.sh up` after a change to the embedding settings: it copies the two that the model download step reads into `.self-host/embed.env`). `./scripts/self-host.sh models` writes the model settings at its end. Without an LLM, files, versions, branches and search by meaning work; answers and memory distillation do not.
- **Embedding model.** `init` configures the bundled model (Qwen3-Embedding-0.6B, 1024 dimensions, on the CPU). To use a hosted one instead, decide **before you load data**: `./scripts/self-host.sh models --embedding openai` (or `dashscope`), or the lines in [Configuration](configuration.md#by-hand). **A model with another vector size fails at startup** until you also set `MIRABASE_EMBED_DIM` and new names in `MIRABASE_QDRANT_COLLECTION` and `MIRABASE_QDRANT_CENTROID_COLLECTION`: the existing collections were created for 1024 dimensions. `MIRABASE_EMBEDDING=hash` in `.env` before the first `init` chooses the offline embedder and skips the download.
- **Defaults you can change in `.env`**: container logs are capped at 5 files of 20 MB per service, and each service has a memory limit: `MIRABASE_ENGINE_MEMORY` (4g), `MIRABASE_PG_MEMORY` (2g), `MIRABASE_QDRANT_MEMORY` (2g), `MIRABASE_EMBED_MEMORY` (2g), `MIRABASE_OBJECTS_MEMORY` (1g). A container that reaches its limit is restarted instead of taking the machine down; raise the limit when `docker compose ps` shows restarts.
- **Model servers on this machine** (Ollama, LM Studio, a local embedding server) are `http://host.docker.internal:<port>` from the engine. On Docker Desktop that reaches a server listening on `127.0.0.1`. **On Linux it does not**: the name is the address of Docker's bridge (usually `172.17.0.1`; `docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}'` prints it), and a server that listens on `127.0.0.1` only, as Ollama does by default, refuses the connection. Make the server listen on that address: for Ollama set `OLLAMA_HOST=172.17.0.1` in its service (`systemctl edit ollama`, `Environment="OLLAMA_HOST=172.17.0.1"`, then `systemctl restart ollama`) and run `OLLAMA_HOST=172.17.0.1 ./scripts/self-host.sh models`. Do not use `0.0.0.0` unless a firewall closes the port to your network: Ollama has no authentication. `setup-models.sh` checks from inside the engine's container that it can reach Ollama before it writes anything.
- **Root key file.** `.self-host/root-key.json` is the key as `bootstrap` printed it; `up` copies the address and the token into `.self-host/client.env` (rewritten on every `up`) for `client-env`. Both are readable only by you.
- **Secrets** in `.self-host/` are generated once and never overwritten. Back the directory up with your data: `MIRABASE_OBJECT_STORE_KEY_SECRET` derives object names and must not change.
- **Keys**: rotate the root key, or get a new one if it is lost, as [Keys](#keys) says.
- **Network**: two ports are published, both on loopback only: the API on `127.0.0.1:4010`, and the object store's S3 port on `127.0.0.1:8333` for signed upload and download URLs. Inside Compose, the databases and the model server are on networks with no route out, and the object store's unauthenticated internal listeners are bound to its own loopback.
- **A domain with automatic certificates.** Put two names in `.env` at the repository root **before the first `init`**, both resolving to this machine, with ports 80 and 443 reaching it:

  ```dotenv
  MIRABASE_DOMAIN=kb.example.com
  MIRABASE_OBJECTS_DOMAIN=objects.kb.example.com    # default: objects.<MIRABASE_DOMAIN>
  ```

  `init` then writes `MIRABASE_PUBLIC_BASE_URL=https://kb.example.com` and `MIRABASE_OBJECT_STORE_PUBLIC_ENDPOINT=https://objects.kb.example.com` into `.self-host/engine.env`, and `up` starts the `tls` profile: a Caddy proxy that obtains both certificates and forwards the first name to the API and the second to the object store (`deploy/caddy/Caddyfile`). The second name is what uploads over 16 MiB and signed downloads use. If you add the domain to an existing deployment, set those two lines in `.self-host/engine.env` yourself and run `up`.
- **Certificates inside the stack.** `init` creates a private certificate authority, restricted by name constraints to this stack's names (`objects`, `qdrant`, `localhost`, `127.0.0.1`), and signs one server certificate for the object store and the vector index. The authority's key stays in `.self-host/ca/` (readable only by you) and is mounted into no container. Clients on this machine that upload large files trust `.self-host/certs/ca.crt` (`curl --cacert`, `NODE_EXTRA_CA_CERTS`); trust it for those programs only, not system-wide. `up` renews the server certificate in its last 30 days; `./scripts/self-host.sh rotate-certs` does it on demand, and `rotate-certs --authority` replaces the authority as well (it is valid for five years; `up` and `doctor` warn in its last 30 days). Both print the command that restarts the services holding the old files: the object store and the vector index for a server certificate, also the engine and the TLS proxy for a new authority.
- **Large files and signed URLs.** Uploads over 16 MiB hand the client part URLs signed for the object store. Without a domain, `init` sets `MIRABASE_OBJECT_STORE_PUBLIC_ENDPOINT=https://localhost:8333`, so clients on this machine can upload. For clients elsewhere, use the domain setup above. Signed download URLs (`content-url`, export downloads) use the same public address; files can also be read through the API (`GET .../files?path=…`, which supports `Range`). Files up to 16 MiB are written and read through the API and need none of this. `./scripts/self-host-smoke.sh` exercises the whole path: an agent key, a write, a search and a 20 MiB upload.
- **Upgrading**: see [Upgrading](#upgrading); in short, `./scripts/self-host.sh backup`, update, `docker compose up -d --wait`.
- **Data** lives in named volumes; `docker compose down` keeps them and `docker compose down --volumes` deletes them. After `down --volumes`, `.self-host/root-key.json` still holds the deleted tenant's key: the next `up` stops and says so. Move the file aside and run `up` again for a new tenant and key; the secrets in `.self-host/` are reused.

## How the deployments fit together

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontSize": "15px", "primaryColor": "#fafaf8", "primaryTextColor": "#141414", "primaryBorderColor": "#b9b9b5", "lineColor": "#5b7fa8", "clusterBkg": "#f4f4f1", "clusterBorder": "#8a8a8f", "edgeLabelBackground": "#f4f4f1", "tertiaryColor": "#f4f4f1", "actorBkg": "#fafaf8", "actorBorder": "#8a8a8f", "actorTextColor": "#141414", "signalColor": "#5b7fa8", "signalTextColor": "#5b7fa8", "labelBoxBkgColor": "#e3e7ee", "labelBoxBorderColor": "#27486f", "labelTextColor": "#141414", "loopTextColor": "#5b7fa8", "noteBkgColor": "#e3e7ee", "noteTextColor": "#141414", "noteBorderColor": "#27486f", "activationBkgColor": "#e3e7ee", "actorLineColor": "#8a8a8f"}}}%%
flowchart TB
  subgraph STARTER["STARTER"]
    direction LR
    U1["`**Client**`"] --> E1["`**Engine**
    API and workers, local files`"]:::accent --> D1[("`**Main database**
    also dense search`")]
  end
  subgraph ONE["ONE MACHINE"]
    direction LR
    U2["`**Client**`"] -.-> P2["`**TLS proxy**
    optional`"] -.-> E2["`**Engine**
    API and workers`"]
    U2 --> E2
    E2 --> D2[("`**Main database**`")]
    E2 --> V2[("`**Vector index**`")]
    E2 --> O2[("`**Object store**`")]
  end
  subgraph CLUSTER["CLUSTER: HELM OR AWS"]
    direction LR
    U3["`**Client**`"] --> L3["`**Load balancer**`"] --> A3["`**API replicas**
    scale on CPU`"]
    W3["`**Worker replicas**
    claim jobs with leases`"]
    subgraph STORE3["STORAGE"]
      direction TB
      D3[("`**Main database**`")]
      V3[("`**Vector index**
      optional on AWS`")]
      O3[("`**Object store**`")]
    end
    A3 --> STORE3
    W3 -.-> STORE3
  end
  STARTER ~~~ ONE ~~~ CLUSTER
  classDef accent fill:#e3e7ee,stroke:#27486f,stroke-width:2px,color:#141414
```

Each release publishes the image as `ghcr.io/mirabase/mirabase-engine` (amd64 and arm64, signed; tags `X.Y.Z`, `X.Y`, `latest`); deploy by digest. Until the first release there is no published image: the Compose files build it from your checkout, and for Kubernetes and AWS you build it and push it to a registry of your own (the image settings below are marked "required until the first release").
The image is published by `.github/workflows/release-image.yml` as part of a release.

A self-hosted engine has no web console, sign-up or billing; you manage access with API keys. See [Open source and Mirabase Cloud](editions.md).

## Requirements

For deployments where you run the database, the vector index and the object store yourself:

| Component | Version | Notes |
|---|---|---|
| PostgreSQL (main database) | 17 | The `vector` extension is not required. Use a dedicated database. |
| Qdrant (vector index) | 1.12 or newer | For indexed dense retrieval (`MIRABASE_SEARCH_PROJECTION_STORE=qdrant`). Without it: `pg` with `MIRABASE_PG_DENSE_SEARCH=on` searches exactly inside the engine, up to `MIRABASE_PG_DENSE_MAX_POINTS` chunks per scope (the starter); `off` is lexical only. Plain HTTP is accepted on loopback only; elsewhere use HTTPS. |
| Object store | S3-compatible (`s3`), or a local directory on one machine (`local`, the starter) | An S3 endpoint must use HTTPS, also on loopback (the one-machine Compose stack and the source stack use a certificate they generate). MinIO, SeaweedFS, AWS S3 and others work. |
| Engine | The image built from `apps/mirabase-engine/Dockerfile`, or Node.js 24 | The image includes `ffmpeg`, `poppler-utils`, LibreOffice and CJK fonts used for parsing. |

## Kubernetes

The chart in `deploy/helm/mirabase` installs API and worker Deployments from one image, and runs the migrations as a Job before every install and upgrade. The database, the vector index and the object store are yours: managed services, or their own charts. Each release also publishes the chart as `oci://ghcr.io/mirabase/charts/mirabase`, with the release's version.

Two shapes:

- **Default (`values.yaml`)**: an S3-compatible object store and a vector index (Qdrant), for more than one node. Both addresses must be `https`: the engine refuses a vector index over plain `http` unless it is on loopback, and the S3 driver refuses any endpoint that is not `https`. An in-cluster Qdrant or MinIO on `http://name:port` is therefore refused at startup; give them a certificate (for a private certificate authority, mount it and set `NODE_EXTRA_CA_CERTS`), or use managed services.
- **Minimal (`values-minimal.yaml`)**: PostgreSQL only, like the [starter](#starter). Originals are files on one PersistentVolumeClaim shared by the API and worker pods, and semantic search is exact, inside PostgreSQL (up to 50,000 chunks per search scope). With a `ReadWriteOnce` volume every pod runs on one node. Add `-f deploy/helm/mirabase/values-minimal.yaml` before your own values file in step 4; then step 2 needs only the database roles, the first Secret of step 3 needs no object-store and no vector-index keys, and your values file needs no `config` block. `publicBaseUrl` is required: signed upload and download URLs point back at the engine.

The steps below are for the default shape.

1. Build the image and push it to a registry your cluster can pull from (required until the first release). Build for the architecture of your nodes (`linux/amd64` or `linux/arm64`). For a private registry, create an image pull Secret and add `--set imagePullSecrets[0].name=<secret>` to the install command in step 4.

   ```bash
   REGISTRY=registry.example.com/your-team
   TAG=$(git rev-parse --short HEAD)
   docker buildx build --platform linux/amd64 -f apps/mirabase-engine/Dockerfile \
     -t "$REGISTRY/mirabase-engine:$TAG" --push .
   ```

2. Create the database roles ([Database roles](#database-roles)), the bucket, and the vector index with an API key. The object store and the vector index must be reachable over `https` (see above).
3. Create two Secrets. The API and worker pods read the first. Only the migration Job reads the second, and you use it once more to open the first tenant (step 5), so the long-running pods never hold the owner role.

   ```bash
   kubectl create secret generic mirabase-env \
     --from-literal=MIRABASE_DATABASE_URL='postgres://mirabase_runtime:…@db:5432/mirabase?sslmode=verify-full' \
     --from-literal=MIRABASE_JOB_NOTIFY_DATABASE_URL='postgres://mirabase_runtime:…@db:5432/mirabase?sslmode=verify-full' \
     --from-literal=MIRABASE_API_KEY="$(openssl rand -hex 24)" \
     --from-literal=MIRABASE_OBJECT_STORE_KEY_SECRET="$(openssl rand -hex 32)" \
     --from-literal=MIRABASE_ACCOUNT_MEMORY_KEY_SECRET="$(openssl rand -hex 32)" \
     --from-literal=MIRABASE_OBJECT_STORE_ACCESS_KEY_ID=… --from-literal=MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY=… \
     --from-literal=MIRABASE_QDRANT_API_KEY=…
   kubectl create secret generic mirabase-migration \
     --from-literal=MIRABASE_MIGRATION_DATABASE_URL='postgres://mirabase_owner:…@db:5432/mirabase?sslmode=verify-full' \
     --from-literal=MIRABASE_DATABASE_URL='postgres://mirabase_runtime:…@db:5432/mirabase?sslmode=verify-full' \
     --from-literal=MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL='postgres://mirabase_owner:…@db:5432/mirabase?sslmode=verify-full'
   ```

   `MIRABASE_API_KEY` here is the operator secret for `/metrics`, not a tenant API key. The bootstrap URL is the owner connection again; the migration Job ignores it.

4. Install the chart. Clients reach the API at `https://kb.example.com` through your ingress controller, which terminates TLS with the certificate in the Secret named under `ingress.tls`. Create that Secret yourself (`kubectl create secret tls mirabase-tls --cert=… --key=…`), or let a certificate controller fill it through `ingress.annotations`. `className` is the IngressClass of your controller.

   ```bash
   cat > mirabase-values.yaml <<'YAML'
   secret: { existingSecret: mirabase-env }
   migrationSecret: { existingSecret: mirabase-migration }
   publicBaseUrl: https://kb.example.com
   ingress:
     enabled: true
     className: ""                 # the IngressClass of your ingress controller
     host: kb.example.com
     tls:
       - hosts: [kb.example.com]
         secretName: mirabase-tls
   config:
     MIRABASE_OBJECT_STORE_ENDPOINT: https://objects.example.com
     MIRABASE_OBJECT_STORE_REGION: us-east-1
     MIRABASE_OBJECT_STORE_BUCKET: mirabase
     MIRABASE_QDRANT_URL: https://qdrant.example.com:6333
   YAML
   helm install mirabase deploy/helm/mirabase -f mirabase-values.yaml \
     --set image.repository="$REGISTRY/mirabase-engine" --set image.tag="$TAG"   # both required until the first release
   ```

5. Open the first tenant. This runs the bootstrap command once in a pod that reads the migration Secret, and saves the root key, which it prints once:

   ```bash
   IMAGE="$REGISTRY/mirabase-engine:$TAG"
   PULL_SECRETS='[]'   # for a private registry: '[{"name": "<secret>"}]', the Secret of step 1
   kubectl run mirabase-bootstrap --restart=Never --image="$IMAGE" --overrides='{"apiVersion": "v1", "spec": {
     "imagePullSecrets": '"$PULL_SECRETS"', "containers": [{
     "name": "mirabase-bootstrap", "image": "'"$IMAGE"'",
     "command": ["node", "dist/ops/developer-bootstrap-cli.js", "--tenant", "my-org", "--key-name", "admin"],
     "env": [{"name": "MIRABASE_DEVELOPER_API", "value": "on"}],
     "envFrom": [{"secretRef": {"name": "mirabase-migration"}}]}]}}'
   kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/mirabase-bootstrap --timeout=5m
   (set -C; umask 077; kubectl logs mirabase-bootstrap | jq -cR 'fromjson? | select(.key.token? != null)' > root-key.json) \
     && jq -er .key.token root-key.json > /dev/null && kubectl delete pod mirabase-bootstrap
   ```

   The pod is deleted only once `root-key.json` holds a key: its log is the only other copy. If the wait times out, `kubectl logs mirabase-bootstrap` says why. Move `root-key.json` into your secret manager. The install notes (`helm get notes mirabase`) print the same command with your release's Secret and image filled in, as a one-off pod (`--rm -i`) that prints the key in your terminal and leaves nothing behind. Either way the pod reads the owner connection string from the migration Secret, never from the command line, so that Secret must hold `MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL`.

6. Check the API through the public hostname, with the tenant's root key:

   ```bash
   curl -fsS https://kb.example.com/ready
   curl -fsS https://kb.example.com/v2/whoami -H "Authorization: Bearer $(jq -er .key.token root-key.json)" | jq .
   ```

`values.yaml` documents every setting and sets the collection names.

- **Probes and shutdown.** API readiness is `/ready`, liveness `/health`; workers take no traffic and have only liveness. On SIGTERM the API turns `/ready` to 503 and gives in-flight requests `MIRABASE_HTTP_DRAIN_SECONDS`; workers hand back their leases and stop claiming within `worker.drainSeconds`.
- **Models.** The chart's default `MIRABASE_EMBEDDING: hash` ranks search by shared words instead of by meaning, and without a chat model answers return `503 answer_not_configured` and no memories or summaries are made; files, versions and search work either way. Name the endpoints in `config` and put their keys in the first Secret of step 3 (`MIRABASE_EMBED_API_KEY`, `LLM_API_KEY`). Choose the embedding model before you load data: after a change the workers embed everything again. [Configuration](configuration.md#models) covers OCR, transcription, reranking and a model per role.

  ```yaml
  config:
    MIRABASE_EMBEDDING: openai        # any OpenAI-compatible /embeddings endpoint; the engine asks for 1024 dimensions
    MIRABASE_EMBED_URL: https://api.openai.com/v1
    MIRABASE_EMBED_MODEL: text-embedding-3-small
    LLM_BASE_URL: https://api.openai.com/v1
    LLM_MODEL: your-model
    LLM_PROTOCOL: openai              # or anthropic, gemini
  ```
- **Scaling.** API replicas scale on CPU (`api.autoscaling`). Workers claim jobs from PostgreSQL with leases, so you can change `worker.replicas` at any time. `MIRABASE_DEVELOPER_SHARED_LIMITS=on` (the chart's default) keeps rate limits correct across replicas.
- **Secrets.** A Secret the chart creates from `secret.values` rolls the pods when it changes. After changing a Secret you manage, run `kubectl rollout restart deployment -l app.kubernetes.io/instance=mirabase`.
- **Upgrades.** `helm upgrade` runs the new migrations before the new pods start. When a release's migrations are not backward compatible (its changelog says so), scale the API and workers to zero first.
- **Network.** The chart refuses an Ingress without `ingress.tls` (set `ingress.allowHttp=true` only when TLS ends in front of your ingress controller). `networkPolicy.enabled=true` lets only the peers under `networkPolicy.from` (your ingress controller's namespace, for example) connect to the API pods, and nothing to the workers; your network plugin must enforce NetworkPolicy.
- **Removal.** `helm uninstall mirabase` removes the Deployments, the Service, the Ingress, the runtime Secret if the chart created it, and, with `values-minimal.yaml`, the volume claim with the originals (back it up first). The database, the vector index, the object store and the Secrets you created stay; delete them yourself when you no longer need the data. A migration Secret the chart created from `migrationSecret.values` also stays, because the first-tenant command reads it after the install: remove it with `kubectl delete secret mirabase-migration`.

The chart is rendered and validated in CI (`helm lint`, `kubeconform`), and a second CI job installs it on a kind cluster with `values-minimal.yaml` only, opens a tenant, writes a file, finds it by search and runs an upgrade (`.github/workflows/helm-kind.yml`). Other values, such as the default with an object store and a vector index, have not been run on a cluster.

## AWS

`deploy/aws/mirabase.yaml` is a CloudFormation template: the engine on ECS Fargate (an API service and a worker service from one image), RDS PostgreSQL, an S3 bucket, a load balancer, and generated secrets in Secrets Manager. It uses an existing VPC (two public subnets for the load balancer, two private subnets with outbound access for the tasks and the database).

The load balancer serves HTTPS with the ACM certificate you pass as `CertificateArn`. Without a certificate it serves plain HTTP, which is for evaluation only: API keys and file contents cross the network unencrypted. The stack then refuses the default `AllowedCidr=0.0.0.0/0`; pass your own address range (`AllowedCidr=203.0.113.7/32`).

Until the first release, build the image and push it to an ECR repository in the same account, then pass it as `EngineImage`. The tasks run on `ARM64` by default (`CpuArchitecture`); build for `linux/arm64`, or build for `linux/amd64` and add `CpuArchitecture=X86_64` to the parameters.

```bash
REGION=${AWS_REGION:-$(aws configure get region)}
REGISTRY="$(aws sts get-caller-identity --query Account --output text).dkr.ecr.$REGION.amazonaws.com"
TAG=$(git rev-parse --short HEAD)
aws ecr create-repository --repository-name mirabase-engine
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"
docker buildx build --platform linux/arm64 -f apps/mirabase-engine/Dockerfile -t "$REGISTRY/mirabase-engine:$TAG" --push .
```

Create the stack:

```bash
aws cloudformation deploy --template-file deploy/aws/mirabase.yaml --stack-name mirabase --capabilities CAPABILITY_IAM \
  --parameter-overrides VpcId=vpc-… PublicSubnetIds=subnet-…,subnet-… PrivateSubnetIds=subnet-…,subnet-… \
    CertificateArn=arn:aws:acm:… EngineImage="$REGISTRY/mirabase-engine:$TAG"   # EngineImage: required until the first release
```

The services start with zero tasks. The stack's outputs hold three `aws ecs run-task` commands, to run once and in order: create the database roles, migrate, open the first tenant (named `default`). The block below runs them and stops at the first task in which a container does not end with exit code 0 (the function returns 1). The last task stores the tenant's root key in a Secrets Manager secret of the stack; no log holds it:

```bash
out() { aws cloudformation describe-stacks --stack-name mirabase --output text \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue"; }
CLUSTER=$(out Cluster)
run_step() {   # run_step <output key> [run-task arguments]: runs the task and waits; fails unless every container exits with 0
  local key=$1 task codes; shift
  task=$(eval "$(out "$key") $* --query 'tasks[0].taskArn' --output text") || return 1
  aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$task" || return 1
  codes=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" \
    --query 'tasks[0].containers[].exitCode' --output text) || return 1
  echo "$key: exit codes ${codes:-none}" >&2
  [ -n "$codes" ] && [ -z "$(printf '%s' "$codes" | tr -d '0 \t\n')" ]
}
run_step Step1CreateDatabaseRoles && run_step Step2Migrate && run_step Step3OpenTenant \
  && echo "the root key is in the secret $(out RootKeySecret)"
```

If a step fails, read its log (`aws logs tail "$(out LogGroup)" --since 1h`), fix the cause and run the steps from the failed one again. A container that never started shows as `None`: in the last step that is the container that stores the key, which runs only after a key was issued. Running that step again once the tenant is open issues no key and leaves the stored one unchanged.

Read the root key from its secret. It can stay there (the secret is encrypted and only your IAM policies decide who reads it), so `root-key.json` is a working copy to delete when you are done:

```bash
(umask 077; aws secretsmanager get-secret-value --secret-id "$(out RootKeySecret)" --query SecretString --output text \
  | jq -cR 'fromjson? | select(.key.token? != null)' > root-key.json)
jq -er .key.token root-key.json > /dev/null && echo "root key saved"
```

If the root key is lost, `run_step Step3OpenTenant "--overrides '{\"containerOverrides\":[{\"name\":\"engine\",\"environment\":[{\"name\":\"BOOTSTRAP_ARGS\",\"value\":\"--recover\"}]}]}'"` stores a new key for the tenant's administrator in the same secret; revoke the lost one with it.

Raise the desired counts. `deploy` keeps every parameter you do not repeat, `EngineImage` included, and waits until the services are stable:

```bash
aws cloudformation deploy --template-file deploy/aws/mirabase.yaml --stack-name mirabase --capabilities CAPABILITY_IAM \
  --parameter-overrides ApiDesiredCount=2 WorkerDesiredCount=1
```

Check the API with the root key, and issue narrower keys with it (`POST /v2/api-keys`).

```bash
curl -fsS "$(out ApiUrl)/v2/whoami" -H "Authorization: Bearer $(jq -er .key.token root-key.json)" | jq .
```

Every task verifies the database certificate against the RDS certificate bundle of the region. The stack fetches that bundle once, when it is created, and keeps it in a secret that the tasks read at start, so starting a task needs no download. When AWS announces a new certificate authority for RDS, change `DatabaseCaVersion` to fetch the bundle again, then restart the services (`aws ecs update-service --cluster "$CLUSTER" --service … --force-new-deployment`).

- **Upgrading.** Do not change `EngineImage` first: the services would start the new version against a database that has not been migrated, the engine refuses to start, and ECS rolls the deployment back. Read the release's changelog, then migrate with the new image before the services get it. `MigrateImage` changes only the migration task:

  ```bash
  NEW=ghcr.io/mirabase/mirabase-engine:X.Y.Z@sha256:…
  deploy() { aws cloudformation deploy --template-file deploy/aws/mirabase.yaml --stack-name mirabase \
    --capabilities CAPABILITY_IAM --parameter-overrides "$@"; }
  deploy MigrateImage="$NEW" ApiDesiredCount=0 WorkerDesiredCount=0   # stops the engine; the migration task gets the new image
  aws rds create-db-snapshot --db-instance-identifier "$(out Database)" --db-snapshot-identifier "mirabase-before-$(date +%Y%m%d%H%M)"
  run_step Step2Migrate
  deploy EngineImage="$NEW" MigrateImage="" ApiDesiredCount=2 WorkerDesiredCount=1
  ```

  When the changelog says that all migrations of the release are compatible, the engine can keep running: leave the desired counts out of the first `deploy`, and run `run_step Step2Migrate "--overrides '{\"containerOverrides\":[{\"name\":\"engine\",\"environment\":[{\"name\":\"MIGRATE_ENTRY\",\"value\":\"dist/migrate-rolling.js\"}]}]}'"`, which refuses and changes nothing if a migration is not compatible. Take the template of the new release (`git checkout vX.Y.Z`) for both `deploy` calls.
- **Keys.** The operator key (`/metrics`), the object-store key secret and the account-memory key secret are three separate generated secrets. Never change the last two: they derive object names and protect stored memory.
- **Bucket.** The bucket is versioned, refuses requests without TLS, and removes what a delete leaves behind (noncurrent versions) after `DeletedObjectRetentionDays` (30 by default). Within that time a deleted original can still be restored, together with a database backup of the same age; after it, a purge is final. Uploads that were never completed are removed after 7 days. `UploadAllowedOrigins` limits which web pages may use signed upload and download URLs from a browser (any by default).
- **Logs.** `AccessLogBucket` turns on the load balancer's access logs into a bucket you own, whose policy lets Elastic Load Balancing write to it. Task logs go to the stack's log group.
- **Workers.** The worker service has a container health check on `/health`; ECS replaces a worker whose process stops answering.
- **Vector index.** Without `VectorIndexUrl` the vectors are stored in PostgreSQL and scored by the engine, with the [starter's limits](#starter) (about 50,000 chunks per search scope). With it, also set `VectorIndexApiKeySecretArn` to a Secrets Manager secret that holds the index's API key; the stack refuses the URL without the key.
- **Models.** Without `EmbeddingUrl` search ranks by shared words instead of by meaning; without `LlmBaseUrl` answers return `503 answer_not_configured` and no memories or summaries are made. Files, versions and search work either way. `EmbeddingUrl` and `EmbeddingModel` name an OpenAI-compatible embeddings endpoint (the engine asks for 1024 dimensions; choose it before you load data, because after a change the workers embed everything again). `LlmBaseUrl`, `LlmModel` and `LlmProtocol` (`openai`, `anthropic` or `gemini`) name the chat model. Store each API key as a plain-text Secrets Manager secret and pass its ARN as `EmbeddingApiKeySecretArn` or `LlmApiKeySecretArn`; the tasks read it at start. OCR, transcription, reranking and a model per role are not parameters of the template ([Configuration](configuration.md#models)).
- **Removal.** The database has deletion protection, and the bucket is kept when the stack is deleted. To remove everything: `aws rds modify-db-instance --db-instance-identifier "$(out Database)" --no-deletion-protection --apply-immediately`, then `aws cloudformation delete-stack --stack-name mirabase`. The database leaves a final snapshot and the bucket stays; both keep costing until you delete them.

The template passes `cfn-lint`; it has not been deployed by us in this form.

## Verify a release

Every release's notes on GitHub give the digest of the engine image. The image and the Helm chart are signed by the release workflow with a short-lived certificate (no key exists to steal), and the image carries a build provenance attestation. To check that an image was built by that workflow from this repository, with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/) or the GitHub CLI:

```bash
IMAGE=ghcr.io/mirabase/mirabase-engine@sha256:…   # the digest from the release notes
cosign verify "$IMAGE" \
  --certificate-identity-regexp '^https://github\.com/mirabase/mirabase/\.github/workflows/release-image\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify "oci://$IMAGE" --repo mirabase/mirabase
cosign verify ghcr.io/mirabase/charts/mirabase:X.Y.Z \
  --certificate-identity-regexp '^https://github\.com/mirabase/mirabase/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Deploy the image by that digest (`image.tag: "X.Y.Z@sha256:…"` in the chart, `EngineImage=…@sha256:…` on AWS), so that what runs is what you verified. The CLI archives on the release come with `SHA256SUMS`; `sha256sum -c SHA256SUMS --ignore-missing` checks a download against it.

## Manual Docker deployment

These steps run the engine image with `docker run` against a database, a vector index and an object store that you run yourself. The starter and the one-machine Compose stack do the same steps for you.

### Build the image

```bash
docker build -f apps/mirabase-engine/Dockerfile -t mirabase-engine:local .
```

The image runs `node dist/developer-server.js` as a non-root user and listens on `MIRABASE_PORT` (default `4010`).

### Configuration file

The commands below read `mirabase.env`. Create it first from [Configuration](configuration.md#required-for-the-developer-api); `.dev-stack/engine.env`, written by the source stack (`pnpm dev:stack`), is a complete local example. Hosts in it must be reachable from inside the container: `127.0.0.1` there is the container itself, so use the Docker network's service names or the host's address. Keep secrets in your secret manager rather than in the file.

Provision PostgreSQL, the vector index and the object-store bucket before the first start. A minimal `mirabase.env` for the API and workers:

```ini
MIRABASE_DEVELOPER_API=on
MIRABASE_API_KEY=<operator secret for /metrics>
MIRABASE_DATABASE_URL=postgres://mirabase_runtime:<password>@db:5432/mirabase?sslmode=verify-full
MIRABASE_ACCOUNT_MEMORY_KEY_SECRET=<64 hex characters; never change it>
MIRABASE_EMBEDDING=hash
MIRABASE_OBJECT_STORE_DRIVER=s3
MIRABASE_OBJECT_STORE_ENDPOINT=https://objects:9000
MIRABASE_OBJECT_STORE_REGION=us-east-1
MIRABASE_OBJECT_STORE_BUCKET=mirabase
MIRABASE_OBJECT_STORE_ACCESS_KEY_ID=<access key>
MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY=<secret key>
MIRABASE_OBJECT_STORE_FORCE_PATH_STYLE=true
MIRABASE_OBJECT_STORE_KEY_SECRET=<64 hex characters; never change it>
MIRABASE_CAPTURE_ORIGIN_STORE=object
MIRABASE_SEARCH_PROJECTION_STORE=qdrant
MIRABASE_QDRANT_URL=https://qdrant:6333
MIRABASE_QDRANT_API_KEY=<vector index API key>
MIRABASE_QDRANT_COLLECTION=mirabase
MIRABASE_QDRANT_CENTROID_COLLECTION=mirabase_centroid
MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS=3600
MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE=100
MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE=100
MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS=10
MIRABASE_AUTO_DISTILL_DELAY_SECONDS=30
```

The last two lines start memory distillation about half a minute after a file or conversation is stored; see [When memories appear](configuration.md#models). Generate each of the two 64-character secrets with `openssl rand -hex 32`.

The image runs with `NODE_ENV=production`, which makes `MIRABASE_ACCOUNT_MEMORY_KEY_SECRET` mandatory and, with `MIRABASE_SEARCH_PROJECTION_STORE=qdrant`, the vector index API key and both collection names. With `MIRABASE_SEARCH_PROJECTION_STORE=off` no vector index is needed and search is lexical only. A database URL whose host is not loopback must say how the connection is protected: `?sslmode=verify-full`, or `?sslmode=disable` when the database is only reachable on a private network you trust; without `sslmode` the engine refuses to start.

The owner URLs are needed only by the migration and bootstrap commands. Keep them in a separate file, `mirabase-admin.env`, so that the long-running processes never hold owner credentials:

```ini
MIRABASE_MIGRATION_DATABASE_URL=postgres://mirabase_owner:<password>@db:5432/mirabase?sslmode=verify-full
MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL=postgres://mirabase_owner:<password>@db:5432/mirabase?sslmode=verify-full
```

Add model settings from [Configuration](configuration.md#models).

The `docker run` commands below reach `db`, `qdrant` and `objects` by name, so they need the Docker network those services are on. List the networks, then export the right one:

```bash
docker network ls --format '{{.Name}}'
export MIRABASE_DOCKER_NETWORK=mirabase_default   # replace with yours
```

If the services are not on a Docker network, put addresses the container can reach in both files and leave `--network "$MIRABASE_DOCKER_NETWORK"` out of the commands. If the object store or the vector index presents a certificate from a private certificate authority, mount the CA file into the container and set `NODE_EXTRA_CA_CERTS` to its path, as `docker-compose.yml` does.

### Database roles

Create two roles: an owner that runs migrations, and a runtime role without superuser or `BYPASSRLS`. The engine refuses to serve as a superuser or a role that bypasses row-level security. You do not grant table privileges yourself: `migrate` connects with both URLs and grants the runtime role exactly what it needs.

Run this in `psql` as a database administrator. It prompts for the two passwords:

```sql
CREATE ROLE mirabase_owner LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE mirabase_runtime LOGIN NOSUPERUSER NOBYPASSRLS;
\password mirabase_owner
\password mirabase_runtime
CREATE DATABASE mirabase;
\connect mirabase
ALTER SCHEMA public OWNER TO mirabase_owner;
CREATE SCHEMA extensions;
CREATE EXTENSION pg_trgm SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO mirabase_owner, mirabase_runtime;
ALTER ROLE mirabase_owner SET search_path = public, extensions;
ALTER ROLE mirabase_runtime SET search_path = public, extensions;
```

Migrations refuse a schema that holds objects of another owner, and say which with a `hint:` line:

- **`foreign_schema_owner`.** The schema must belong to the owner role. On PostgreSQL 15 and newer a new database's `public` schema belongs to `pg_database_owner`, hence the `ALTER SCHEMA`.
- **`foreign_object_owner`.** When a role that is not a superuser creates the trusted extension `pg_trgm`, its functions still belong to the superuser. Create it as the administrator, in a schema of its own, as above. `./scripts/self-host.sh init` and `pnpm dev:stack` prepare the database the same way.

### Migrations

Migrations are a separate step, never run at startup: start the new version only after migrating. The engine checks the migration ledger at startup and refuses to serve when it is behind.

```bash
docker run --rm --network "$MIRABASE_DOCKER_NETWORK" --env-file mirabase.env --env-file mirabase-admin.env \
  mirabase-engine:local node dist/migrate.js
```

Migrations are append-only and checksummed. The changelog says when a release's migrations require stopping the previous version first.

### First tenant and key

```bash
(set -C; umask 077; docker run --rm --network "$MIRABASE_DOCKER_NETWORK" --env-file mirabase.env --env-file mirabase-admin.env \
  mirabase-engine:local node dist/ops/developer-bootstrap-cli.js --tenant my-org --key-name admin > root-key.json)
```

It creates the tenant and prints a root key once, as JSON (the key is `.key.token`). Store it in your secret manager; create narrower keys for applications and agents with `POST /v2/api-keys`.

### Run

```bash
docker run -d --name mirabase --network "$MIRABASE_DOCKER_NETWORK" --env-file mirabase.env -p 127.0.0.1:4010:4010 \
  -e MIRABASE_HOST=0.0.0.0 mirabase-engine:local
curl -fsS http://127.0.0.1:4010/ready
curl -fsS http://127.0.0.1:4010/v2/whoami -H "Authorization: Bearer $(jq -er .key.token root-key.json)" | jq .
```

The port is published on the host's loopback only: put a TLS-terminating proxy in front, since the engine speaks plain HTTP. The image listens on `4010`; the source stack uses `4379`. `/health` is a liveness probe that touches nothing; `/ready` queries the database and checks its migration version (at most once a second; repeated calls within that second reuse the result); for the object store and the embedder it checks that they are configured (and that the embedder's dimension matches the index), and for the workers that the pool is running. It does not probe the object store, the vector index or the model providers on each call, so an outage of one of them does not turn `/ready` to `503`: watch `/metrics` for that (`mirabase_queue_jobs`, `mirabase_queue_oldest_due_age_seconds`, `mirabase_projection_outbox_pending_age_seconds`). It returns `503` while any of its checks fails.

## Scaling

- `MIRABASE_ROLE=ingest,retriever` runs only the API, `MIRABASE_ROLE=worker` only the workers; all use the same image and database.
- Jobs live in PostgreSQL and are claimed with leases, so workers can be added or removed at any time.
- Rate limits are per process unless `MIRABASE_DEVELOPER_SHARED_LIMITS=on`, which shares them through the database ([Limits](configuration.md#limits)).
- `GET /metrics` (Prometheus text format, protected by the operator secret `MIRABASE_API_KEY`) exposes request, job and provider metrics.

## Keys

**Rotating the root key.** A key cannot rotate itself (`409 self_rotation_not_allowed`): a lost response would leave
nothing to sign in with. Issue a second key for the same principal, switch to it, then revoke the first. On the
one-machine Compose stack:

```bash
eval "$(./scripts/self-host.sh client-env)"
OLD=$(jq -er .key.id .self-host/root-key.json)
(umask 077; curl -fsS -X POST "$MIRABASE_API_URL/v2/api-keys" -H "Authorization: Bearer $MIRABASE_API_KEY" \
  -H "Content-Type: application/json" \
  -d "$(jq -c '{actor_id: .key.principal_id, name: "admin", grant_capabilities: .key.capabilities}' .self-host/root-key.json)" \
  | jq '{key: .}' > .self-host/root-key.next.json)
NEW=$(jq -er .key.token .self-host/root-key.next.json)
curl -fsS -X DELETE "$MIRABASE_API_URL/v2/api-keys/$OLD" -H "Authorization: Bearer $NEW" > /dev/null
mv .self-host/root-key.next.json .self-host/root-key.json
./scripts/self-host.sh up && eval "$(./scripts/self-host.sh client-env)"   # rewrites .self-host/client.env
```

The operator secret that protects `/metrics` (`MIRABASE_API_KEY` in `.self-host/engine.env`) is not a tenant key:
replace the value in the file and run `docker compose up -d --wait`.

**A lost root key.** The database holds only a hash of each key. Whoever holds the owner database connection (the
migration URL) can issue a new key for the tenant's administrator; the old one keeps working until you revoke it with
the new one:

```bash
(umask 077; docker compose run --rm -T bootstrap --tenant my-org --recover > .self-host/root-key.new.json) \
  && jq -er .key.token .self-host/root-key.new.json > /dev/null \
  && mv .self-host/root-key.new.json .self-host/root-key.json
./scripts/self-host.sh up && eval "$(./scripts/self-host.sh client-env)"
```

`--recover` writes the same `api_key.issue` audit event as any key. Elsewhere, run the bootstrap command with the
migration Secret as in step 5 of [Kubernetes](#kubernetes), adding `--recover`.

## Sizing

Measured on an Apple M-series laptop (arm64, Docker Desktop) with the one-machine Compose stack and a few test files;
your parsing load sets the real numbers.

| | Measured | Plan for |
|---|---|---|
| Memory at rest | engine 260 MiB, PostgreSQL 120 MiB, Qdrant 160 MiB, SeaweedFS 35 MiB: about 575 MiB; the embedding model adds about 1.5 GiB once it has embedded something (under 1 MiB when another embedder is configured) | 6 GiB for Docker with the bundled embedding model; 4 GiB with `MIRABASE_EMBEDDING=hash` or a hosted embedder |
| Memory while parsing | each document parse runs in a worker thread with a 1 GiB limit, two at a time by default (`MIRABASE_EXTRACTION_THREADS`); LibreOffice converts older Office formats in its own process | 8 GiB when you upload Office files and PDFs in bulk |
| API and worker apart | API process 170 MiB, worker process 290 MiB at rest | |
| Disk for images | engine 2.05 GB, the other images 0.9 GB, the embedding server's image about 0.3 GB to download and its model 0.6 GB; building also keeps a few GB of build cache | 12 GB free before the first build |
| Disk for data | Qdrant allocates about 700 MB of write-ahead log before it holds any data; PostgreSQL grows with chunks and versions, the object store with the originals | originals × 2, plus 1 GB |
| First build | 10 to 15 minutes, mostly downloading system and npm packages | |
| Later starts | starter 12 s, one-machine stack 33 s (`self-host.sh up`, image built, model downloaded) | |
| Embedding on the CPU | 8 chunks of 250 tokens in 1 s with 4 threads on the same laptop; expect several times slower on a small cloud VM | bulk imports of many thousands of files go faster with a hosted embedder or a GPU server |
| Backup and restore | `self-host.sh backup` 32 s and `restore` 43 s with a few test files; both stop the stack for that time | |

A slow queue needs more worker loops (`MIRABASE_WORKERS`, with `MIRABASE_DB_POOL_SIZE` at least the sum of the three
lanes plus 4) or more worker processes ([Scaling](#scaling)); [Queue operations](queue-operations.md) says how to see
which.

## Logs

The engine writes one JSON object per line to standard output (level `MIRABASE_LOG_LEVEL`, `info` by default), with
secrets and keys redacted; the start banner (address, database host, embedder, roles, worker loops) is plain text.
Docker keeps container output in a file per container that grows without limit unless it is capped. `compose.quickstart.yml` and `docker-compose.yml` cap every service at 5 files of 20 MB (`driver: local`). For containers you run yourself ([Manual Docker deployment](#manual-docker-deployment)), set a default in Docker's `daemon.json`:

```json
{ "log-driver": "local", "log-opts": { "max-size": "20m", "max-file": "5" } }
```

Request logs of the API are also kept in the database for
`MIRABASE_DEVELOPER_REQUEST_LOG_RETENTION_DAYS` (14 by default; `GET /v2/request-logs`).

## Network and security

- **Interfaces.** The engine listens on `0.0.0.0` inside its container; the Compose files publish the API and the
  object store on `127.0.0.1` only, and the database and the vector index not at all. The engine speaks plain HTTP:
  put a TLS proxy in front before anything leaves the machine (the `tls` profile, or your own).
- **Credentials.** `self-host.sh init` generates every password and secret; there are no default passwords. The
  starter uses fixed database passwords (`MIRABASE_STARTER_*_PASSWORD`) on a database it does not publish; do not
  expose the starter. When you write `MIRABASE_API_KEY` and `MIRABASE_OBJECT_STORE_KEY_SECRET` yourself, use random
  values of at least 32 characters (`openssl rand -hex 32`): the server does not start with a shorter or repetitive
  one. With the `local` object store the second one signs upload and download URLs, and a guessable value lets
  anyone who has seen one URL sign their own.
- **Probes.** `/health`, `/ready` and `/.well-known/mirabase` need no key and report the version, the process roles
  and the enabled features; do not route `/ready` and `/metrics` from the internet. `/ready` says which check failed
  to everyone, and why (`detail`) only when the request carries `Authorization: Bearer` with the operator secret.
  Requests with a bad key are not rate limited: limit requests per address at your proxy.
- **Browsers.** The engine sends no CORS headers, so a web page on another origin cannot read its responses. Call it
  from your server, or put a proxy on the same origin as your page.
- **Client addresses.** The engine does not use `X-Forwarded-For` for keys, limits or audit; only the anonymous public
  knowledge repositories (`MIRABASE_KNOWLEDGE_REPOS`, off by default) take the client address from it, trusting
  `MIRABASE_CLIENT_IP_HOPS` proxies (1 by default). Set it to the number of proxies in front of the engine.
- **Rate limits** are on by default, per key (`MIRABASE_DEVELOPER_READ_RPM`, `MIRABASE_DEVELOPER_WRITE_RPM`; responses
  carry `RateLimit-*` headers), and per process unless `MIRABASE_DEVELOPER_SHARED_LIMITS=on`.
- **Fetching URLs.** `kind: "url"` ingests fetch pages from the engine. Private, loopback, link-local and metadata
  addresses are refused, after DNS resolution and on every redirect, so a key cannot make the engine read your
  internal network. Behind a fake-IP proxy (Clash or Surge TUN) or Tailscale every fetch is refused, because names
  resolve into 198.18.0.0/15 or peers live in 100.64.0.0/10. `MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES` allows
  those ranges: `benchmark` for the proxy, `cgnat` for Tailscale, `1` for both. It trades away part of this
  protection, so allow only the range you need. With `cgnat`, any key that can write can capture pages from your
  tailnet peers. Behind a fake-IP proxy the engine sees the same kind of address for every name and cannot tell an
  internal host from a public one: only literal addresses and `localhost`, `.local` and `.internal` names are still
  refused, and the proxy has to refuse internal destinations itself. Cloud metadata addresses stay blocked either way.
- **Deleting a user's data.** Give each end user their own Space; `DELETE /v2/spaces/{id}` removes it with everything
  in it (files, versions, memories, vectors and originals, the rest in the background). The text of search queries is
  kept in retrieval traces for `MIRABASE_DEVELOPER_TRACE_QUERY_RETENTION_DAYS` (the request log retention by default)
  and then cleared.

## Backups

Back up PostgreSQL and the object store from the same point in time: on a single node, stop the engine processes while you take both. With `MIRABASE_CAPTURE_ORIGIN_STORE=l0` (the default) the originals of texts, URLs and conversations are on the engine's disk, under `MIRABASE_STORAGE_ROOT` (`/var/lib/mirabase` in the image): back that directory up at the same time. The vector index is derived data; a documented rebuild procedure is not available yet, so back it up as well. Keep `MIRABASE_OBJECT_STORE_KEY_SECRET` with your backups: object names are derived from it.

### Starter and one-machine Compose

`scripts/self-host.sh` backs up and restores both stacks; add `--starter` for the starter.

```bash
./scripts/self-host.sh backup                         # writes backup/mirabase-<UTC time>/
./scripts/self-host.sh restore backup/mirabase-…      # puts that backup back and starts the stack
./scripts/self-host.sh doctor                         # check it, and open a file you know
./scripts/self-host.sh restore --discard-previous     # then drop the copies of the data the restore replaced
```

| Stack | Volumes copied | What they hold |
|---|---|---|
| One-machine Compose | `pgdata`, `objects`, `qdrant`, `storage` | The database, the originals, the vector index, the engine's data directory. `.self-host/` (secrets, certificates, database passwords, root key) is copied into each backup. |
| Starter (`--starter`) | `pgdata`, `storage` | The database; the originals, the deployment secrets and the root key. |

- **Backup** stops the stack, archives each volume into its own directory `backup/<project>-<UTC time>` (Git ignores `backup/`: it holds a copy of your secrets), and starts the stack again, also when a copy fails. The directory is marked `COMPLETE` only after every archive is written, so an interrupted run is never mistaken for a backup. The embedding model's volume is not copied: it is downloaded again when missing.
- **Restore** refuses a directory without `COMPLETE`, stops the stack and first copies the current data of every volume into volumes named `<volume>-before-restore`; only when all copies are complete does it replace anything, then it fills the volumes from the archives and starts the stack. `restore --undo` puts the kept data back, also after a restore that failed halfway (a full disk, for example); `restore --discard-previous` removes it once you have checked the result. A restore that stops while it is still copying has changed nothing.
- **Restore only a backup you made.** A backup directory is trusted like the checkout itself: the scripts read its `self-host/` files as shell settings and start the stack with them, so a directory from someone else can run commands as you. On a new machine, a restore into an empty checkout also puts `.self-host/` back; it refuses when the checkout already has different secrets.
- **Copy the backup directory off the machine** yourself (`rsync`, an object store, a snapshot of the disk). It contains every secret of the deployment: keep it as private as `.self-host/`.
- The Compose project name is `mirabase` (`mirabase-quickstart` for the starter); if you started the stack with `-p` or `COMPOSE_PROJECT_NAME`, set the same variable when you run these commands.

Files written after the backup are gone after a restore. Every volume is restored from the same backup: a database without its originals, or the other way round, leaves files that cannot be read.

### Kubernetes and AWS

Use the snapshots of the services you run: the database (RDS snapshots or point-in-time recovery on AWS), the bucket (versioning, which the AWS template turns on), and the vector index. Keep the Secrets with them: `MIRABASE_OBJECT_STORE_KEY_SECRET` and `MIRABASE_ACCOUNT_MEMORY_KEY_SECRET` must be the ones the data was written with. To restore, scale the API and workers to zero, restore the database, the bucket and the vector index from the same point in time, then scale up again and check `/ready`.

## Upgrading

1. Read the release's `CHANGELOG.md` entry, in particular "Breaking changes" and "Migrations".
2. Pull the new image (or build it from the release tag).
3. Stop the engine processes and take a [backup](#backups): the database, the object store, the vector index and the secrets. Keep it until the upgrade is verified.
4. Run the new version's migrations with the new image (`node dist/migrate.js`).
5. Start the engine processes on the new image and check `/ready` before sending traffic.

On the starter and the one-machine Compose stack those steps are three commands. From the first release on, the engine image is published and the Compose files name it, so an upgrade does not build anything:

```bash
./scripts/self-host.sh backup                 # step 3 (add --starter for the starter)
git pull                                      # the Compose files and scripts of the new release, which name its image
docker compose pull engine && docker compose up -d --wait     # steps 2, 4 and 5: the `migrate` service runs before the engine starts
./scripts/self-host.sh doctor
```

(The starter: `docker compose -f compose.quickstart.yml pull engine && docker compose -f compose.quickstart.yml up -d --wait`; its engine migrates on start.) Until the first release there is no published image: after `git pull`, run `docker compose up -d --build --wait` instead, which rebuilds the image from the checkout.

A starter installed with `scripts/install.sh` is not a Git clone. Run the installer again in its parent directory with the new release, for example `MIRABASE_VERSION=0.12.0 sh mirabase/scripts/install.sh`: it runs `self-host.sh backup --starter` with the installed release first and stops if that fails, downloads the new release, keeps `.env`, moves the previous files (with the backup under their `backup/`) to `mirabase.previous-<old version>`, and starts the new release on the same volumes. To go back, restore that backup with the previous release's `scripts/self-host.sh restore --starter`.

A release whose migrations are all marked compatible can be migrated while the previous version runs. Its changelog says so under "Migrations". Still stop the engine for the backup in step 3; then start the previous version again and run `node dist/migrate-rolling.js` instead of `migrate.js` in step 4.

Rolling back after migrations is not supported unless the release says so; restore the backup instead.
