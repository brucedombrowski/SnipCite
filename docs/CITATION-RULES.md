# Citation rules

`src/lib/citation.js` renders three styles from a CSL-JSON `webpage` object. It is hand-written
rather than delegated to a CSL engine, because the project takes no runtime dependencies and has
to work airgapped. The scope is deliberately one CSL type — a browser extension never captures
anything else.

## Two project-wide decisions

**Output is plain text.** No markdown, no HTML, no italics. Style guides italicize container
titles, but these strings land in CSV cells, JSON fields, and a corpus that
`tools/check-citations.mjs` scans. Stray asterisks corrupt all three. Typography is the renderer's
problem, not the data's.

**Nothing absent is filled in.** An MLA entry with no author legitimately begins with its title.
A page with no date gets `n.d.` in APA and an access date in Chicago. No placeholder, no "Anon.",
no guess from the domain name.

---

## MLA 9

```
Author. "Page Title." Site Name, Publisher, Date, URL. Accessed 4 Oct. 2026.
```

- **Authors** — one inverted (`Dombrowski, Bruce`); two joined with `and`, only the first inverted;
  three or more become `Dombrowski, Bruce, et al`.
- **Months** — abbreviated when longer than four letters, so `Jan.` `Feb.` `Mar.` `Apr.` `May`
  `June` `July` `Aug.` `Sept.` `Oct.` `Nov.` `Dec.` Note `Sept.`, not `Sep.`
- **URL** — the scheme is dropped, per MLA 9.
- **Access date** — always included. For a provenance tool it is the single most valuable element
  in the entry.
- **Redundant container** — when the only author is an organization whose name matches the site
  name, the site name is dropped. `NASA. "Open Source Policy." NASA, 2026` loses the second `NASA`.
- **Redundant publisher** — dropped when it equals the site name or the author.

## APA 7

```
Author, A. A. (2026, March 11). Page title. Site Name. URL
```

- **Authors** — given names reduced to initials, every author inverted. Two are joined with `&`;
  three to twenty are listed in full with `&` before the last; past twenty, the first nineteen
  then `...` then the final author.
- **No author** — the title moves into the author position, ahead of the date.
- **No date** — `(n.d.)`.
- **Retrieval date** — included *only* when there is no publication date, which is APA's actual
  rule. The capture timestamp is always available as `capturedAt` regardless.
- **Redundant site name** — dropped when it equals the author.

**One deliberate departure.** APA wants sentence case for titles. SnipCite keeps the page's own
capitalization, because mechanically lowercasing a title mangles `NASA`, `ISS`, `PIRN`, and every
other acronym this tool is pointed at. Preserving the source is the lesser error, and it is
consistent with never altering captured content.

## Chicago 17, notes-bibliography

```
Author. "Page Title." Site Name. March 11, 2026. URL.
```

- **Authors** — the first inverted, the rest natural. Up to ten are listed in full with `and`
  before the last. Past ten, the first seven then `et al` — and `et al` *replaces* the conjunction
  rather than following it.
- **Access date** — included only when the source carries no publication or revision date, which
  is Chicago's rule.
- **Redundant container and publisher** — dropped on the same basis as MLA.

---

## Shared mechanics

**Partial dates stay partial.** `src/lib/dates.js` parses to CSL `date-parts`, which may hold a
year, a year and month, or all three. A page that says only `2026` says only `2026`; padding it to
January 1st would invent precision. An impossible date degrades rather than throws — `2026-02-30`
becomes `2026-02`, and `2026-13-01` becomes `2026`.

**Unparseable dates return null.** `3 hours ago`, `last Tuesday`, and `n.d.` all yield no date,
and the field stays empty.

**Numeric dates are read US-first.** `3/11/2026` is March 11th. `25/03/2026` is unambiguous — 25
cannot be a month — and is read correctly as 25 March.

**Titles never nest quotes.** A page title like `Interface Control, Revision C — "As Flown"` would
otherwise render as `"Interface Control, Revision C — "As Flown"."`, leaving the reader unable to
see where the title ends. Inner double quotes drop to single quotes in MLA and Chicago. The
captured `pageTitle` keeps its original punctuation; only the rendered citation is adjusted.

**Terminal punctuation is not doubled.** A title ending in `?` or `!` keeps its own mark and gets
no period. An author name ending in a period does not get a second one.

**Single-word names become corporate names.** `NASA` is an organization, not a surname, so it is
stored as a CSL `literal` and never inverted.

---

## Worked examples

All from `fixtures/sample-bundle`, which CI verifies on every push.

**Personal author, full date**
> Rivera, Dana. "Flight Planning Integration Panel." Example Space Agency, 11 Mar. 2026, example-space-agency.test/ops/flight-planning. Accessed 4 Oct. 2026.
>
> Rivera, D. (2026, March 11). Flight Planning Integration Panel. Example Space Agency. https://example-space-agency.test/ops/flight-planning
>
> Rivera, Dana. "Flight Planning Integration Panel." Example Space Agency. March 11, 2026. https://example-space-agency.test/ops/flight-planning.

**No author, month-only date, quotes inside the title**
> "Interface Control, Revision C — 'As Flown'." Example Vendor Portal, Example Vendor Corporation, Aug. 2026, portal.example-vendor.test/docs/interface-control. Accessed 4 Oct. 2026.
>
> Interface Control, Revision C — "As Flown". (2026, August). Example Vendor Portal. https://portal.example-vendor.test/docs/interface-control
>
> "Interface Control, Revision C — 'As Flown'." Example Vendor Portal. Example Vendor Corporation. August 2026. https://portal.example-vendor.test/docs/interface-control.

**Corporate author matching the site name**
> Example Standards Office. "Open Source Software Release Policy." 19 Nov. 2025, standards.example-agency.test/policy/open-source. Accessed 4 Oct. 2026.
>
> Example Standards Office. (2025, November 19). Open Source Software Release Policy. https://standards.example-agency.test/policy/open-source
>
> Example Standards Office. "Open Source Software Release Policy." November 19, 2025. https://standards.example-agency.test/policy/open-source.
