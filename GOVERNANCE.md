# Governance

How decisions about Mirabase are made. Mirabase is maintained by the Mirabase team, which also runs Mirabase Cloud, the hosted service.

## Roles

- **Maintainers** review and land changes ([how approved pull requests reach `main`](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)), triage issues, cut releases and enforce the [Code of Conduct](CODE_OF_CONDUCT.md). The current list is in [MAINTAINERS.md](MAINTAINERS.md); how issues and pull requests are triaged is in [docs/community/triage.md](docs/community/triage.md).
- **Users and reporters** shape the roadmap through issues and discussions. Contribution rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Decisions

- Day-to-day changes are decided by the maintainer who reviews them.
- Changes to the public API, the data model, the license or this document are normally proposed in a GitHub issue or discussion labeled `rfc`, stay open for comment for at least 7 days, and are decided by the maintainers. The outcome is recorded in the issue.
  When the maintainers disagree, the project lead (see [MAINTAINERS.md](MAINTAINERS.md)) decides and records the decision and the reason in the issue. Security fixes follow [SECURITY.md](SECURITY.md) instead, and are explained once disclosure is safe.
- Breaking changes follow [docs/versioning.md](docs/versioning.md).

## Releases

Maintainers cut releases from `main`. Every release has a `CHANGELOG.md` entry; security fixes follow [SECURITY.md](SECURITY.md).

## Changes to this document

Changes to governance follow the `rfc` process above.
