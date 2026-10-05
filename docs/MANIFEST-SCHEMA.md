# Record schema, version 1

Every record in `manifest.json` has this shape. The sidecar `snips/S0001.json` beside each snip is
the same object on its own.

The single most important thing on this page is **which block a field lives in**, because that is
what decides whether it is covered by `contentHash` — and `contentHash` reproducing is the claim
the whole tool rests on.

---

## The four blocks

| Block | Covered by `contentHash` | Covered by `recordHash` | Reproduces across captures |
|---|---|---|---|
| `content` | yes | yes | **yes** — same page, same bytes |
| `capture` | no | yes | no — timestamps, DPR, user agent |
| `citations` | no | yes | no — MLA embeds the access date |
| `user` | no | yes | no — notes are edited after the fact |

`citations` sits outside `content` for one specific reason: an MLA entry ends with
`Accessed 4 Oct. 2026.` If the rendered citation were hashed into the content block, capturing the
same unchanged page tomorrow would produce a different hash, nothing would ever reproduce, and the
central claim of SnipCite would be untestable. The same reasoning keeps `accessed` out of
`content.csl`.

---

## `content` — facts about the page

| Field | Type | Notes |
|---|---|---|
| `kind` | `"region" \| "viewport" \| "quote"` | How it was captured |
| `sourceUrl` | string | The address actually visited, query string and all |
| `canonicalUrl` | string | `link[rel=canonical]`, resolved to absolute. `""` if absent |
| `domain` | string | `location.hostname` |
| `pageTitle` | string | |
| `siteName` | string | |
| `publisher` | string | |
| `authors` | CSL name[] | `{family, given}` or `{literal}`. `[]` when none was found |
| `publishedDate` | string | ISO 8601, as precise as the source: `2026`, `2026-08`, `2026-03-11` |
| `modifiedDate` | string | Same format |
| `language` | string | |
| `extractedText` | string | DOM text, LF line endings, NFC, no trailing whitespace |
| `textSha256` | hex | Over `extractedText`. The `.txt` file is this string plus one newline |
| `imageSha256` | hex | `""` for a quotation |
| `imageWidth` | number | `0` for a quotation |
| `imageHeight` | number | `0` for a quotation |
| `csl` | object | CSL-JSON `webpage`. No `accessed` — see above |
| `provenance` | object | Per field, which tier supplied it |

**Nothing in this block is ever invented.** A field no extraction tier could supply is `""` or
`[]`, and `provenance` records `none`. An absent field is information; a guessed one is a
hallucination laundered into the ground truth.

### `provenance` tiers, strongest first

`jsonld` · `highwire` · `dublincore` · `opengraph` · `twitter` · `dom` · `url` · `user` · `none`

`provenance` **is** inside the content block. It is reproducible from the same page, and a change
to the extraction ladder is a real change in what was captured — one that should invalidate the
hash loudly rather than slip through.

---

## `capture` — facts about the act of capturing

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | |
| `capturedAt` | ISO 8601 UTC | Always ends in `Z` |
| `capturedAtLocal` | ISO 8601 | Local wall clock with its offset |
| `timezone` | IANA name | |
| `devicePixelRatio` | number | Recorded, but **not** what the crop was scaled by — see `background/capture.js` |
| `viewportWidth`, `viewportHeight` | number | CSS pixels |
| `zoom` | number | `visualViewport.scale` |
| `region` | object \| null | Page coordinates, so it still means something after a scroll |
| `scrollX`, `scrollY` | number | |
| `cssSelector` | string | Best-effort anchor for re-finding the spot |
| `iframeOverlap` | boolean | The region touched a cross-origin frame whose text was unreadable |
| `extensionVersion` | string | |
| `userAgent` | string | |

---

## `citations`, `user`, `files`, and the hashes

```jsonc
"citations": { "mla9": "…", "apa7": "…", "chicagoNB": "…", "accessed": "2026-10-04" },
"user":      { "note": "", "tags": [], "planStepId": null },
"files":     { "image": "snips/S0001__nasa-gov__title.png", "text": "snips/S0001.txt",
               "sidecar": "snips/S0001.json" },
"contentHash": "…64 hex…",
"recordHash":  "…64 hex…"
```

`files.image` is `null` for a quotation. `user.planStepId` is reserved for capture plans and is
always `null` in this version — reserved now so adding them later needs no migration.

- **`contentHash`** — SHA-256 over canonical JSON of the `content` block.
- **`recordHash`** — SHA-256 over the whole record with `recordHash` itself removed. Expected to
  move when a note is edited; `contentHash` is not.
- **`bundleHash`** in `snipcite.json` — SHA-256 over the ordered list of `recordHash` values.

---

## Canonical JSON

Every hash is computed over the output of `src/lib/canon.js`, so its rules are part of the on-disk
format:

1. Object keys sorted by UTF-16 code unit.
2. No insignificant whitespace.
3. `undefined` keys dropped; `null` preserved.
4. Line endings inside strings normalized to LF.
5. Strings Unicode NFC-normalized.
6. Non-finite numbers throw rather than becoming `null`.

Changing any of these, or adding a field to the `content` block, invalidates every existing bundle.
That requires a `schemaVersion` bump, a note here, and a deliberate regeneration of
`fixtures/sample-bundle` — which CI will demand anyway, since it checks that regenerating the
fixture changes nothing.
