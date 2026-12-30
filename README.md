# Open CCU

One control panel for every camera in a live production. Open CCU gives you camera control (CCU), shading, PTZ, tally, video preview and ATEM switching in a browser. It supports Blackmagic cameras, RED DSMC3 cameras (KOMODO, KOMODO-X, V-RAPTOR) and VISCA PTZ cameras (PTZOptics, Sony and most others), with Canon, Panasonic and BirdDog planned.

> Independent open-source project. Not affiliated with or endorsed by Blackmagic Design, RED Digital Cinema, PTZOptics, Canon, Panasonic, Sony or BirdDog. Product names are trademarks of their owners.

![Open CCU controlling six cameras: two Blackmagic, two PTZ, a RED KOMODO-X and an URSA, with tally, live previews and LUTs](docs/images/overview.png)

<sub>Demo mode with six simulated cameras and Bethel Church stills: Cam 1 Wide is live (red), Cam 3 Band/Keys is on preview (green), the RED is recording. See [docs/DEMO.md](docs/DEMO.md).</sub>

## Quick start

```
git clone https://github.com/<you>/open-ccu.git
cd open-ccu
npm install
npm start
```

Open http://127.0.0.1:8420 in Chrome or Edge. You need Node.js 22 or later.

If no cameras are saved yet, Open CCU starts in **virtual demo** mode: six simulated cameras, a virtual ATEM, live iris/gain/colour/tally controls and Bethel Church camera stills as previews. No hardware is required. Add a real camera (or start with `OPEN_CCU_DEMO=0`) to use hardware mode.

1. **Add a camera:** enter its IP (network cameras) or its Bluetooth name (Pocket cameras).
2. **Connect the ATEM** (optional): enter the switcher's IP, then pick each camera's ATEM input on its strip.
3. **Enable video** (optional): allow camera access to see USB-connected cameras and the ATEM webcam output.

To open the panel from a tablet on the same network, start it with `HOST=0.0.0.0`. There's no login yet, so only do this on a network you trust. Requests from other websites open in your browser are always blocked.

## Desktop App (macOS & Windows)

Shaders can run Open CCU as a local desktop app. No terminal window and no cloud deploy: the app starts the same Node server on the show laptop and opens a native window.

```
npm install
npm run desktop
```

The window is 1440×900 by default and resizable. The Control menu has Reload, Copy LAN URL, Open in Browser, Toggle Simulator Mode and Quit. Copy LAN URL puts the laptop's show-network address on the clipboard so an iPad or second operator can open the same panel. If port 8420 is busy, the app picks the next free port.

Build installers (run each command on that OS, or use CI with the matching runner):

```
npm run desktop:mac    # macOS .dmg for Apple Silicon and Intel
npm run desktop:win    # Windows NSIS installer
npm run desktop:dist   # both, when the build machine can produce them
```

`npm start` and `npm run dev` stay the browser/CLI workflow. Desktop camera lists, looks and LUTs are stored in the app's user data folder so a packaged install can save them.

## Features

- **Broadcast-style RCP strip per camera:** tally-lit camera number, LCD readouts with step keys (ISO, shutter, white balance, tint), lit function keys (REC, BARS, AWB, AF), paint knobs by page (black, gamma, white, offset, tone) and an iris lever with master black and master gain. Knobs: drag, scroll, double-click to reset, Shift for fine.
- **Exposure:** ISO, gain and shutter (choices come from the camera), plus iris, focus and zoom when the lens reports them.
- **White balance:** Kelvin and tint.
- **Shading:** lift, gamma, gain and offset (master plus R/G/B), contrast and pivot, saturation, hue, luma mix. Double-click any slider to reset it.
- **Link and match:** press LINK on several cameras to move them together, or copy one camera's shading to the others.
- **Per-setting Sync and Lock:** every knob, the iris lever and the ISO/shutter/WB/tint readouts have two small icons in their corners. Sync (⇄) copies just that one value to the other LINKed cameras. Lock (padlock) makes later changes to that one setting on this camera follow on the LINKed cameras. A camera that is itself LINKed already sends every change. Locks are kept in the browser.
- **Status readouts:** battery, media (card and time left) and colour/matrix status under each strip header, or `n/a` (hover for the reason) where the camera does not report it. Blackmagic network: media from `/media/workingset`, battery/power from `/camera/power` when the model reports it, matrix from saturation/hue. Bluetooth: active card slot. RED: media remaining and applied LUT. PTZ: white balance mode.
- **Remote camera menu:** MENU on the strip opens the camera's own on-screen menu with an arrow pad (VISCA PTZ cameras, Sony CAM_Menu commands; untested on hardware). Blackmagic (REST and Bluetooth) and RED RCP2 have no remote-menu command, so the key is disabled and its tooltip says why. Opening the menu on a camera that is live on program asks first.
- **Scopes view:** the **Scopes** button in the toolbar puts the selected camera's picture and large scopes beside the strips: luma waveform, RGB parade and vectorscope, together or one at a time. Off until you turn it on; remembered in the browser. The strips lay out as before when it is off.
  - **Linked picture and scopes:** point at the picture to see where that spot sits on every scope, with its Y/R/G/B levels. Point at a scope to light up the matching pixels in the picture, or drag a box on it to pick a range (it stays until the next click).
  - **Matching to a reference:** pick a reference camera, or press HOLD FRAME to freeze one. The reference is drawn in green and the current camera in magenta; where they agree the trace turns white.
  - **Graticules:** 0 to 100 IRE on the waveform and parade, 75% colour-bar targets and the skin-tone line (123°) on the vectorscope.
  - **What they measure:** the preview picture, before any LUT in Open CCU, up to ten times a second. Use them to match cameras to each other; they are not a calibrated measurement of the SDI signal. If a camera adds its display LUT to its USB output, the view says so.
- **Strip scopes:** SCOPE on a preview opens a small luma waveform and vectorscope beside that strip, from the same preview picture. Off by default; remembered per camera.
- **Arrange strips:** drag a strip by its header to reorder (or select it and press Alt+←/→). The order is remembered in the browser; camera numbers stay with their cameras.
- **ATEM:** live program and preview including keyers. Tally is sent to the cameras' own tally lights. PVW and PGM per camera, plus CUT and AUTO.
- **Video:** a preview from each camera's USB webcam output, and a large multiview (for example the ATEM's multiview over USB).
- **PTZ strip:** joystick (pan/tilt), spring-loaded zoom rocker, speed, focus near/far, autofocus and one-push, 16 presets with STORE mode, HOME, colour temperature and one-push white balance, standby. Recalling a preset on a camera that is live asks first. Presets 90–99 are blocked (PTZOptics uses them for menu functions).
- **LUTs and looks:**
  - **Display LUT keys** per output (LCD, SDI, HDMI, USB, VF, stream) on Blackmagic network cameras. They follow LINK.
  - **Look library:** save the camera's current settings as a camera preset (SAVE), copy it into Open CCU (→LIB), or import `.cset` files. Then **Apply to linked** to load it on every linked camera. You're asked first, with a warning if a camera is live.
  - **LUT routing (LUTs button):** a **global/master LUT** on a master device (AJA ColorBox, or a HyperDeck's display LUT), plus a **per-camera LUT** applied in the preview or on that camera's own LUT device (for example a ColorBox per input). Previews show the camera LUT with the global LUT stacked on top. A device serves one layer at a time.
  - **Viewing LUTs:** import `.cube` files and pick one per preview. It's drawn in the browser with WebGL2, so it changes only what you see, never the camera output.
- **RED strip:** running timecode, clip length, frame rate, format, codec, shutter, aperture, ND and applied LUT. ISO, white balance, tint and record are controllable, as are camera LUT on/off for SDI 1 and SDI 2. Tally from the ATEM drives the RED tally (tally 1 red for program, tally 2 green for preview).
- **Hardware panels:** Blackmagic ATEM Camera Control Panel / Micro Camera Panel (Open CCU follows the ATEM and drives any camera), SKAARHOJ (Raw Panel), Cyanview and multiviewers (TSL 3.1 tally out), MIDI controllers with learn mode, and gamepads for PTZ. See [docs/PANELS.md](docs/PANELS.md).
- **Stream Deck / Companion:** every action is one HTTP POST (`/api/cam/2/rec/toggle`, `/api/cam/Pulpit/preset/3`), plus `/api/status` for feedback. See [docs/STREAMDECK.md](docs/STREAMDECK.md).
- **Live sync:** changes made on the camera itself show up in the panel.

## Screenshots

| Blackmagic RCP | PTZ (PTZOptics / VISCA) | RED (RCP2) | Paint: gamma page |
|---|---|---|---|
| ![Blackmagic strip](docs/images/strip-blackmagic.png) | ![PTZ strip](docs/images/strip-ptz.png) | ![RED strip](docs/images/strip-red.png) | ![Gamma paint page](docs/images/strip-paint-gamma.png) |

**Scopes view:** shading one camera to match another (green is the reference, magenta the current camera).

![Scopes view with a reference camera overlaid](docs/images/scopes/05-reference-overlay.png)

**LUT routing:** a global/master LUT on an AJA ColorBox, plus per-camera LUTs. Previews show camera LUT → global LUT.

![LUT routing panel](docs/images/lut-routing.png)

![Full panel with LUT routing open](docs/images/overview-luts.png)

## Supported hardware

| Type | Cameras | Status |
|---|---|---|
| Network (REST) | PYXIS 6K/12K, Cinema Camera 6K, URSA Broadcast G2, Studio Camera 4K/6K, Micro Studio Camera 4K G2 | Tested: PYXIS 6K, firmware 10.2 |
| Bluetooth | Pocket Cinema Camera 4K / 6K / 6K G2 / 6K Pro | Built; protocol unit-tested; needs a hardware test |
| Switcher | ATEM (any model on the network or USB) | Tested: ATEM SDI Extreme ISO |
| RED (RCP2) | KOMODO, KOMODO-X, V-RAPTOR, V-RAPTOR XL | Built; tested against the included fake RED camera, needs a hardware test |
| PTZ (VISCA over IP) | PTZOptics and most VISCA cameras (TCP 5678); Sony SRG/BRC (UDP 52381) | Built; tested against the included fake camera, needs a hardware test |
| PTZ (other) | Canon, Panasonic, BirdDog | Planned (see the [spec](docs/SPEC.md)) |

### Camera setup

- **Blackmagic network cameras:** turn on **Web Media Manager** in Blackmagic Camera Setup. The camera serves its own API docs at `http://<camera>/control/documentation.html`.
- **Pocket cameras (Bluetooth):** you need a Bluetooth 4.0+ adapter. Turn Bluetooth on in the camera's setup menu, pair once in Windows Settings > Bluetooth (type the PIN the camera shows), then add the camera by its Bluetooth name.
- **ATEM:** use its IP on your network, or the USB link address shown by ATEM Software Control.

## Project layout

| Path | What it is |
|---|---|
| `server.js` | Web server, camera API proxy, group commands, ATEM routes, live event stream |
| `src/registry.js` | Camera list (saved to `cameras.json`) |
| `src/drivers/rest.js` | Blackmagic network driver (HTTP + websocket) |
| `src/drivers/ble.js` | Blackmagic Bluetooth driver |
| `src/protocol/ccu.js` | Blackmagic Camera Control protocol encoder/decoder |
| `src/drivers/red.js` | RED RCP2 driver (JSON over WebSocket, port 9998) |
| `src/drivers/visca.js` | PTZ driver (VISCA over TCP / Sony VISCA over IP) |
| `src/protocol/visca.js` | VISCA command builder and reply parser |
| `src/atem.js` | ATEM link: tally and switching |
| `src/actions.js` | Button-friendly action API for Stream Deck / Companion |
| `src/surfaces.js` | Hardware panels: ATEM camera-panel follower, SKAARHOJ Raw Panel, TSL 3.1 tally out |
| `src/lutrouting.js`, `src/lutdevices.js` | Global + per-camera LUT routing; AJA ColorBox and HyperDeck LUT devices |
| `src/library.js` | Look library (.cset) and viewing LUTs (.cube), stored in `looks/` and `luts/` |
| `public/lut.js` | .cube parser and WebGL2 LUT renderer for previews |
| `public/` | The panel (plain HTML/CSS/JS, no build step) |
| `desktop/` | Electron shell for the local macOS and Windows app |
| `test/` | Protocol tests (`npm test`) |
| `tools/mockcam.mjs`, `tools/mockptz.mjs`, `tools/mockred.mjs`, `tools/mockcolorbox.mjs` | Fake Blackmagic, PTZ and RED cameras and a fake AJA ColorBox for developing without hardware (also `tools/mockskaarhoj.mjs`, `tools/tsllisten.mjs`) |
| `docs/SPEC.md` | Specification, feature set and roadmap |

## Roadmap

See [docs/SPEC.md](docs/SPEC.md). In short: simple mode and saved scenes, then Stream Deck/Companion, then more PTZ brands (Canon, Panasonic, BirdDog) and NDI preview, then service rundown cues, vMix/OBS and multi-operator roles.

## Contributing

New camera drivers are welcome. Each one implements the small interface described in the spec, and comes with protocol tests and a note of the hardware and firmware it was tested on.

## Credits

The RED driver follows the RCP2 behaviour (handshake, keep-alive, parameter names) of Bitfocus' [companion-module-red-rcp2](https://github.com/bitfocus/companion-module-red-rcp2) (MIT). RED's own RCP2 documents are available from RED under their terms and are not used here.

## License

[GNU AGPL-3.0](LICENSE). Uses [atem-connection](https://github.com/nrkno/sofie-atem-connection) (MIT) and [@stoprocent/noble](https://github.com/stoprocent/noble) (MIT). The desktop app is the same AGPL-3.0-only program, packaged with Electron.

## Developing without hardware

The quickest way to see everything is virtual demo mode: `npm start` with no saved cameras opens six simulated cameras, a virtual ATEM and live previews. See [docs/DEMO.md](docs/DEMO.md). `?demo` still forces simulated video when you already have hardware cameras.


`tools/mockcam.mjs` is a fake Blackmagic network camera (REST and websocket):

```
node tools/mockcam.mjs 8421 "Mock Cam A"
```

Then add a camera with host `127.0.0.1:8421`. Run several on different ports to try linking, copying shading and tally.

`tools/mockptz.mjs` is a fake PTZOptics-style VISCA camera that prints every command it receives:

```
node tools/mockptz.mjs 5679
```

Add it as **PTZ: PTZOptics / VISCA** with host `127.0.0.1:5679`.

`tools/mockred.mjs` is a fake RED camera (RCP2 over WebSocket) with a running timecode:

```
node tools/mockred.mjs 9999
```

Add it as **RED** with host `127.0.0.1:9999`. Real RED cameras use port 9998, so just enter the camera's IP.
