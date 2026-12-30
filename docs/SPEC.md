# Open CCU: specification, feature set and roadmap

Open CCU is one control panel for every camera in a live production. Cinema cameras, studio cameras and PTZ cameras all appear as the same kind of strip, with tally, switching and video preview built in. It's aimed at churches, schools, streamers and small studios. These are places where volunteers run the cameras, and where the camera mix grows one purchase at a time.

---

## 1. Goals

1. **One panel for all cameras.** A volunteer should never need to know which brand a camera is. The same iris, white balance, shading and pan/tilt/zoom controls work everywhere a camera supports them.
2. **Works with what you have.** It runs on any Windows, Mac or Linux PC, and the panel opens in any browser. No cloud, and no special hardware.
3. **Safe for live use.** Nothing changes on air by accident. Every action shows its result. Losing a connection is visible and recovers on its own.
4. **Two levels.** A simple mode with presets and big buttons for volunteers, and a full mode with shading and every setting for a trained operator or engineer.
5. **Open.** MIT-licensed, with an easy driver interface so the community can add cameras.

## 2. Non-goals (for now)

- Replacing the video switcher. Open CCU *drives* ATEM/vMix/OBS. It doesn't mix video itself.
- Recording or streaming video.
- Cloud accounts or remote access over the internet.

---

## 3. Architecture

```
 Browser panel(s)  ──HTTP + Server-Sent Events──▶  Open CCU server (Node.js)
 (desktop, tablet)                                   │
                                                     ├─ Camera drivers ──▶ cameras
                                                     │    rest   (Blackmagic REST + websocket)
                                                     │    ble    (Blackmagic Bluetooth CCU protocol)
                                                     │    visca  (VISCA over IP: PTZOptics, Sony, Marshall, Lumens, AVer, Bolin…)
                                                     │    canon  (Canon XC protocol over HTTP)
                                                     │    aw     (Panasonic AW protocol over HTTP)
                                                     │    birddog(BirdDog REST)
                                                     │    atemccu(Blackmagic CCU over SDI/HDMI through an ATEM)
                                                     │
                                                     ├─ Switcher links ──▶ ATEM (built), vMix, OBS, TriCaster (planned)
                                                     └─ Control surfaces ◀── Stream Deck / Companion, MIDI, gamepad/joystick (planned)
```

### 3.1 The driver interface

Every camera driver implements the same small interface. The panel only ever sees this:

| Member | Meaning |
|---|---|
| `connect()` / `close()` | Start or stop the connection. Drivers reconnect on their own. |
| `request(method, path, body)` | Read or change a setting, addressed by a **canonical path** (below). |
| `state` | Current values keyed by canonical path. |
| `capabilities` | What this camera supports, and the allowed values and ranges. |
| `'change'` event | `{ state }`, `{ connected }`, `{ capabilities }` or `{ error }` deltas. |

**Canonical paths** follow Blackmagic's REST layout because it's the most complete published model. Other drivers translate to and from it:

| Area | Paths |
|---|---|
| Exposure | `/video/iso`, `/video/gain`, `/video/shutter`, `/video/ndFilter`, `/video/autoExposure` |
| Color | `/video/whiteBalance`, `/video/whiteBalanceTint`, `/video/whiteBalance/doAuto` |
| Shading | `/colorCorrection/{lift,gamma,gain,offset,contrast,color,lumaContribution}` |
| Lens | `/lens/iris`, `/lens/focus`, `/lens/zoom`, `/lens/focus/doAutoFocus` |
| **PTZ (new)** | `/ptz/move` `{pan, tilt, zoom}` speeds −1…1, `/ptz/position` `{pan, tilt}` absolute, `/ptz/presets`, `/ptz/presets/{n}/recall`, `/ptz/presets/{n}/store`, `/ptz/home` |
| Status | `/camera/tallyStatus`, `/camera/power`, `/transports/0/record`, `/media/workingset` |

The panel draws only the controls a camera reports in `capabilities`. A PTZOptics strip gets a joystick and presets, a PYXIS strip gets shading, and a Studio Camera gets both.

### 3.2 Server API (built)

| Endpoint | Purpose |
|---|---|
| `GET /api/events` | Server-Sent Events: `list`, `change`, `atem` |
| `GET/POST /api/cameras`, `PATCH/DELETE /api/cameras/:id` | Camera list, name, ATEM input |
| `* /api/cameras/:id/control/<path>` | Send one command to one camera |
| `PUT/POST /api/group/control/<path>` | Send one command to many cameras (ganging) |
| `GET/PUT /api/atem`, `POST /api/atem/{preview,program,cut,auto}` | ATEM link and switching |

---

## 4. Feature set

Status: ✅ built · 🧪 built, not yet tested on hardware · 🔜 next · 📋 planned

### 4.1 Camera control
| Feature | Status |
|---|---|
| Blackmagic network cameras (PYXIS, Cinema Camera 6K, URSA Broadcast G2, Studio Camera 4K/6K, Micro Studio 4K G2) over REST and websocket | ✅ tested on PYXIS 6K, firmware 10.2 |
| Blackmagic Pocket 4K / 6K / 6K G2 / 6K Pro over Bluetooth | 🧪 protocol unit-tested against Blackmagic's example packets |
| Exposure, white balance and tint, auto white balance, color bars, record | ✅ |
| Full shading: lift, gamma, gain, offset (master + RGB), contrast, pivot, saturation, hue, luma mix | ✅ |
| Lens iris, focus and zoom, plus one-push autofocus, when the lens reports them | ✅ |
| Gang cameras and copy shading from one camera to others | ✅ |
| Camera presets: recall, save on camera, copy to a look library, apply a look to linked cameras | 🧪 tested against the fake camera |
| Display LUT on/off per output (LCD, SDI, HDMI, USB, VF, stream) | 🧪 tested against the fake camera |
| ND filter (URSA Broadcast G2, Pocket 6K Pro/G2) | 🧪 |

### 4.2 Switcher and tally
| Feature | Status |
|---|---|
| ATEM link: model, inputs, program and preview, including keyers and DSKs | ✅ tested on ATEM SDI Extreme ISO |
| Tally pushed to cameras (red/green on the camera) and shown on each strip | ✅ |
| Preview, program, CUT and AUTO from the panel | ✅ |
| vMix and OBS tally and switching | 📋 |
| Tally to PTZ cameras with a tally light (VISCA tally command) | 🧪 (command from BirdDog's list; check on PTZOptics) |

### 4.3 Video
| Feature | Status |
|---|---|
| Preview per strip from USB webcam output (PYXIS, Pocket, ATEM webcam out) | 🧪 logic tested; needs a real browser |
| Multiview panel | 🧪 |
| NDI preview (PTZOptics, BirdDog, Canon, Panasonic) through a small NDI-to-browser bridge | 📋 |
| RTSP/SRT preview for PTZ cameras | 📋 |
| Viewing LUTs (.cube) on previews, in the browser (WebGL2) | ✅ tested with a stand-in video feed |
| Waveform, RGB parade and vectorscope from the preview picture, linked to it, with a reference camera overlay | ✅ tested with simulated video; needs real cameras |
| False color and zebra overlays on previews | 📋 |

### 4.4 Operation
| Feature | Status |
|---|---|
| **Simple mode**: big preset buttons, tally, and nothing that can ruin a shot | 🔜 |
| Saved scenes: a look per camera, or the whole room, with one-press recall | 🔜 |
| Service or rundown cues: a list of steps, each recalling presets, PTZ positions and switcher state | 📋 |
| Roles: operator, engineer, viewer; PIN-protected engineer controls | 📋 |
| Several panels open at once, with "who is moving this camera" indicators | 📋 |
| Event log: who changed what, when | 📋 |

### 4.5 Control surfaces
| Feature | Status |
|---|---|
| Stream Deck / Bitfocus Companion: HTTP actions (`/api/cam/{n}/{action}`) and `/api/status` | ✅ tested against fake cameras ([guide](STREAMDECK.md)) |
| Native Companion module with live feedbacks | 📋 |
| Blackmagic ATEM Camera Control Panel / Micro Camera Panel → any camera (ATEM follower) | 🧪 ([PANELS.md](PANELS.md)) |
| SKAARHOJ Raw Panel (keys, encoders, faders, LEDs, displays) | 🧪 tested with fake panel |
| TSL 3.1 tally out (Cyanview, multiviewers, UMD) | 🧪 |
| MIDI controllers (learn mode), gamepad PTZ | 🧪 |
| VISCA-over-IP input for PTZ joysticks | 📋 |

---

## 5. Multi-vendor plan (house of worship focus)

These are the camera families churches use most, in build order. Each becomes a driver behind the same interface.

| # | Family | Typical models | Protocol | Video | Notes |
|---|---|---|---|---|---|
| 1 ✅🧪 | **PTZOptics** | Move SE/4K, Studio Pro, Link 4K, 20X/30X G2/G3 | VISCA over IP (UDP 1259 / TCP 5678), HTTP-CGI `/cgi-bin/ptzctrl.cgi`, `/cgi-bin/param.cgi` | NDI\|HX, RTSP, SRT, HDMI/SDI | Most common in churches. VISCA covers PTZ, presets, focus, exposure, white balance and the tally light. HTTP is a fallback. |
| 2 | **Blackmagic Studio Camera 4K Plus/Pro (G2), 6K Pro, Micro Studio Camera 4K G2** | | Same REST driver as PYXIS. Over SDI, CCU through the ATEM is also possible | SDI/HDMI, USB webcam | The REST driver should work already. Needs testing per model. "Micro Studio 6K" isn't a current model; check the exact name. |
| 3 | **Canon PTZ** | CR-N300, CR-N500, CR-N700, CR-X300 | Canon XC protocol over HTTP; some models add VISCA over IP or Canon's RC-IP protocol (check per model) | NDI\|HX, RTSP, SRT, SDI/HDMI | Strong color control (the N700 has full shading). Auto-tracking on some models. |
| 4 | **Panasonic PTZ** | AW-UE40/50/80/100/150/160 | AW protocol over HTTP (`/cgi-bin/aw_ptz`, `/cgi-bin/aw_cam`) | NDI\|HX, SRT, RTMP, 12G-SDI | Broadcast-grade paint controls. |
| 5 | **Sony PTZ** | SRG-X/XP/A series, BRC-X400 | VISCA over IP (UDP 52381) | SDI/HDMI, NDI\|HX on some | Different VISCA framing from PTZOptics. Same command set, different wrapper. |
| 6 | **BirdDog** | P100, P200, P400, MAKI | BirdDog REST API, plus VISCA | Full NDI | Excellent NDI. REST covers PTZ and paint. |
| 7 | **Generic VISCA** | Marshall, Lumens, AVer, Bolin, HuddleCam, Avonic | VISCA over IP (UDP/TCP); per-brand quirks table | Varies | Covers most of the rest of the market with one driver. |
| 8 ✅🧪 | **RED DSMC3** | KOMODO, KOMODO-X, V-RAPTOR, V-RAPTOR XL | RCP2: JSON over WebSocket, port 9998 | SDI (12G on V-RAPTOR) | Built: record, ISO, WB, tint, SDI LUTs, tally, live timecode and status. Next: frame rate, record format, CDL shading, exposure adjust. |
| 9 | **Blackmagic via ATEM** | Any camera on an HDMI or SDI ATEM with a return path | ATEM camera control (same categories as Bluetooth) | Through ATEM | Lets older Pockets and Micro Studios be shaded with no Bluetooth or network. |

### 5.1 How PTZ fits into the panel
- **PTZ strip section:** an on-screen joystick (pan/tilt), zoom rocker, speed slider, focus near/far, one-push AF, and a grid of preset buttons with thumbnails taken from the preview when a preset is stored.
- **Preset recall with tally safety:** a camera that's on program won't move unless you confirm ("This camera is LIVE. Move anyway?").
- **Preview-then-take:** recall a preset on a camera in preview, then cut. The panel can chain this into one button.
- **Shared look:** white balance and exposure ganging across brands, matched by the canonical paths (Kelvin, iris, gain). Brand-specific paint stays per camera.

### 5.2 Driver checklist (for each new brand)
1. A protocol module with unit tests from published example packets.
2. A capability map: which canonical paths it supports, with ranges.
3. Reconnect and timeout behavior, and a "camera busy" indicator.
4. Testing on at least one real camera, recorded in a hardware compatibility table.
5. Docs: setup steps on the camera (enable IP control, ports, auth).

---

## 6. Roadmap

### Phase 1: Blackmagic core (done)
Network and Bluetooth drivers, shading panel, ganging, USB preview, ATEM tally and switching.

### Phase 2: Show-ready (next)
- Simple mode and saved scenes
- Companion / Stream Deck integration (HTTP actions + feedback variables)
- Test the Bluetooth driver on Pocket 6K and 6K Pro, and confirm the ND command
- Settings export and import; run as a background service; desktop app package

### Phase 3: PTZ
- ✅ VISCA core (PTZOptics over TCP, Sony over UDP), PTZ strip with joystick, zoom rocker, focus, 16 presets, home, white balance, tally; fake PTZ camera for testing
- Preset thumbnails, USB joystick/gamepad, absolute pan/tilt positions
- Canon XC driver, then Panasonic AW, then Sony VISCA and BirdDog
- Tally to PTZ tally lights
- NDI/RTSP preview bridge

### Phase 4: Service workflow
- Rundown cues (Planning Center Services / ProPresenter triggers as optional integrations)
- vMix and OBS links
- Roles, PIN lock, several operators, event log

### Phase 5: Polish
- Exposure tools (false color, waveform)
- Camera matching assistant using preview frames
- Hardware compatibility list and community driver guide

---

## 7. Quality and safety
- **Live safety:** confirm before moving or recording a camera that's on program; ganging and copying always show their targets.
- **Network safety:** the server listens only on localhost by default. Remote panels need `HOST=0.0.0.0`, and later will also need a PIN or login.
- **No surprises:** commands only go to cameras on the list. Paths are checked, and nothing is forwarded to arbitrary hosts.
- **Tests:** a unit test for every protocol encoder and decoder, plus a hardware test log per camera and firmware version.

## 8. Open questions
- Which PTZ brands and models do the first users actually have? This sets the Phase 3 order.
- Is NDI preview worth a native helper, or are USB/SDI capture and RTSP enough?
- Should simple mode be a separate page (`/simple`) for tablets at the back of the room?

---

## 9. LUTs

**Layers:** a **global/master** LUT (one device for the whole show, for example a ColorBox or HyperDeck on the program feed) and a **per-camera** LUT (preview only, or a LUT device in that camera's path). Previews show camera LUT → global LUT. One device serves one layer. Routing is stored in `luts.json`.

### Research notes

| Camera | What's possible | Approach |
|---|---|---|
| Blackmagic PYXIS / Cinema / URSA / Studio (REST) | The REST API turns the display LUT **on or off** per output (`/monitoring/{LCD,MainSDI,FrontUSBC,Stream}/displayLUT`). It doesn't list, choose or upload LUT files. **Camera presets (.cset) can be uploaded and recalled** (`POST /presets`, `PUT /presets/active`). | Per-output LUT on/off keys on the strip. A "look library": save a preset on a camera with the LUT chosen, store the .cset in Open CCU, then push and recall it on any camera. **Built.** Whether a .cset carries the LUT file itself, or only which LUT is selected, still needs testing on hardware. |
| Blackmagic Pocket (Bluetooth) | The protocol has no LUT commands beyond display settings. | Not feasible over Bluetooth. |
| PTZOptics / Sony / most VISCA | No user 3D LUTs. Picture profiles, gamma and color matrix exist on some models. | Map them to "looks" where the camera supports them. |
| Panasonic AW-UE / Canon CR-N700 | Scene files and custom picture settings; some support loading over the network. | Revisit with each driver. |
| **AJA ColorBox** (LUT device) | REST API (`/v2`, AJA's MIT-published OpenAPI spec): upload a .cube to a 3D LUT slot, point the pipeline's `lut3d_1` stage at it, turn it on/off. | **Built** as a global or per-camera LUT device; tested against a fake ColorBox. Slot numbering (0- or 1-based) unverified. |
| **HyperDeck** (LUT device) | HyperDeck REST API: display LUT on/off per monitor output. The Ethernet (port 9993) protocol has no LUT commands. Which LUT is loaded can't be chosen remotely. | **Built** as a master LUT on/off; a chosen .cube can be mirrored in previews. |
| **Any camera: viewing LUT** | Apply a `.cube` LUT to the panel's video preview in the browser (WebGL). It changes only what operators see, not the camera output. | **Built.** A good fit for checking a log signal on a flat-profile camera. |
