# Kouzenti fryer: Ramadan sitcom page ("الزيت طاير")

A separate deployment for a subdomain (proposed: ramadan.kouzenti.online). The main page on www.kouzenti.online is not touched.

- `public/` page, pictures, fonts. `server.js` is the main page's order relay with the same prices (199/299/399), plus an order tag.
- Easypanel: new service from this repository, build path `/ramadan` (its own Dockerfile), port 3000, then the subdomain.
- Variables: `SANADOKOM_SECRET` (same store, Kouzenti Maroc; Imad pastes it himself, never commit it), `PAGE_TAG` (default `RAMADAN`).

## Telling the two pages apart
- SANADOKOM: product name is sent as `Friteuse Inox 1.2L [RAMADAN]`, same SKU KZ-FRIT-12; `event_source_url` holds the subdomain; `utm_source` is `page-ramadan` when no ad sent the visitor. Check with one test order which of these SANADOKOM shows.
- Meta (same pixel): `content_name = ramadan-sitcom`. Clarity (same project): tag `page = ramadan-sitcom`.

## Tests
`?qa=1`: order checked but not sent, pixel and Clarity off.

## Editing
The editable source (page.html, img.py, build.py) is kept in the project files, folder friteuse/ramadan-sitcom/src.
The Ramadan countdown uses `RAMADAN = '2027-02-08'` (expected date) and hides itself afterwards; the story lines would then need a new wording.
