# Kouzenti — landing Friteuse Inox

Static landing page (`public/`) served by a tiny Node server (`server.js`, no dependencies) that relays orders to Sanadokom.

## Environment variables (Easypanel)
| Variable | Value |
|---|---|
| `SANADOKOM_SECRET` | Webhook Secret of store **Kouzenti Maroc** (Sanadokom → Intégrations → Webhooks Landing Pages). Never commit it. |
| `SANADOKOM_URL` | optional, default `https://app.rovanx.com/api/webhooks/orders` |
| `PRODUCT_SKU` | optional, default `KZ-FRIT-12` |
| `PORT` | optional, default `3000` |
| `ADMIN_PASSWORD` | password of `/admin` (set it in Easypanel only). Empty = admin closed. |
| `DATA_DIR` | optional, default `/data` (mount a **volume** there, or the order log is lost on redeploy) |

## Endpoints
- `GET /` landing page
- `POST /api/orders` → validates, sets the price server-side (1=199, 2=299, 3=399), forwards to Sanadokom
- `GET /api/health` → `{ ok, sanadokomConfigured }`
- `GET /admin` → admin space (password): visitors, orders, conversion, offers, cities, ads, failed sends, order list. Data kept 120 days in `DATA_DIR`.

## QA
Open the page with `?qa=1`: the order is validated but NOT sent to Sanadokom and the Pixel stays off.

## Pixel
Set `PIXEL_ID` in `public/index.html` (CONFIG). The browser Lead uses the same `event_id` sent to Sanadokom (dedup with CAPI).

## Microsoft Clarity
Set `CLARITY_ID` in `public/index.html` (CONFIG); empty = off. It is also off with `?qa=1`. The order form is masked (`data-clarity-mask`), so names, phones and addresses are not recorded. Events: `form_start`, `whatsapp_click`, `order_ok`.
