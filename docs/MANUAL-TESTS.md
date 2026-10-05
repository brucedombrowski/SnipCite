# Manual checks

Everything that can be automated is, and `tools/test.sh` runs it: 123 unit tests, 46 content-script
checks and 46 UI checks against a real browser, 13 verifier self-tests, and a byte-for-byte fixture
comparison. What is below is the remainder — the things Chrome requires a human for, plus the
hardware cases no single machine can cover.

Work top to bottom; later steps assume the earlier ones.

---

## Setup

**1. Load unpacked.**
`chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `SnipCite/src`.

*Expect:* the SnipCite icon appears in the toolbar, with no errors on the card.
*If the card shows an error:* it names the file and line. `node tools/lint-extension.mjs` should
have caught anything structural, so an error here is worth reporting back.

**2. Open the panel and choose a folder.**
Click the toolbar icon → the side panel opens → **Choose folder** → pick or create a directory.

*Expect:* the amber Downloads warning disappears and the line reads
`Snips go to <folder>/<collection>`.

---

## Capture

**3. Region snip.** Press `Ctrl/Cmd+Shift+S` on an ordinary article page.

*Expect:* the page dims, the cursor becomes a crosshair, dragging draws a white box with a live
size readout, and the dimming is punched out inside the box. On release: a green toast naming the
snip (`S0001 captured`), and the snip appears in the panel with a thumbnail.
*Check:* the thumbnail shows **exactly** what was inside the box — no dimmed border, no offset.

**4. Escape cancels.** Press the shortcut again, start dragging, press `Esc`.

*Expect:* the overlay disappears, nothing is captured, no toast.
*Also try:* right-click mid-drag, and switching tabs mid-drag. Both should cancel cleanly rather
than leaving the page dimmed.

**5. Scroll is locked during a drag.** Start a drag and spin the scroll wheel.

*Expect:* the page does not move. A selection half-drawn over content that slid out from under it
would capture the wrong thing.

**6. Visible page snip.** `Ctrl/Cmd+Shift+Y`.

*Expect:* the whole visible area, at full resolution, with no overlay artifacts.

**7. Quotation.** Select a paragraph, press `Ctrl/Cmd+Shift+U`.

*Expect:* a snip with no thumbnail (a quotation mark instead), and the selected text verbatim in
the panel when expanded. Try it with no selection: expect *"Select some text first."*

---

## The one hardware case automation cannot reach

**8. Device pixel ratio.** Repeat step 3 on the built-in Retina display, then drag the browser
window onto an external monitor at a different scale factor and repeat it.

*Expect:* both thumbnails match what was dragged.
*If one is offset or cropped,* the scale is being read rather than measured — see
`background/capture.js`. This is the single most likely remaining bug in the project.

---

## Chrome's rules

**9. activeTab gating.** Open a fresh tab, and without using a shortcut, click **Region** in the
side panel.

*Expect:* *"SnipCite has no access to this tab yet. Use a keyboard shortcut or right-click the
page…"* Then use the shortcut on that tab and click the panel button again — it should now work.
Chrome grants access through a shortcut, the toolbar icon, or the context menu, never from a panel
button.

**10. Restricted pages.** Try to snip `chrome://settings`.

*Expect:* *"Chrome does not allow extensions to read or capture this page."* — one clear sentence,
not a silent failure.

**11. Capture throttle.** Press the region shortcut four or five times in quick succession.

*Expect:* every snip arrives, with keys in order and no gaps. Chrome limits screenshots to roughly
two a second, so they queue; none should be dropped.

**12. Permission lapse.** Quit Chrome entirely, reopen it, and take a snip.

*Expect:* the badge shows a pending count. Open the panel: a **Reconnect folder** button appears.
One click re-grants, and the queued snips flush. This re-prompt is Chrome's rule for folder access,
not something SnipCite can avoid.

**13. The queue survives a closed panel.** Close the side panel, take three snips, reopen it.

*Expect:* the badge counted up to 3 while it was closed; on opening, three files appear and the
badge clears. No gaps in the keys.

---

## What lands on disk

**14. Verify the bundle.**

```sh
node tools/verify-bundle.mjs "<folder>/<collection>"
```

*Expect:* exit 0, every check `ok`.
*This is the real test of everything above* — it recomputes every hash, confirms each PNG is the
size the manifest claims, and regenerates every derived file to compare byte for byte.

**15. Spot-check a hash by hand.**

```sh
shasum -a 256 "<folder>/<collection>/snips/S0001__"*.png
```

*Expect:* it matches `image_sha256` for S0001 in `manifest.csv`.

**16. Open `manifest.csv` in Excel or Numbers.**

*Expect:* columns line up, including for any title containing a comma or a quote. If a page title
began with `=`, the cell shows the text rather than evaluating it.

**17. Export a ZIP.** Click **Export ZIP**, then unzip it.

*Expect:* the same layout as the folder, and `node tools/verify-bundle.mjs` on the extracted
directory also exits 0.

---

## Real pages

**18. Metadata across site classes.** Snip one of each and expand the snip in the panel:

| Page | Expect |
|---|---|
| A news article | author and date filled in, from OpenGraph or JSON-LD |
| `ntrs.nasa.gov` or `arxiv.org` | author and date from `citation_*` tags |
| A vendor portal or a plain HTML page | **blank** author and date, with `no author` / `no date` badges |

The third row is the one that matters. A blank field is the correct answer for a page that states
nothing, and a filled-in one would mean something is guessing.

**19. A region over an embedded video or an ad.**

*Expect:* a `frame in region` badge, and a toast noting that part of the region is a cross-origin
frame whose text could not be read. The pixels are captured either way.

**20. Snip the same paragraph twice, with different box sizes.**

*Expect:* the second snip is badged `same text as S00xx`. Their `contentHash` values differ and
their `sourceHash` values match — that is the whole point of the split.

---

## The actual use case

**21. End to end.** Browse 8–10 pages across three different organizations, snipping as you go.
Then:

```sh
node tools/verify-bundle.mjs "<folder>/<collection>"
```

Feed `corpus.md` to a model with the prompt in `docs/LLM-WORKFLOW.md`, save its output, and:

```sh
node tools/check-citations.mjs "<folder>/<collection>" draft.md
```

*Expect:* zero hallucinated citations. If there are any, the model invented a key — which is the
failure this whole project exists to make visible, so it working is the point rather than a
disappointment.
