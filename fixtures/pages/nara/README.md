# NARA transcripts, vendored

Three saved pages from the National Archives, and the structured transcription made from them.

| File | Source |
|---|---|
| `articles.html` | <https://www.archives.gov/founding-docs/constitution-transcript> |
| `bill-of-rights.html` | <https://www.archives.gov/founding-docs/bill-of-rights-transcript> |
| `amendments-11-27.html` | <https://www.archives.gov/founding-docs/amendments-11-27> |

Public-domain works of the United States Government. Vendored from
`brucedombrowski/requirements` at `sources/federal/us-constitution-html/`, captured 2026-05-07.

## Why these, rather than another synthetic page

Every other page under `fixtures/pages/` was written to test one thing, which means each is as
clean as the thing it tests. These are real government pages: Drupal 7 markup, Google Tag Manager,
OpenGraph without an author or a publication date, anchors nested inside paragraphs, and prose with
eighteenth-century spelling and punctuation.

They also come with an oracle. `../../reference/us-constitution.json` is an independent
transcription of exactly these files, produced by a separate tool in a separate repository. So the
test is not "does the extractor agree with itself" but "does the extractor agree with a
transcription nobody wrote for its benefit" — which is the only kind of agreement worth much.

The catalog records a SHA-256 for each HTML file, and `tests/constitution.test.mjs` checks the
copies here against those digests. If one differs, these are not the files that transcription was
made from and the oracle is no longer an oracle.

## Re-syncing

```sh
tools/sync-constitution.sh [path-to-requirements-repo]
```

Then run the tests. A failure after a re-sync means NARA changed a transcript — which is worth
looking at rather than papering over, and is the exact situation SnipCite exists to make visible.
