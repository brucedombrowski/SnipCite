# SnipCite

A Chrome extension that turns browsing into a citable, machine-verifiable corpus.

Drag a box around anything on a page. SnipCite captures the pixels **and** the text **and**
the provenance — source URL, page title, author, publication date, access timestamp, content
hash, and a formatted MLA / APA / Chicago citation — then writes it all into a self-contained
folder under a parent directory you choose.

Nothing is fetched. The text is read from the DOM already rendered in front of you — the exact
characters the page served, scoped to what you selected — so a snip costs no network request and
is not an OCR guess.

## Why

Two problems, one tool.

**The archive problem.** Repeatable review processes that span many organizations need to
capture *the current state of things*: what a page said, on what date, at what URL. Ad-hoc
screenshots in a Downloads pile don't do that — three months later you have a PNG and no idea
where it came from.

**The grounding problem.** When you hand reference material to an LLM to build a deck, a video
script, or podcast notes, the model can only be as honest as its inputs are verifiable.
SnipCite squeezes hallucination from two directions:

- **Deterministic capture.** The same text from the same page produces the same `sourceHash`,
  whatever size you drew the box or what display you were on. Text comes from the DOM — exact,
  not OCR'd. Nothing is ever inferred or invented; an unknown author stays empty. A bundle is a
  fixed, verifiable input, so it can be committed to a repo and used as a test fixture.
- **Checkable grounding.** Every snip gets a stable key, `S0001`. You tell the model to cite
  only those keys. Then `tools/check-citations.mjs` mechanically confirms every citation in the
  output resolves to a real snip, and reports which snips went unused. A claim with no key is
  visibly ungrounded.

## Install

No build step. Nothing to compile, no dependencies, no network calls at runtime.

1. `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select this repo's `src/` directory
3. Open the side panel (click the toolbar icon), then **Choose folder** to pick the parent
   directory your bundles will live under

## Capture modes

| Mode | Default shortcut | What it captures |
|---|---|---|
| Region | `Ctrl/Cmd+Shift+S` | Drag a box — cropped PNG plus the text of the DOM nodes inside it |
| Visible page | `Ctrl/Cmd+Shift+Y` | The whole visible screen, plus its visible text |
| Quotation | `Ctrl/Cmd+Shift+Q` | Highlighted text verbatim, no image, anchored for re-finding |

Rebind under `chrome://extensions/shortcuts`.

## What you get

```
<parent folder you picked>/
  Acme-Flight-Ops-2026-10/        # one collection = one bundle
    snipcite.json                # descriptor: id, title, schemaVersion, counts, bundleHash
    manifest.json                # every record, full fidelity, canonical JSON
    manifest.csv                 # flat table, RFC 4180, one row per snip
    corpus.md                    # LLM-facing: one keyed block per snip
    corpus.jsonl                 # same, one JSON object per line
    snips/
      S0001__nasa-gov__flight-planning.png
      S0001.json                 # that one snip's record, standalone
      S0001.txt                  # that one snip's extracted text
```

Each snip's PNG, text, and sidecar are written immediately; the manifests and corpus files are
rewritten after each flush. A bundle is always valid and self-describing, even if the browser
dies mid-session.

See `docs/MANIFEST-SCHEMA.md` for every field and `docs/LLM-WORKFLOW.md` for the
prompt-and-verify loop.

## Verifying a bundle

```sh
node tools/verify-bundle.mjs path/to/Acme-Flight-Ops-2026-10
```

Recomputes every hash, validates every record against the schema, and checks that
`manifest.json`, `manifest.csv`, `corpus.md`, `corpus.jsonl`, and the sidecars all agree.
Exits nonzero on any drift. Run it in CI against a committed fixture, or before feeding a
bundle to a model.

```sh
node tools/check-citations.mjs path/to/bundle generated-deck-outline.md
```

Reports hallucinated citations (keys that don't resolve), unused sources, and citation density.

```sh
node tools/compare-bundles.mjs path/to/bundle-may path/to/bundle-october
```

Re-snip your sources later and compare. Which digest moved says what happened:

| Moved | Means | Reported as |
|---|---|---|
| `imageSha256` only | you drew the box differently, or changed display | re-captured — not a change |
| `sourceHash` but not the text | retitled page, byline added, date corrected | changed attribution |
| `textSha256` | **the words changed** | `TEXT CHANGED`, with a word diff, exit 1 |

The last one is the alarm. A source whose text has changed no longer says what your citation says
it said.

The verifier imports the same pure modules the extension writes with — one implementation, so
writer and verifier cannot drift apart.

## Testing

```sh
tools/test.sh
```

No dependencies — everything runs on Node and, where available, the Chrome already installed.
It skips cleanly if there is no Chrome.

| Check | What it covers |
|---|---|
| `lint-extension.mjs` | Manifest paths, every relative import, pure modules staying free of `chrome.*` and the DOM, permissions reconciled in both directions |
| `verify-bundle.mjs` | The committed fixture bundle: hashes, schema, PNG dimensions, derived files regenerated byte-for-byte |
| `selftest.mjs` | Damages a copy of the fixture thirteen ways and asserts the right check fails each time |
| `page-test.mjs` | The content script in headless Chrome — each metadata tier, inline markup, scroll/zoom sensitivity, and extraction checked character-for-character against an independent transcription of the U.S. Constitution |
| `ui-test.mjs` | The side panel and options page running their real module graphs against a real IndexedDB |
| `make-fixture.mjs` | That regenerating the fixture changes nothing, so a format shift cannot pass unnoticed |
| `constitution.test.mjs` | That the vendored NARA transcripts still match the digests the transcription recorded — if not, the oracle is no longer an oracle |

Some things need a person, because Chrome requires one: loading unpacked (Chrome 137 and later
ignore `--load-extension`), a capture (`activeTab` is granted only by a real shortcut, toolbar
click, or context-menu click), and the folder picker. There is also one hardware case no single
machine covers — crop accuracy across two displays of different pixel densities.

`docs/MANUAL-TESTS.md` is the checklist for those, in order, with what to expect at each step.

## Known limits

These are design constraints, documented up front rather than discovered later.

- **`chrome://` pages, the Chrome Web Store, and other extensions' pages cannot be captured.**
  Chrome forbids it. SnipCite says so plainly instead of failing silently.
- **Chrome throttles tab capture to roughly 2 per second.** Rapid snips are queued, not dropped.
- **Cross-origin iframe content is unreadable.** Pixels capture fine; the record notes that the
  region overlapped a frame whose text and metadata were inaccessible.
- **A snip's reproducibility depends on its mode.** A quotation reproduces whenever you select
  the same text, and survives scrolling and resizing. A region survives drag jitter, a different
  box size, and a different display scale, but changes if the new box takes in a whole extra
  line. A visible-page snip depends on scroll position, window size, and zoom — all three change
  what is on screen, so all three change what was captured. Prefer a quotation, then a region,
  for anything you intend to re-check later.
- **`contentHash` is only stable for genuinely static content.** Pages with rotating ads,
  relative timestamps ("3 hours ago"), or personalization hash differently on recapture. That
  is correct behavior — but it means not every page makes a usable test fixture. `sourceHash`
  is the more forgiving of the two and the one to compare when asking whether a source changed.
- **DRM-protected video may capture as black frames.**
- **Folder permission usually needs one re-grant click per browser restart.** Chrome's File
  System Access API is built that way. The panel shows a single **Reconnect folder** button.
- **Disk writes require the side panel to be open.** Snips taken with it closed are held in
  IndexedDB and flush when you open it; the toolbar badge shows the pending count. If you never
  grant a folder at all, SnipCite falls back to `Downloads/SnipCite/<collection>/` with an
  identical layout.

## Design system

All UI styling references the
[Human-Factors-Engineering](https://github.com/brucedombrowski/Human-Factors-Engineering)
design tokens, vendored to `src/vendor/hfe/` because MV3's CSP blocks remote stylesheets.
Refresh them with `tools/sync-hfe.sh`. No colors, fonts, or sizes are hardcoded anywhere.

## License

MIT
