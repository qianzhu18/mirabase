# How issues and pull requests are handled

What happens after you open an issue or a pull request, how long it usually takes, and what each status label means.
How to contribute is in [CONTRIBUTING.md](../../CONTRIBUTING.md); who the maintainers are is in
[MAINTAINERS.md](../../MAINTAINERS.md).

## Where to go

| You have | Go to |
|---|---|
| Something that does not work as documented | A [bug report](https://github.com/mirabase/mirabase/issues/new?template=bug_report.yml) |
| A problem you want solved, or a change you would like | A [feature request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml), problem first. Not sure yet? Start in [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas) |
| A question about using or deploying Mirabase | [Q&A](https://github.com/mirabase/mirabase/discussions/categories/q-a), [Self-hosting](https://github.com/mirabase/mirabase/discussions/categories/self-hosting) or [Discord](https://discord.gg/6ABG3vbdn5) |
| A vulnerability | [SECURITY.md](../../SECURITY.md), privately. Never in a public issue |
| A problem with your Mirabase Cloud account or bill | support@mirabase.io ([contact page](https://mirabase.io/en/developers/contact)). This repository covers the open-source code only |
| A Code of Conduct concern | conduct@mirabase.io ([CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md)) |

Questions opened as issues are moved to Discussions, so the answer is easy to find for the next person.

## What to expect

The project has one maintainer for now. These are the times we aim for, not guarantees:

| What | First response |
|---|---|
| A security report | Within a few working days ([SECURITY.md](../../SECURITY.md)) |
| An issue labeled `priority/p0`: data loss, a security problem or a broken release | Looked at every working day |
| A new issue | Within 7 days, at the weekly triage |
| A pull request | A first review within 14 days |

A first response is a person reading it and saying what happens next, not a fix. If you have heard nothing after these
times, a short ping in the issue or pull request is welcome. Other users often answer questions sooner in Discussions
and on Discord. Replies are written and posted by a person; no bot comments on new issues.

## The life of an issue

1. **New.** The issue form adds `triage` and a `type/*` label.
2. **Triage.** Once a week a maintainer reads every issue labeled
   [`triage`](https://github.com/mirabase/mirabase/issues?q=is%3Aopen+label%3Atriage), tries to reproduce bugs, adds
   one or more `area/*` labels (and `priority/*` when it helps order the work), removes `triage`, and does one of:
   - **`accepted`**: it should be done, and the issue says how. A pull request is welcome; the maintainer adds
     `good first issue` or `help wanted` when it suits an outside contributor.
   - **`needs-info`** or **`needs-repro`**: the maintainer asks one specific question, and the issue waits on its
     author. When the author replies, the issue goes back to `triage` by itself. With no reply it is marked `stale`
     after 14 days and closed 7 days later, unless it is labeled `priority/p0` or `type/security`. Closing it is not a
     judgement on the report: reply with the details and a maintainer reopens it.
   - **Moved to Discussions**: a question, or an idea that needs discussion before it can be an issue.
   - **`duplicate`**: closed with a link to the issue it duplicates.
   - **`wontfix`**: closed with the reason, usually a line of [What we do not accept](../../CONTRIBUTING.md#what-we-do-not-accept)
     or of [Not planned](../roadmap.md#not-planned).
   - **`blocked`**: it waits on another issue, a decision or a release, named in a comment.
   - **`rfc`**: a change to the public API, the data model, the license or governance; it stays open for comment for
     at least 7 days ([GOVERNANCE.md](../../GOVERNANCE.md)).
3. **Work.** Whoever works on it says so in the issue; the maintainer adds `claimed`
   ([Claiming an issue](../../CONTRIBUTING.md#claiming-an-issue)).
4. **Done.** The issue is closed when the fix reaches `main`, with a link to the commit, and the fix ships in the next
   release ([CHANGELOG.md](../../CHANGELOG.md)).

Only issues that wait on their author are ever closed for lack of activity. A bug or a feature request that waits on
the maintainers stays open however old it is.

## The life of a pull request

1. **Opened.** The `DCO` check looks for a sign-off on every commit, and CI runs. For a first-time contributor, CI may
   wait until a maintainer has looked at the change and approved the run.
2. **Review.** A maintainer reviews it ([MAINTAINERS.md](../../MAINTAINERS.md)). A pull request for anything
   larger than a small fix needs an `accepted` issue first; without one, the review starts with the approach.
3. **Changes requested.** The pull request gets `needs-info` and waits on its author. When the author pushes or
   comments, `needs-info` comes off by itself and the pull request waits on the maintainers again. With no reply it is
   marked `stale` after 30 days and closed 14 days later; comment on it and a maintainer reopens it. A pull request
   that waits on the maintainers is never closed for its age.
4. **Approved.** For now, the change is applied in the maintainers' repository and reaches `main` in the next export
   commit, with a `Co-authored-by` line for you
   ([How approved pull requests reach main](../../CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)). The
   pull request is labeled `landed` and closed with a link to that commit: **closed with `landed` means accepted**.
   The release notes of the next version list everyone credited this way.
5. **Not accepted.** The pull request is closed with the reason. If the idea is good but the change is not, the
   maintainer says what would work.

## Weekly triage, for maintainers

Once a week, in this order:

1. [Issues labeled `triage`](https://github.com/mirabase/mirabase/issues?q=is%3Aopen+label%3Atriage): each gets the
   steps of "Triage" above.
2. [Open pull requests without a review](https://github.com/mirabase/mirabase/pulls?q=is%3Apr+is%3Aopen+review%3Anone):
   each gets a first review or a comment saying when it will get one.
3. [Unanswered questions](https://github.com/mirabase/mirabase/discussions/categories/q-a?discussions_q=is%3Aunanswered):
   answer, or point to the page that answers it, and fix that page if it did not.
4. Keep three to five [`good first issue`](https://github.com/mirabase/mirabase/labels/good%20first%20issue) issues
   open and unclaimed ([good-first-issues.md](good-first-issues.md), [open-issues.sh](open-issues.sh)), and remove
   `claimed` from those with no progress for 7 days.
5. Pull requests applied since the last triage: label them `landed` and close them with the link to the export
   commit.

Every working day: [`priority/p0`](https://github.com/mirabase/mirabase/issues?q=is%3Aopen+label%3Apriority%2Fp0) issues
and the security reports.

A maintainer may use an AI tool to find duplicates, try a reproduction or draft a reply; a person reads the result,
decides and posts it.

## What is automated

| What | Where |
|---|---|
| The issue forms add `triage` and a `type/*` label; blank issues are off | [.github/ISSUE_TEMPLATE/](../../.github/ISSUE_TEMPLATE) |
| An issue that waits on its author goes back to `triage` when the author replies; a pull request loses `needs-info` when its author pushes or comments | [back-to-triage.yml](../../.github/workflows/back-to-triage.yml) |
| What waits on its author with no reply is marked `stale`, then closed (14 + 7 days for issues, 30 + 14 for pull requests; never `priority/p0` or `type/security` issues) | [stale.yml](../../.github/workflows/stale.yml) |
| Every commit of a pull request is signed off | [dco.yml](../../.github/workflows/dco.yml) |
| The release notes credit everyone named in a `Co-authored-by` line since the previous version | [release-notes.yml](../../.github/workflows/release-notes.yml) |
| The labels on GitHub match [labels.yml](../../.github/labels.yml) | [sync-labels.sh](../../.github/sync-labels.sh), run by a maintainer |
| Security updates for dependencies | [dependabot.yml](../../.github/dependabot.yml) |

Not automated on purpose: closing issues because they are old, comments from a bot on every new issue, and review
comments from bots.
