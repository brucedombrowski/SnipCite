# Using a bundle to ground a model

The point of SnipCite is not the screenshots. It is that a folder of them can be **checked**
rather than trusted, which turns "the model might be making this up" from a worry into a command
that exits nonzero.

## The loop

```
browse and snip  →  verify-bundle  →  prompt the model  →  check-citations  →  fix and repeat
```

### 1. Capture

Browse normally. Snip as you go. Keep the side panel open and the captures land on disk as they
happen.

One collection per deliverable. A collection is a folder, a manifest, and a key space — mixing two
topics in one means every citation key is drawn from a pool half of which is irrelevant.

### 2. Verify before you prompt

```sh
node tools/verify-bundle.mjs "~/Research/Payload Onboarding"
```

Must exit 0. If it does not, stop: a bundle that does not verify may have citations that no longer
describe the content beside them, and a model given that will produce confidently wrong output
from genuinely wrong inputs.

### 3. Prompt against `corpus.md`

`corpus.md` is written for this. Each source is a block headed by its key, carrying the URL,
author, date, all three citations, the image hash, and the verbatim text. The file's own header
states the contract, so the model has read it before it reaches your instructions.

A prompt that works:

> The attached corpus.md contains every source you may use. Write a twelve-slide outline for a
> payload developer onboarding deck.
>
> Cite a source key in square brackets — `[S0001]` — immediately after every factual claim. Use
> only keys that appear in the corpus. If the corpus does not support something the outline needs,
> write the point and mark it `[NEEDS SOURCE]` rather than citing a key or filling the gap from
> your own knowledge.
>
> Where a source's author or date is blank, the page did not state it. Do not supply one.

The `[NEEDS SOURCE]` instruction matters more than it looks. Without an approved way to say "the
corpus does not cover this," a model's path of least resistance is to attach a plausible key to
an unsupported claim — which is precisely the failure this is meant to prevent.

For code, read `corpus.jsonl` instead: one JSON object per line, each with `key`, `text`, `url`,
`accessed`, `citations`, and `contentHash`. Chunk on those, and every chunk carries its own
citation.

### 4. Check what came back

```sh
node tools/check-citations.mjs "~/Research/Payload Onboarding" draft-outline.md
```

```
  4 citations across 3 distinct keys, 4.4 per 100 words

HALLUCINATED CITATIONS — 1:
  S0012 does not exist in this bundle (line 9)

  [note] 1 source never cited:
         S0002  Interface Control, Revision C — "As Flown"

  1 of 4 body paragraphs carry no citation:
         line   13  Industry practice is to re-baseline the ICD every two increments, which…
```

Three different signals, and they mean different things:

**Hallucinated citations** are a hard failure, and the command exits nonzero. A key that is not in
the bundle cites a source that was never captured. Every claim attached to one is unsupported.

**Unused sources** are not an error. You may have captured more than the deliverable needed. But
it is also what a model skipping inconvenient evidence looks like, so it is worth a glance. Pass
`--require-all` to make it fail.

**Uncited paragraphs** are for a person to judge. The tool cannot know which of them make factual
claims — but the one in the example above does, and it is exactly the kind of fluent, plausible,
entirely unsourced sentence that is hard to catch by eye in a long draft.

## Why a bundle makes a good test fixture

`contentHash` is computed over the page's content alone, with timestamps and device details
excluded. Capture the same unchanged page twice and it matches. That has three consequences worth
using:

**Commit a bundle and it stays fixed.** The same input produces the same output, so a prompt
change can be evaluated against an unchanged corpus and any difference in the result is
attributable to the prompt.

**Drift becomes visible.** Re-snip your sources into a second bundle months later and run:

```sh
node tools/compare-bundles.mjs ./bundle-may ./bundle-october
```

It pairs sources by URL and separates the three things that can differ: a box drawn differently
(reported, not alarming), attribution that moved while the words held (worth a look), and **text
that changed** (the alarm — reported with a word-level diff, exit 1).

Doing it by hand instead, compare `sourceHash`. Different means
the text you cited changed — worth knowing before publishing, and otherwise nearly impossible to
notice. Compare `sourceHash` rather than `contentHash` for this: `contentHash` includes the image,
so it would also differ because you drew the box a few pixels differently, which tells you nothing
about the source.

**Tampering has nowhere to hide.** Editing what a source says and regenerating every derived file
still fails verification, because `textSha256` and `contentHash` are computed from the text
itself. `tools/selftest.mjs` tests exactly this case.

### The caveats

`contentHash` is only stable for genuinely static content, captured identically. Rotating ads,
relative timestamps ("3 hours ago"), personalization, and A/B tests all hash differently on
recapture — as does drawing the box a few pixels differently. That is correct behavior, but it
means not every page makes a usable fixture.

Reproducibility also depends on the capture mode, and the difference is large:

| Mode | `sourceHash` reproduces when… |
|---|---|
| Quotation | you select the same text — survives scrolling and resizing the window |
| Region | you drag around the same text — survives drag jitter, box size, display scale |
| Visible page | scroll position, window size, and zoom all match |

For anything you intend to re-check, prefer a quotation, then a region. Treat a visible-page snip
as a picture of a moment rather than a reproducible measurement.

## CI

```yaml
- run: node tools/verify-bundle.mjs fixtures/sample-bundle
- run: node tools/check-citations.mjs corpus/ generated/report.md
```

Both are dependency-free Node and both exit nonzero on failure, so a pipeline that generates
documents from a corpus can gate on grounding the same way it gates on tests.
