# Decisions

A running log of the questions that shaped SnipCite and how they were answered. New entries go
at the bottom. The point is that the next person — or the next agent — can see *why* the thing
is built this way without re-deriving it or re-asking Bruce.

---

## 2026-10-04 — Founding decisions

### What is this tool for?

Two purposes that turned out to be one.

The first is archival: repeatable review processes spanning many organizations need to capture
the current state of things — what a page said, on what date, at what URL — so that months
later the capture is still defensible. Ad-hoc screenshots don't do that.

The second, and the one that drives the architecture, is **grounding an LLM**. The output
folder is the corpus of reference material you hand to a model to build a PowerPoint, a YouTube
script, podcast notes, or a training module. Deterministic capture plus checkable citation keys
means hallucination can be detected mechanically rather than caught by eye.

That second purpose is what makes three otherwise-optional things mandatory: text is captured
alongside pixels, hashes separate content from capture circumstance so determinism is testable,
and the bundle ships with its own verifier.

### Repo name?

`SnipCite`, private. Short, says what it does, matches the existing CamelCase repos
(`PCFPlan`, `PDFSigner`, `LaunchBat`).

### Where do snips land on disk?

**A parent folder the user picks; the extension creates per-collection subfolders.** Bruce:
*"user defined parent folder, app maybe makes sub folders, to support organization. perhaps they
are the SnipCite Repos."*

So a collection is a self-contained folder bundle — "a SnipCite repo" — and the user controls
where the collection of collections lives.

This choice has real architectural consequences, which is why it is recorded here rather than
buried in code. A user-defined folder means the File System Access API, and that API imposes
two constraints:

1. `requestPermission()` requires user activation **in a real document**. A service worker
   cannot re-grant a lapsed directory permission.
2. Chrome commonly returns `'prompt'` for a stored directory handle after a browser restart.

Therefore the **side panel owns all disk writes**, and IndexedDB is the authoritative queue so
a snip is never lost when the panel is closed. Rejected alternatives: writing from the service
worker (can't re-grant permission), and an offscreen document (not user-visible, so no user
activation to offer).

A `chrome.downloads` fallback to `Downloads/SnipCite/<collection>/` exists so the tool is never
dead in a locked-down Chrome where the folder picker is unavailable.

### Which export formats in v1?

**Folder/ZIP of PNGs + `manifest.json` + `manifest.csv`**, with hashes and timestamps.
Bruce: *"with hashes, timestamps, etc etc."*

Standalone `citations.md` and `references.bib` were explicitly **not** selected — so the
citation strings ship as fields inside `manifest.json`, as columns in `manifest.csv`, and as
headers on each `corpus.md` block instead of as separate files. The citations are still there
in v1; they just don't get their own file.

`corpus.md` and `corpus.jsonl` were added after the LLM-corpus purpose surfaced. They aren't a
new export format so much as the machine-readable face of the same manifest.

### Which capture modes in v1?

**Drag-a-region, whole visible viewport, and selected text as a quotation.**

Full-page scroll-and-stitch was deliberately deferred — sticky headers duplicate across
viewport seams, lazy-loaded content shifts mid-scroll, and Chrome's ~2-captures-per-second
throttle makes a tall page slow. It is worth building, but not before the deterministic core is
proven.

### Why capture text and not just pixels?

Because a PNG is nearly useless as model input unless the reader is vision-capable, and even
then it is lossy. The text of the DOM nodes inside the capture region is exact — it is the
actual bytes the page served, not an OCR guess. The image becomes the visual evidence; the text
becomes the corpus.

### Why two hashes instead of one?

Because determinism is only testable if you separate what *should* be reproducible from what
*cannot* be.

- `contentHash` covers URL, metadata, extracted text, and image bytes. Snip the same unchanged
  page twice and it matches. This is what makes a bundle a committable test fixture, and what
  answers "has this source changed since I cited it?"
- `recordHash` adds the capture circumstances — timestamps, device pixel ratio, user agent. It
  is tamper-evidence for the full record, and it is *expected* to differ between two captures
  of the same content.
- `bundleHash` covers the ordered list of `recordHash` values, so a whole bundle has one
  identity.

If there were only one hash, it would include a timestamp, nothing would ever reproduce, and
the central claim of the tool would be untestable.

### Why does the citation key matter so much?

`S0001` is the join between the corpus and whatever the model writes. Instruct the model to
cite only those keys, and verification becomes a regex plus a set difference:
keys in the output that aren't in the bundle are hallucinated citations; keys in the bundle that
aren't in the output are unused sources. That is the whole anti-hallucination loop, and it only
works if keys are stable and never renumbered.

### Why no build step?

Two reasons. It loads unpacked exactly as committed, so there is no gap between what is in the
repo and what runs. And it works airgapped — which matters given where this is likely to be
used.
