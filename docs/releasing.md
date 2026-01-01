# Releasing

One version number covers the engine, the API document, the TypeScript, Python and Go SDKs, the integration packages
(`integrations/`), the CLI, the engine image and the Helm chart. A release is one tag, `vX.Y.Z` (or `vX.Y.Z-rc.N`), on a commit of `main`. Pushing it runs
[`.github/workflows/release.yml`](../.github/workflows/release.yml). Apart from the first version of a new npm package
(One-time setup, step 5), no one uploads anything by hand, and no workflow holds a long-lived registry token.

After `verify`, two lines run side by side. The image does not wait for the packages or their approvals.

| Job | Publishes | Guard |
| --- | --- | --- |
| `verify` | nothing | The tag's version is in every package manifest (the integrations' too, whose SDK range must take the SDK of this release), `apps/mirabase-engine/src/version.ts`, `sdk/src/developer/version.ts`, `sdk-python` (`X.Y.ZrcN` spelling), `sdk-go/version.go`, the chart's `appVersion` and the AWS template's default image; `CHANGELOG.md` has a dated entry with "Breaking changes" and "Migrations"; the commit is on `main` and the CI workflow has passed on it |
| **Image line** | | |
| `image` ([`release-image.yml`](../.github/workflows/release-image.yml)) | `ghcr.io/<owner>/mirabase-engine:X.Y.Z` (and `X.Y`, `latest` for final versions), for amd64 and arm64 | Each platform is built on a runner of that platform by a job that can only read the repository (`check`): scanned layer by layer for secrets (`release-scan.sh --image`), scanned by Trivy (a fixable critical or high vulnerability stops the release), and started with the README quickstart, all before anything is pushed. A second job (`index`), the first with write access to the registry, pushes exactly those bytes by digest, joins them into one index, and signs and attests the index. Both platforms then pull the index by digest without logging in and run the quickstart. Only after that do the tags appear. An existing `X.Y.Z` is never replaced |
| `chart` | the Helm chart `oci://ghcr.io/<owner>/charts/mirabase`, version `X.Y.Z`, signed | Runs after the image has its tags; the chart's default image is that tag. A chart version already in the registry is kept. The published chart must render for someone who is not logged in |
| **Package line** | | |
| `notes` | a draft GitHub release: the changelog entry and the notes generated from merged pull requests | an existing draft is reused |
| `sdk` | nothing | Both SDKs are tested and built reproducibly (`scripts/publish/build-sdk.sh`); `scripts/publish/guard.py published` compares every file with PyPI, npm and the website's `SHA256SUMS`: absent is published, identical is skipped, different stops the release; `scripts/publish/release-scan.sh` scans the tarball, wheel and sdist for secrets and internal data and stops the release on a finding |
| `pypi`, `npm` | `mirabase` on PyPI, `@mirabase/sdk` on npm (with provenance) | Trusted publishing; each job waits for approval in its environment |
| `go-sdk` | the tag sdk-go/vX.Y.Z | Version and changelog of `sdk-go/`; an existing tag must point at the same commit |
| `cli` | CLI archives and `SHA256SUMS` on the GitHub release, the release itself, the cask in `mirabase/homebrew-tap` | GoReleaser never replaces an uploaded file; release candidates do not update the tap |
| `cli-npm-build`, `cli-npm` | `@mirabase/cli` and its four platform packages on npm (with provenance), with the tag's version | Built by a job without credentials (Go tests, `packaging/npm/build.mjs --strict`, an install test of the packed files), published by a job in the `npm` environment that first checks the files against the build job's `SHA256SUMS`; platform packages first, so the launcher's optional dependencies resolve at once; a version already on npm with the same bytes is skipped, with other bytes the job stops |
| `integrations` | nothing | The TypeScript integration packages are built, type-checked and tested against the SDK tarball of this release; the Python ones were tested by CI on the tagged commit. All are packed reproducibly (`scripts/publish/build-integrations.sh`); `guard.py published --integrations` compares each file with npm and PyPI the same way; `release-scan.sh` scans every tarball, wheel and sdist |
| `integrations-check` | nothing | Installs each built package the way its users will, with the SDK of this release and its framework from PyPI or npm, imports it and runs its commands (`scripts/publish/check-integrations.sh`); `twine check --strict` on the Python files. A job of its own because what it downloads is not pinned. Code in a job can replace the run's artifacts, so every job that takes the built files (the SDK's, the integrations', the image files) first checks them against the SHA-256 the job that built them gave as an output |
| `pypi-integrations`, `npm-integrations` | the five Python integrations on PyPI, the seven TypeScript ones on npm (with provenance) | Trusted publishing in the `pypi` and `npm` environments. They start when `integrations-check` passed and both SDK jobs are done, or were skipped because the SDK files are already out (a re-run), so the SDK is on the registry before anything that requires it; both ask for approval together. `go-sdk` and `cli` do not wait for them |
| **Last** | | |
| `image-notes` | the image digest, the command that verifies its signature, and the chart, in the release notes | Runs when both lines have ended, so it never edits the release while it is being published |

Release candidates go to the npm dist-tag `next`, are pre-releases on PyPI and GitHub, leave the Homebrew tap alone,
and get only their own image tag: `X.Y` and `latest` do not move. Helm installs a release candidate of the chart only
when its version is named (`--version X.Y.Z-rc.N`).

## Where releases go

| What | Where | How |
| --- | --- | --- |
| Source, tags, release notes, CLI archives | `github.com/mirabase/mirabase` | `release.yml` on a `vX.Y.Z` tag |
| Engine image | `ghcr.io/mirabase/mirabase-engine` | `release-image.yml`, on every release tag |
| Helm chart | `oci://ghcr.io/mirabase/charts/mirabase` | `release.yml`, after the image |
| TypeScript SDK | `@mirabase/sdk` on npm, in the `mirabase` organization | Trusted publishing (OIDC) from `release.yml`, with provenance |
| Python SDK | `mirabase` on PyPI, owned by the project's PyPI organization | Trusted publishing (OIDC) from `release.yml` |
| Go SDK | the tag sdk-go/vX.Y.Z | `release-go-sdk.yml` |
| CLI on npm | `@mirabase/cli` and its platform packages | Trusted publishing (OIDC) from `release.yml`, with provenance, same version as the tag |
| TypeScript integrations | `@mirabase/langchain`, `@mirabase/langgraph`, `@mirabase/mastra`, `@mirabase/openai-agents`, `@mirabase/vercel-ai`, `@mirabase/mcp` and `@mirabase/migrate` on npm | Trusted publishing (OIDC) from `release.yml`, with provenance |
| Python integrations | `mirabase-langchain`, `mirabase-langgraph`, `mirabase-llamaindex`, `mirabase-crewai` and `mirabase-openai-agents` on PyPI | Trusted publishing (OIDC) from `release.yml` |

The publishing accounts are owned by the project's organizations, with two-factor authentication; no workflow holds a
registry token. The publishing workflow stays switched off (`MIRABASE_RELEASE` unset) until the one-time setup
below is done. Every npm and PyPI package in the table except `mirabase-openai-agents` exists already and has a
trusted publisher set up: `@mirabase/sdk` and `mirabase` at 0.4.0, the CLI with its four platform packages and the
integrations at 0.11.0-rc.1 (`0.11.0rc1` on PyPI). All of these were published by hand, so none has published
through its trusted publisher yet, and on npm an unused one expires (One-time setup, step 5). The first release
creates `mirabase-openai-agents` on PyPI (One-time setup, step 4). 0.11.0-rc.1 is taken, so a release candidate of
0.11.0 starts at `-rc.2`.

## Every release

0. Before the version change, read the pins by hand: the action SHAs in `.github/workflows/`, the scanner
   versions and checksums in `release-image.yml` and `scripts/publish/`, and the base image digest in the Dockerfile.
   Dependabot opens no version updates for them (`.github/dependabot.yml`), so nobody else looks.
1. In one change to `main` (for now made in the maintainers' repository and exported, like every change:
   [CONTRIBUTING.md](../CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)): set the version everywhere
   `verify` checks (`python3 -I scripts/publish/guard.py versions --tag vX.Y.Z` lists what does not match), regenerate the API document and the SDK types, and move "Unreleased" in
   `CHANGELOG.md` under `## [X.Y.Z] - YYYY-MM-DD` (and add `## X.Y.Z` to `sdk-go/CHANGELOG.md`). Run `uv lock` in
   each `integrations/python/<package>/`: the lockfile records the version of the package and of the SDK, and CI
   checks it (`UV_LOCKED=1`).
   **First release:** the tree already carries 0.11.0 in every one of those files, so for `v0.11.0` this change only
   dates the changelog entry. A candidate before it (see "Rehearsing a release") sets `0.11.0-rc.2` everywhere and gets
   its own changelog entry; the final version then sets 0.11.0 again. Leave the Compose files alone: they build the image locally until step 4.
2. Wait until CI is green on that commit of `main` (`verify` refuses a commit without a successful CI run). Tag the
   commit that carries the version and the dated changelog, and push the tag:
   ```sh
   git tag -s vX.Y.Z -m "Mirabase X.Y.Z" && git push origin vX.Y.Z
   ```
   **First release:** just before the tag, recreate every npm trusted publisher that has not published yet (One-time
   setup, step 5), so that each has the full 48 hours; then tag and approve within them.
3. Approve `pypi`, `npm` and `cli-npm` under the run's "Review deployments", and then `pypi-integrations` and `npm-integrations`,
   which ask together once both SDK jobs are done. The image line asks once, in the `images` environment, after every scan and
   both quickstart runs have passed; approve it to give the image its tags. If a job fails, fix the cause and use
   "Re-run failed jobs": finished steps are skipped, and the image has no tag until every check on it has passed. Never "Re-run all jobs": a build on a newer runner image can give other bytes, and a version that is
   partly published cannot change. If `integrations-check` fails because a framework's newest release is broken (the
   SDK still goes out), re-run it once the framework is fixed, or release the integrations with the next patch version.
4. **After the image is out** (the `image` job is green and the release notes show the digest), point the Compose files
   at it in a follow-up change to `main`, pinned by digest:
   ```sh
   scripts/publish/pin-image.sh X.Y.Z sha256:<digest from the release notes>
   ```
   The script first asks the registry, without credentials, whether that digest can be pulled and whether `X.Y.Z`
   points at it, and changes nothing otherwise. It sets the default image in `compose.quickstart.yml` and
   `docker-compose.yml` and removes `pull_policy: never`, so both pull the published image (`--build` still builds
   from the checkout). **First release only**, in the same change: update the comment above each image line and the
   sentences the script lists (the READMEs in every language, `AGENTS.md`, `CONTRIBUTING.md`, the pages under `docs/`
   and the package READMEs) that say the first start builds the image, that an image setting is "required until the
   first release", or that a package is to be built from the checkout until the version is published. This is never
   part of step 1: until the digest exists, a fresh clone of `main` must keep building the image, or it cannot start. Release candidates skip this step.
5. Copy the three SDK files from the GitHub release to the website (`public/sdk/`, byte for byte) and append the lines
   shown in the run summary to its `SHA256SUMS`.

A version that is out cannot be changed or re-used. If something is wrong, deprecate it on npm, yank it on PyPI and
release the next patch version. For a vulnerability, follow [SECURITY.md](../SECURITY.md#how-a-fix-is-released):
fix it in the advisory's private fork, release the patch version, then publish the advisory with the affected and
fixed versions, mark the vulnerable GitHub releases as such in their notes, and deprecate or yank the vulnerable
packages. Image tags of a vulnerable version stay (deployments pinned to them must keep pulling); `X.Y` and `latest`
move to the fixed version with its release. A run that failed part-way can be re-run: finished steps are skipped.

### Rehearsing a release

Two ways to try the pipeline before a final version, from the cheapest:

- **Dry run of the image** (publishes nothing, needs no setup, any branch): Actions → `release-image` → "Run
  workflow". It builds both platforms on their own runners, runs both scans and the quickstart on each, and stops
  before the first push.
- **A release candidate** (`vX.Y.Z-rc.N`, the whole pipeline): the tree must carry `X.Y.Z-rc.N` in every file `verify`
  checks and `CHANGELOG.md` an entry `## [X.Y.Z-rc.N] - YYYY-MM-DD`. Everything is published for real, under
  pre-release names: npm `next`, a PyPI pre-release, a GitHub pre-release, the image tag `X.Y.Z-rc.N` alone, the chart
  version `X.Y.Z-rc.N`. A candidate's version cannot be re-used either; the next attempt is `-rc.N+1`.

The first tag pushed to a new repository stops twice, by design: at `image` → "Anonymous pull" and at `chart` → "The
chart installs for someone who is not logged in". The registry creates both packages as private. Make each public
(One-time setup, step 9) and use "Re-run failed jobs"; at that point the image is signed but has no tag yet, so
nothing has to be repeated. Do this with a release candidate, not with the first final version.

How anyone verifies what a release published is in
[Self-hosting, "Verify a release"](self-hosting.md#verify-a-release); run those commands on the first candidate.

### The release scan

`scripts/publish/release-scan.sh` runs gitleaks (default rules plus `scripts/publish/gitleaks-release.toml`) and
trufflehog (never verifying candidates against third parties) over every package and every image layer (a file removed
by a later layer still ships in the lower one), and flags files that must not ship: environment files, logs, databases,
credentials and source maps of our own code. A finding that is not a secret is added to
`scripts/publish/release-scan-allowlist.tsv` with the reason, after a maintainer has read it; project rules are never
allowlisted. A real secret is rotated first, then removed from the build, then the release is built and scanned again.
Run it locally the same way. Build the packages first, in a full (not shallow) clone:

```sh
python3 -m venv .venv-release && .venv-release/bin/pip install --only-binary :all: --require-hashes -r scripts/publish/python-build-requirements.txt
.venv-release/bin/pip install twine==6.2.0
pnpm install --frozen-lockfile
PYTHON=.venv-release/bin/python scripts/publish/build-sdk.sh release
python3 -m venv .venv-integrations && .venv-integrations/bin/pip install --only-binary :all: --require-hashes -r scripts/publish/integrations-build-requirements.txt
PYTHON=.venv-integrations/bin/python scripts/publish/build-integrations.sh release/mirabase-sdk-X.Y.Z.tgz release-integrations
PYTHON=python3.13 scripts/publish/check-integrations.sh release release-integrations   # Python 3.11 to 3.13; installs from PyPI and npm into temporary folders
docker build -f apps/mirabase-engine/Dockerfile -t mirabase-engine:local .
```

`build-integrations.sh` links the integrations to the release's SDK in place of the one packed from `sdk/`; run
`node integrations/scripts/sdk.mjs` afterwards to develop against the checkout's SDK again.

Then scan them:

```sh
scripts/publish/release-scan.sh --out /tmp/scan --npm release/mirabase-sdk-X.Y.Z.tgz \
  --wheel release/mirabase-X.Y.Z-py3-none-any.whl --sdist release/mirabase-X.Y.Z.tar.gz --image mirabase-engine:local
```

`--npm`, `--wheel` and `--sdist` can be repeated; the `integrations` job passes every file of `release-integrations/`.

The workflows print and upload only `SUMMARY.md`, which anyone can read: counts per category and the result, never a
matched value, a file, a private rule name or an e-mail address. When a scan fails in CI, run it locally on the same
files with the same command and the same private rules (a file with `--private-rules`, or the file's content in
`MIRABASE_RELEASE_SCAN_RULES`), and read the rule, file and line of each finding in `reports/DETAIL.md` under `--out`.
E-mail addresses never fail the scan, so CI shows only how many there are: before tagging, run the scan locally and
read them in `reports/DETAIL.md`.

## One-time setup

Done once by an owner of the GitHub organization and of the PyPI and npm projects.

1. **Repository variables**: `MIRABASE_RELEASE=enabled` (nothing runs without it), `MIRABASE_SITE_SUMS_URL`
   (the website's `SHA256SUMS`; leave it empty to skip that comparison), `HOMEBREW_TAP_APP_ID`.
2. **Environments** (Settings → Environments), each limited to tags matching `v*` (under "Deployment branches and
   tags" choose "Selected branches and tags" and add the tag rule `v*`; without it any branch could use the
   environment and its publisher identity):
   - `pypi` and `npm`: required reviewers (the maintainers); turn on "Prevent self-review" once there are two or more.
   - `homebrew`: no reviewers; secret `HOMEBREW_TAP_APP_PRIVATE_KEY`.
   - `images`: used by the last job of the image line, the one that gives the checked and signed image its tags.
     Required reviewers: the project lead (and, once there are two or more, the maintainers, with "Prevent
     self-review"), so that a pushed tag never makes `X.Y.Z` and `latest` appear without a person confirming. The
     approval comes after every scan and both quickstart runs.
3. **Rulesets** (Settings → Rules → Rulesets):
   - Tags `v*` and `sdk-go/*`: only maintainers create them, nobody updates or deletes them; let the GitHub Actions
     app create `sdk-go/*`.
   - Branch `main`: changes arrive by pull request, the `CI` checks are required, no force pushes, no deletion. The
     release only tags commits of `main`, so this is what a second person has reviewed.
   - **Private vulnerability reporting**: turn it on (Settings → Security → Advanced Security) in `mirabase/mirabase`
     and in `mirabase/skills`. [SECURITY.md](../SECURITY.md) sends reporters there.
4. **PyPI**: every project in the `mirabase` organization has the trusted publisher owner `mirabase`, repository
   `mirabase`, workflow `release.yml`, environment `pypi` (project → Settings → Publishing).

   A new project gets the same four values as a pending publisher, on the organization's Publishing page, before the
   release that first carries it. The first token a release mints in the `pypi` environment (usually in the `pypi`
   job) creates the project in the organization with that publisher, whichever project the job uploads. PyPI matches a
   pending publisher by those four values alone, so never have two pending at once. `mirabase-openai-agents` has one
   now, and the first release creates it.

   If that first mint fails with `rate-limited`, the pending publisher stays: re-run the failed jobs later. If someone
   else registered the name first, the mint fails once ("project already exists") and PyPI drops the pending
   publisher. Re-run the failed jobs: the SDK goes out, and `pypi-integrations` fails on that package; release it
   under another name in a later version.
5. **npm**: each of the thirteen packages (`@mirabase/sdk`, `@mirabase/cli`, `@mirabase/cli-darwin-arm64`,
   `@mirabase/cli-darwin-x64`, `@mirabase/cli-linux-arm64`, `@mirabase/cli-linux-x64` and the seven integrations) has
   the trusted publisher organization or user `mirabase`, repository `mirabase`, workflow filename `release.yml`,
   environment `npm`, allowed to run `npm publish` (the workflow publishes directly; `npm dist-tag` stays off, as
   `npm publish --tag` sets the tag). Its "Publishing access" requires two-factor authentication and disallows tokens
   (`npm access set mfa=publish <package>`). The publisher is set on the package's Settings → Trusted publishing page,
   or with npm 11.15.0 or newer (for `npm trust`):
   ```sh
   npm trust github <package> --repository mirabase/mirabase --file release.yml --environment npm --allow-publish
   ```
   A trusted publisher expires if its package has not published through it within 48 hours of its creation; the first
   publish makes it permanent, and recreating an expired one starts a new 48 hours. Before a release in which a package
   publishes through its publisher for the first time, recreate that publisher just before the tag, so that it has the
   full 48 hours. If a publish fails because it expired, recreate it and use "Re-run failed jobs".

   **A new npm integration package.** npm takes a trusted publisher only for a package that exists, so the first
   version of a package added later is published by hand, from the bytes the release built (PyPI needs no such step,
   see step 4; a new CLI platform package goes the same way, with `cli-npm` and its `cli-npm-release` artifact):
   1. On the first release that carries the package, `npm-integrations` publishes the packages before it and stops at
      it, because it is not on npm yet.
   2. Download the run's `integrations-release` artifact (the bytes the workflow built, scanned and installed) and
      unpack it into a new, empty folder. In it, check the files the way the publish jobs do: SHA256SUMS is the one the
      `integrations` job summed, every file matches it, and there is no other file.
      ```sh
      shasum -a 256 SHA256SUMS   # must print the digest in the integrations job's summary
      shasum -a 256 -c SHA256SUMS
      [ "$(ls -A | sort)" = "$({ awk '{print $2}' SHA256SUMS; echo SHA256SUMS; } | sort)" ] && echo "no other files"
      ```
   3. With two-factor authentication, as a member of the `mirabase` organization, publish that package's file and no
      other:
      ```sh
      npm publish <file>.tgz --access public --tag next   # --tag latest for a final version
      ```
   4. "Re-run failed jobs": `npm-integrations` skips the file that is now on npm and publishes the rest.
   5. No more than 48 hours before the next tag, give the package the trusted publisher and "Publishing access" above.

   That first version has no provenance statement; every later version does.
6. **Homebrew tap**: create the public repository `mirabase/homebrew-tap` with a `main` branch. Create a GitHub App
   owned by the organization with one repository permission, Contents: read and write (Metadata: read is implied), no
   webhook, and install it on `homebrew-tap` only. Its id goes into `HOMEBREW_TAP_APP_ID`, a private key into the
   `homebrew` environment. Each release mints a token from it that lasts an hour and reaches only the tap. Until
   `HOMEBREW_TAP_APP_ID` is set, releases skip the tap (`--skip=homebrew`) and everything else still runs.
7. Every action in `.github/workflows/` is pinned to a full commit SHA, with the tag in a comment; Dependabot
   (`.github/dependabot.yml`) proposes updates. Keep new actions pinned the same way.
8. **Release scan rules** (optional): the repository secret `MIRABASE_RELEASE_SCAN_RULES` holds a gitleaks rules file
   with values that must never ship but do not belong in the repository (account ids, operator mailboxes, internal
   tenant names). Both scans read it; its findings are never allowlisted.
9. **Package visibility in the container registry** (after the first tag, once for each of the two packages): the
   registry creates `mirabase-engine` and `charts/mirabase` as private packages the first time the workflow pushes
   them, whatever the repository's visibility, so this step cannot be done before the first tag. The release
   workflow pulls both without logging in and stops until they are public. For each: organization page → Packages →
   the package → Package settings → Danger Zone → Change visibility → Public (this cannot be undone). If the choice is
   greyed out, an organization owner first allows public packages under organization Settings → Packages. Check that
   "Manage Actions access" lists this repository with the Write role. Then "Re-run failed jobs".
10. **Runners**: the image is built and tried on `ubuntu-latest` (amd64) and `ubuntu-24.04-arm` (arm64), both
    GitHub-hosted.
