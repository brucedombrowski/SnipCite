# Design

## The shape of a capture

```
  keyboard shortcut / toolbar icon / context menu
                    │  (this is what grants activeTab — nothing else does)
                    ▼
        ┌───────────────────────┐
        │   service worker      │
        │  background/          │
        └───────────┬───────────┘
                    │ 1. inject content/snip.js
                    │ 2. ask it to begin
                    ▼
        ┌───────────────────────┐
        │   content script      │   overlay · metadata ladder · text extraction
        │   (plain script,      │   lives in a closed shadow root
        │    imports nothing)   │
        └───────────┬───────────┘
                    │ 3. selection rect, page metadata, extracted text
                    ▼
        ┌───────────────────────┐
        │   service worker      │   4. captureVisibleTab
        │                       │   5. crop in an OffscreenCanvas
        │                       │   6. buildRecord — hashes, citations
        └───────────┬───────────┘
                    │ 7. store, marked pending
                    ▼
        ┌───────────────────────┐
        │     IndexedDB         │  ← authoritative. A snip is safe here even
        │     lib/db.js         │    when nothing can be written to disk.
        └───────────┬───────────┘
                    │ 8. flush when the panel is open and the folder is granted
                    ▼
        ┌───────────────────────┐
        │     side panel        │   the app: log, notes, collections, export
        │     sidepanel/        │   and the only place disk writes happen
        └───────────────────────┘
```

## Why the side panel owns disk writes

A user-chosen parent folder means the File System Access API, and that API imposes two facts:

1. `requestPermission()` needs **user activation in a real document**.
2. Chrome commonly returns `'prompt'` for a stored directory handle in a new browser session.

A service worker has no user activation to offer and no document to offer it from, so it cannot
re-grant a lapsed permission. An offscreen document is not user-visible, so it cannot either. The
side panel can, and it is already the natural home for a capture log you keep open while browsing.

The consequence is the queue. A snip taken with the panel closed cannot be written at the moment
it is taken — so it is stored, marked pending, counted on the toolbar badge, and flushed the next
time the panel opens. Nothing is ever lost waiting for a permission.

**Rejected alternatives.** Writing from the worker: cannot re-grant permission. An offscreen
document: same problem, plus a lifetime to manage. Downloads only: no choice of folder, and one
download entry per file. Downloads survives as the fallback when no folder has been chosen, so the
tool is never dead in a locked-down Chrome.

## Why there are three hashes

Determinism is only testable if what *should* reproduce is separated from what *cannot*. Three
different questions get asked of a snip, and one digest cannot answer all of them.

- **`sourceHash`** — *what did the source say?* The content block minus `kind` and the three image
  fields. Ignores the framing entirely, so two snips of the same text share it even if one box was
  wider, the display had a different pixel ratio, or one was a region and the other a quotation.
- **`contentHash`** — *is this the same capture, down to the pixel?* The whole content block. What
  makes a committed bundle a fixed test fixture.
- **`recordHash`** — *has this record been altered?* Everything, notes included. Expected to move
  when a note is edited.
- **`bundleHash`** — the ordered record hashes, giving a whole bundle one identity.

`sourceHash` exists because the original two were not enough. The image fields are inside the
content block, so a single pixel of difference in a drag changed `contentHash` — which meant that
for region snips, the headline claim ("capture the same page twice and the hash matches") was true
only of an automated capture. Nobody drags the same box twice. The hash that answers *has this
source changed since I cited it?* had to stop depending on how the box was drawn.

The rendered citation strings sit outside the content block for a related reason: MLA ends with
`Accessed 4 Oct. 2026.`, so hashing them would make the content hash change daily.

## Why the text grab is scoped, and why nothing is fetched

A snip never downloads the page and never hashes its source. The text comes from the DOM already
rendered in the tab, scoped to what was selected.

Both halves of that are deliberate. Re-fetching would cost a request, could return something
different from what is on screen, and would fail outright behind a login — and the rendered DOM is
the authoritative account of what the person actually saw.

Scoping matters more. A whole-page digest sounds stronger and is weaker: real pages carry rotating
advertisements, relative timestamps, comment counts, and personalization, so a page-level hash
differs on nearly every recapture of a live site. It would report "changed" constantly and mean
nothing. A region-scoped grab is dramatically more stable, which is what makes `sourceHash` worth
comparing at all.

The cost is that a change elsewhere on the page is invisible. That is the right trade: the question
worth answering is whether *the thing you cited* still says what you said it said.

## Why the verifier was written before the writer

`tools/verify-bundle.mjs` and `fixtures/sample-bundle` existed before any capture code. The format
got an executable definition first, so the extension had something concrete to be correct against
rather than being its own specification.

It paid for itself immediately, finding two format bugs that would otherwise have shipped:

- The `.txt` beside each snip did not hash to `content.textSha256`. Extracted text is now
  normalized once in `buildRecord`, so the stored string is the file minus its final newline.
- `corpus.jsonl` was not stable across a round trip through `manifest.json`, because
  `JSON.stringify` preserves insertion order and a record read back from the key-sorted manifest is
  assembled in a different order than a fresh one. Its lines go through `canonicalize` now.

Neither would have shown up in manual testing. Both would have made bundles fail verification
months later.

## Why there is no build step

Two reasons. The extension loads unpacked exactly as committed, so there is no gap between what is
in the repository and what runs. And it works airgapped, which matters given where it is likely to
be used.

The cost is that nothing resolves an import or validates the manifest until Chrome tries to load
it. `tools/lint-extension.mjs` buys that back: it checks every manifest path, resolves every
relative import, confirms the pure modules stay free of `chrome.*` and the DOM, confirms the
content script imports nothing, and reconciles every `chrome.*` namespace against the declared
permissions in both directions.

That last check found a permission requested and never used, and a genuine bug in the
restricted-page guard. See the commit history.

## The pure core

`lib/canon.js`, `hash.js`, `dates.js`, `citation.js`, `csv.js`, `schema.js`, `schema-display.js`,
`corpus.js`, and `bundle.js` touch no Chrome API and no DOM. `tools/verify-bundle.mjs` imports
them directly, so the verifier and the extension cannot drift — "the manifest disagrees with the
corpus" is a state the code cannot reach on its own. If it ever happens, something edited a file
by hand, which is what the verifier exists to catch.

`db.js`, `fsx.js`, and `zip.js` are browser-only by nature and are excluded from that rule.

## Measured scale, not assumed

A screenshot comes back in device pixels; a selection rectangle is measured in CSS pixels.
`background/capture.js` derives the ratio from the image and the viewport it came from rather than
reading `devicePixelRatio`, because browser zoom, pinch zoom, and a window straddling two displays
of different densities all make that number disagree with reality.

Measuring is right in every one of those cases. Trusting is right in most of them — and a crop
that is right in most cases is a crop that silently captures the wrong thing. `verify-bundle`
checks each PNG's IHDR against the dimensions the manifest claims, and names the device pixel
ratio in the error when the two differ by a suspicious factor.

## Keys are never reused

A citation key identifies one snip for the life of a collection. A model may already have written
`[S0003]` into a draft; if a different snip later appeared under that key, the citation would be
silently wrong and nothing would flag it.

So sequence numbers derive from the snips actually present rather than from a stored counter — a
capture that fails partway through leaves no gap — and only the **most recent** snip can be
removed, which is the one deletion that can neither create a hole nor orphan a key. It also covers
the case that actually arises: catching a bad snip immediately and taking it again.

## Text comes from the DOM

A region capture stores the text of the lines inside it, not just the pixels. The text is exact —
it is what the page served, not an OCR guess — which is what makes a bundle usable as model input
and what lets `textSha256` mean anything.

A text node is included when any of its line boxes is at least half inside the region, and a node
that qualifies contributes **all** of its text. Snipping the first line of a paragraph and
receiving half a sentence would be worse than receiving one sentence more than was asked for: a
corpus of truncated sentences is a corpus of misquotations.
