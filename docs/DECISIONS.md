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

---

## 2026-10-05 — Testing the extension without being able to install it

### Chrome will not load an unpacked extension from the command line any more

`--load-extension` is ignored by Chrome 137 and later, headless or headful, with or without
`--disable-extensions-except` or `--enable-unsafe-extension-debugging`. Verified against Chrome
154: the extension never appears as a target and its `chrome-extension://` URLs resolve to
`chrome-error://chromewebdata/`. Loading unpacked now requires a human toggling Developer mode in
the browser, which is exactly what it was tightened to require.

So an install-based automated test is not available on any current Chrome, and a test that
silently skips would give false assurance.

### What is done instead

`tools/ui-test.mjs` serves `src/` over localhost and injects a `chrome` stub ahead of the page's
own scripts, then opens the real `sidepanel/panel.html` and `options/options.html`. The real
module graph imports and runs, against a real IndexedDB, in a real browser.

This turns out to cover more rather than less. Because the stub puts the test inside the page, it
can seed records *through the extension's own `buildRecord` and `addSnip`* and then assert what
the UI does with them — missing-author badges, pending markers, rendered citations, a quotation
with no thumbnail. An install-based test could only have watched from outside.

What it cannot reach is capture itself: `activeTab` is granted only by a real keyboard shortcut,
toolbar click, or context-menu click, and the folder picker needs a real gesture. Those stay as
the manual steps in the README, and they are the only ones.

### A bug the screenshots found

Photographing the panel in both themes showed "Write to disk" permanently disabled. The cause was
real: `flushCollection` awaits each download's terminal state, and a download that is paused — or
whose notification never arrives — left the promise pending forever, taking the button with it.
A stuck control with no explanation is worse than a clear failure, so each file now has a finite
timeout that reports what to check.

### A silent skip is worse than a failure

The browser tests drive Chrome over a global `WebSocket`, which arrived in Node 22. CI was pinned
to Node 20, so both of them printed `skipped: WebSocket is not defined` and the job reported
success — for 62 checks that never ran. Exactly the false assurance that the install-based test
was rejected for.

CI now runs Node 22, and `tools/cdp.mjs` distinguishes the two reasons a browser test cannot
start. A missing Chrome is a legitimate skip, so the caller exits 0. Anything else — an old Node,
a failed launch — exits 1 and says why.

---

## 2026-10-05 — What actually makes a snip reproducible

Bruce pushed on the determinism claim from four directions in a row, and the first one broke it.

### "Two snips of the same text but the frame is slightly different size or position?"

They got **different** `contentHash` values, because `imageSha256`, `imageWidth`, and `imageHeight`
live inside the content block. A single pixel of difference in a drag changed the hash.

Which meant the headline claim — capture the same unchanged page twice and the hash matches — was
true for viewport and quotation snips and effectively **false for region snips**, since nobody
drags the same box twice by hand. The documented promise could only be kept by an automated
capture.

Fixed by splitting the question in two rather than by rewording the promise. `sourceHash` covers
the content block minus `kind` and the three image fields: what the source said and where it came
from, independent of how it was framed. `contentHash` keeps its old meaning — this exact capture,
pixels included — which is what makes a committed bundle a fixed test fixture. Schema version 2.

`kind` is excluded along with the image fields, so a region snip and a quotation of the same
paragraph share a `sourceHash`. How it was grabbed is not a property of the source.

The side panel now marks a snip whose text was already captured, which is the obvious payoff and
catches the easy mistake of snipping the same source twice on a long page.

### "Every snip needs to download / hash the entire page source? Or do a real text grab"

A real text grab, and always was: no fetch, no page-source hash. The text comes from the DOM
already rendered in the tab, scoped to what was selected.

Worth recording *why* the scoped grab is better rather than merely cheaper. A whole-page digest
sounds stronger and is weaker — real pages carry rotating advertisements, relative timestamps,
comment counts, and personalization, so a page-level hash differs on nearly every recapture of a
live site. It would report "changed" constantly and mean nothing. The cost of scoping is that a
change elsewhere on the page is invisible, which is the right trade: the question worth answering
is whether the thing you cited still says what you said it said.

### "Viewport can change for the same page if a horizontal or vertical scroll exists. Or different zoom levels"

Correct, and `tools/page-test.mjs` now proves each case against a real browser rather than
asserting it in prose. Vertical scroll, horizontal scroll, and window size all change which text a
visible-page snip captures, so all three change its `sourceHash` — which is the right answer,
because the capture genuinely differed.

What the same tests establish is that this is a property of the *mode*, not of the tool:

| Mode | `sourceHash` reproduces when… |
|---|---|
| Quotation | you select the same text — survives scrolling and resizing |
| Region | you drag around the same text — survives drag jitter, box size, display scale |
| Visible page | scroll position, window size, and zoom all match |

Prefer a quotation, then a region, for anything meant to be re-checked later. That ordering is now
in the README and the schema doc, because it is the practical advice that falls out of the design.

### "URLs that don't change on click events could also cause different content, same URL"

Already handled, and worth saying why. The hash is computed from what was captured, not from where
it came from, so two captures of a single-page app at different states share a `sourceUrl` and
differ in `sourceHash`. The citation can only name the URL — that is a limitation of citing such a
page at all rather than of this tool — and `cssSelector`, `scrollY`, and `capturedAt` are recorded
to help re-find the state.

---

## 2026-10-05 — Which hash mismatch is an alarm

Bruce: *"Ok so images maintain different hashes. But if the extracted text hash mismatches, that is
alarm trigger?"*

Yes — but the question has two halves that mean different things, and only the second needed a
tool.

**Within one bundle**, `textSha256` must equal the digest of the `.txt` file beside the snip and of
`content.extractedText` in the manifest. There is no innocent reason for those to disagree, so a
mismatch means the bundle was edited or corrupted after it was written. `verify-bundle.mjs` has
always caught this and `selftest.mjs` proves it. Unambiguous alarm.

**Across two captures**, nothing was comparing anything. That is the gap `compare-bundles.mjs`
fills, and the useful part is that which digest moved says what happened:

| Moved | Means | How it is reported |
|---|---|---|
| `imageSha256` only | a box drawn differently, or a different display | re-captured — not a change |
| `sourceHash`, text unchanged | retitled page, byline added, date corrected | changed attribution |
| `textSha256` | the words changed | `TEXT CHANGED`, with a word-level diff, exit 1 |

Records are paired by source URL rather than by citation key, because two bundles captured months
apart have independent key spaces and S0004 in one has nothing to do with S0004 in the other.

The diff is word-level rather than character-level: the question a reader has is *what does it say
now*, and a character diff of changed prose is unreadable. It is bounded — past a few thousand
words the quadratic table costs more than the answer is worth, so very long passages report where
they first diverge instead.

This is also the deferred "re-capture and diff" item from the original plan, and it only became
cheap to build once `sourceHash` existed to separate a re-drag from a real change.
