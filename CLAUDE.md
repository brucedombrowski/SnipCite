# AI Agent Instructions: SnipCite

A Manifest V3 Chrome extension that captures web content as deterministic, citable bundles
suitable for grounding an LLM. Read `docs/DESIGN.md` before changing architecture and
`docs/MANIFEST-SCHEMA.md` before touching any record field.

## Non-negotiables

**1. No build step. No runtime dependencies. No network calls.**
Vanilla JS ES modules only. The extension must load unpacked from `src/` exactly as committed,
and must work on an airgapped machine. Do not add npm packages, bundlers, transpilers, or
anything that fetches at runtime. `tools/*.mjs` are plain Node with zero dependencies.

**2. Never invent metadata.**
If an author, date, or publisher cannot be extracted, the field stays empty and
`provenance[field]` records that nothing was found. A fabricated citation field is a
hallucination laundered into the ground truth — which is precisely what this tool exists to
prevent. An absent field is information; a guessed one is a defect.

**3. Hashes are load-bearing, not cosmetic.**
`contentHash` must be reproducible: same page content in, same hash out. That means every
value feeding it goes through `lib/canon.js` (sorted keys, normalized line endings, no
insignificant whitespace). Adding a field to the content block changes every hash in every
existing bundle — that requires a `schemaVersion` bump and a note in
`docs/MANIFEST-SCHEMA.md`. Capture-circumstance values (timestamps, DPR, UA) belong in the
capture block and must never leak into `contentHash`.

**4. One implementation, shared by writer and verifier.**
`lib/canon.js`, `lib/hash.js`, `lib/schema.js`, `lib/csv.js`, `lib/citation.js`, and
`lib/corpus.js` are pure and Chrome-free. `tools/verify-bundle.mjs` imports them directly, so
the verifier and the extension cannot drift. Never fork logic between the two. Never reference
`chrome.*`, `document`, or `window` from these files.

**5. Design tokens, never literals.**
All CSS references the vendored Human-Factors-Engineering tokens in `src/vendor/hfe/` —
`var(--bg)`, `var(--text)`, `var(--text-base)`, `var(--border)`. Never hardcode a color, font
family, or font size. Dark theme is the default; `[data-theme="light"]` is the light override.
WCAG 2.1 AA applies to the capture overlay too: its selection border needs 3:1 non-text
contrast and must not rely on color alone.

**6. Minimum permissions.**
`activeTab` + a user gesture is sufficient for both `captureVisibleTab` and script injection.
Do not add host permissions, `<all_urls>`, or `tabs` to make something marginally easier.

## Architecture in one paragraph

A user gesture reaches the **service worker**, which calls `chrome.tabs.captureVisibleTab` and
injects content scripts to extract metadata and text. Cropping happens in an `OffscreenCanvas`
inside the service worker — MV3 supports this natively, so no offscreen document is needed. The
record lands in **IndexedDB**, which is the authoritative queue. The **side panel** owns all
disk writes, because Chrome's File System Access API requires user activation in a real
document to re-grant a lapsed directory permission and a service worker cannot provide one.
Snips taken with the panel closed queue safely and flush when it opens.

## Conventions

- Citation keys are `S` + zero-padded 4-digit sequence: `S0001`. They are stable for the life
  of a collection and are never reused or renumbered.
- Timestamps are ISO 8601 with explicit UTC (`Z`) in `capturedAt`; local time and timezone are
  separate fields.
- Filenames: `S0001__<domain-slug>__<title-slug>.png`. Double underscore separates the parts so
  a slug containing a single underscore stays unambiguous.
- Prefer plain functions over classes. Prefer explicit over clever.
- Match the comment density of the surrounding file: explain *why*, not *what*.

## Before you commit

Run the verifier against the fixture bundle. It must exit 0:

```sh
node tools/verify-bundle.mjs fixtures/sample-bundle
```

If you changed anything that feeds a hash, that command failing is the expected, correct
signal — regenerate the fixture deliberately and say so in the commit message.
