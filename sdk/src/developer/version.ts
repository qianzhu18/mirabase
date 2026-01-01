/**
 * The release of this SDK. `sdk/scripts/pack-developer.mjs` stamps it on the package, and Node sends it as
 * `User-Agent: mirabase-node/<version>`. It is `X.Y.Z-rc.N` until the release is final: a version that has been
 * published never changes (release/developer-sdk/PUBLISHED.sha256). The Python SDK carries the same number in PEP 440
 * spelling (`X.Y.ZrcN`, `sdk-python/src/mirabase/_version.py`); `additions.test.ts` fails while the two disagree.
 * Change it with `node sdk/scripts/set-version.mjs <version>`, which also updates the Python and Go SDKs and the CLI's
 * npm packages; `--check` fails while any of them disagrees.
 */
export const SDK_VERSION = "0.11.0";
