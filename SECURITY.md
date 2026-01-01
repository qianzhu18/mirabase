# Security policy

How to report a vulnerability privately, and which releases receive security fixes.

## Reporting a vulnerability

Please report vulnerabilities privately. Do not open a public issue, discussion or pull request.

- Use GitHub's private vulnerability reporting ("Report a vulnerability" on the Security tab), or
- email **security@mirabase.io**.

Both channels reach the project lead listed in [MAINTAINERS.md](MAINTAINERS.md#contacts).

Include the affected version or commit, the component (engine, MCP server, SDK, CLI, or the agent plugin and skills), steps to reproduce, and the impact you observed. Remove real API keys and personal data from anything you send.

## What to expect

- We usually acknowledge a report within a few working days, then follow up with a first assessment. The project has one maintainer, so these times are best effort, not a guarantee.
- We keep you informed while we fix it and agree on a disclosure date with you; the default is 90 days after the report, or earlier once a fix is released.
- We credit reporters in the release notes unless you ask us not to.

## How a fix is released

1. We confirm the report and open a draft GitHub Security Advisory for it, with the reporter as a collaborator if
   they wish. The fix is developed in the advisory's private fork, not in a public branch or pull request.
2. We request a CVE identifier through the advisory when the issue affects a published version.
3. The fix ships as the next patch release, through the normal release workflow ([docs/releasing.md](docs/releasing.md)).
   Its `CHANGELOG.md` entry has a "Security" section that names the advisory.
4. The advisory is published with the release: affected and fixed versions, severity, and what to do (upgrade, and any
   key to rotate or setting to change).
5. Vulnerable published versions stay downloadable, marked as such: the npm versions are deprecated with a pointer to
   the fixed one, the PyPI versions are yanked, and the GitHub release notes of the affected versions get a warning at
   the top. Image tags of released versions are never moved or deleted (deployments pin them by digest); `X.Y` and
   `latest` move to the fixed release. A version that leaks a secret or cannot be used safely at all is the exception:
   we remove it and say so in the advisory.

## Published images

A release image is published only if a vulnerability scan of both platforms finds no issue of severity **critical** or
**high** that already has a fix in the distribution. Medium and lower findings, and findings without a fix, do not block
a release; we track them and rebuild in the next patch release. Every image is signed and has a provenance attestation
and an SBOM; [docs/self-hosting.md](docs/self-hosting.md#verify-a-release) shows how to verify them.

## Supported versions

Mirabase is pre-1.0. Until the first release (0.11.0), security fixes land on `main`: run a recent `main`. From then on, fixes go into the latest release only: run the latest release and apply migrations as described in [docs/self-hosting.md](docs/self-hosting.md#upgrading). The 0.4.0 packages on npm and PyPI predate this repository and receive no fixes.

## Scope

In scope: this repository's engine, MCP server, SDKs and CLI, and the agent plugin and skills in [mirabase/skills](https://github.com/mirabase/skills), including their default configuration. Report all of them here.

Out of scope: vulnerabilities in third-party dependencies with no demonstrated impact on Mirabase, denial of service by sending large volumes of traffic to a self-hosted instance, and issues that need an already compromised host or administrator credentials.

## Hardening notes for self-hosting

- Keep every secret in the engine's environment in a secret store, never in a committed file: `MIRABASE_API_KEY`, the database URLs, the object-store credentials and `MIRABASE_OBJECT_STORE_KEY_SECRET`, `MIRABASE_ACCOUNT_MEMORY_KEY_SECRET`, the vector index API key and model keys.
- The engine refuses to run as a database superuser or a role that bypasses row-level security; keep it that way.
- Give each agent its own principal and key, limited to the Spaces and capabilities it needs; set a directory limit (`read_root`, `write_root`) on the principal's Space membership.
- Put TLS in front of the engine; it does not terminate TLS itself.
