# Stream Deck and Bitfocus Companion

Every Open CCU action is one short HTTP **POST**, so any button box that can send a web request can drive the cameras: Bitfocus Companion, the Elgato Stream Deck app (with an HTTP plugin), Loupedeck, X-keys, or a script.

```
POST http://<open-ccu-pc>:8420/api/cam/<camera>/<action>
```

`<camera>` is the camera's **number** in the panel (1, 2, 3… left to right), its **name** (`Pulpit`; URL-encode spaces as `%20`), or `all`.

> If Companion runs on another computer, start Open CCU with `HOST=0.0.0.0` so it listens on the network. There's no login yet, so only do this on a network you trust.

## Actions

| Action | URL ending | Notes |
|---|---|---|
| Record | `rec/toggle`, `rec/start`, `rec/stop` | `all/rec/start` starts every camera that can record |
| Colour bars | `bars/toggle`, `bars/on`, `bars/off` | |
| Auto white balance | `awb` | |
| One-push autofocus | `af` | |
| ISO | `iso/up`, `iso/down` | Steps through the camera's own ISO list |
| Shutter | `shutter/up`, `shutter/down` | |
| White balance | `wb/up`, `wb/down` | 100 K per press, or `?step=200` |
| Tint | `tint/up`, `tint/down` | |
| Iris | `iris/up`, `iris/down`, `iris/40` | Steps of 5 %, or an exact percent |
| Master black | `black/up`, `black/down` | |
| Master gain | `gain/up`, `gain/down` | |
| ATEM preview / program | `pvw`, `pgm` | Uses the ATEM input set on the camera's strip |
| PTZ preset | `preset/3`, `preset/3/store` | Refuses to move a camera that's live on program unless you add `?live=ok` |
| PTZ move | `ptz/up`, `down`, `left`, `right`, `upleft`, `upright`, `downleft`, `downright`, `ptz/stop` | `?speed=0.3` (0.05–1). Use press = move, release = stop |
| PTZ zoom | `zoom/in`, `zoom/out`, `zoom/stop` | `?speed=` as above |
| PTZ home | `home` | Same live check as presets |
| Look (camera preset) | `look/Interview` | Loads a preset already on the camera |
| Display LUT | `lut/sdi/toggle`, `lut/lcd/on`, `lut/hdmi/off` | Outputs: `lcd`, `sdi`, `sdi2` (RED), `hdmi`, `usb`, `vf`, `stream` |

Switcher-wide: `POST /api/atem/cut`, `POST /api/atem/auto`.

**Status for feedback:** `GET /api/status` returns every camera's tally, record state, ISO, shutter, white balance, iris, zoom and look as JSON. `GET /api/cam/2/status` returns one camera.

**Replies:** `200 {"ok":true,…}` when it worked. `404` means no such camera or action, `409` means it was refused (live on program, no ATEM input set), and `501` means this camera can't do that. With `all`, cameras that can't do the action are listed as `skipped`.

## Bitfocus Companion (recommended)

Companion drives Elgato Stream Deck hardware directly. Quit the Elgato Stream Deck app first; only one program can own the deck.

1. In Companion, go to **Connections** and add **Generic: HTTP Requests**. Set the Base URL to `http://127.0.0.1:8420` (or the Open CCU PC's address).
2. Make a button. Under **Press actions**, add the HTTP connection's **POST** action with URL `/api/cam/1/rec/toggle`.
3. **Hold-to-move buttons (PTZ, zoom):** put `ptz/left` under *Press* and `ptz/stop` under *Release*.
4. **Tally colours:** add Companion's **Blackmagic: ATEM** connection too, and use its tally feedbacks (red for program, green for preview) on each camera's button.

### A starter page (15-key Stream Deck)

| | | | | |
|---|---|---|---|---|
| CAM 1 PVW `1/pvw` | CAM 2 PVW `2/pvw` | CAM 3 PVW `3/pvw` | CUT `atem/cut` | AUTO `atem/auto` |
| PTZ ⬆ `3/ptz/up` (release `3/ptz/stop`) | PRESET 1 `3/preset/1` | PRESET 2 `3/preset/2` | PRESET 3 `3/preset/3` | ZOOM + `3/zoom/in` (release `3/zoom/stop`) |
| REC ALL `all/rec/toggle` | ISO + `1/iso/up` | ISO − `1/iso/down` | AWB `1/awb` | ZOOM − `3/zoom/out` (release `3/zoom/stop`) |

## Elgato Stream Deck app

The built-in "Website" action only opens a browser. Install a plugin from the Stream Deck store that sends HTTP **POST** requests, such as BarRaider's *API Ninja*, and point each key at the URLs above.

## Scripts

```
curl -X POST http://127.0.0.1:8420/api/cam/Pulpit/preset/2
curl http://127.0.0.1:8420/api/status
```

## Safety

- Actions only accept **POST**, so a stray link or browser prefetch can't press a button.
- Requests from other websites open in your browser are blocked. Companion and scripts are allowed, because they don't send a browser Origin.
- Moves on a camera that's live on program are refused unless you add `?live=ok`.

## Planned

A native Companion module with live button feedback (REC lamp, ISO and shutter text, tally), with no Generic HTTP setup needed.
