# Hardware panels

Open CCU works with the control panels productions already own. Open the **Panels** button in the header.

| Panel | How it connects | What it does |
|---|---|---|
| **Blackmagic ATEM Camera Control Panel, ATEM Micro Camera Panel**, ATEM Software Control's camera page | Through the ATEM (Open CCU follows the ATEM's camera-control messages) | Shades and drives **any** camera you tick "Follow ATEM panel" on: PYXIS/URSA/Studio over IP, RED, PTZ, Pocket over Bluetooth |
| **SKAARHOJ** (any panel in Raw Panel mode) | Raw Panel ASCII over TCP, port 9923 | Keys, encoders, faders and joysticks run Open CCU actions. Tally, REC and values light up and show on the panel |
| **Cyanview RCP** | TSL 3.1 tally out (UDP) | Tally on the RCP and cameras it controls (Cyanview profile: green = tally 1, red = tally 2) |
| **Multiviewers, UMD, tally systems** | TSL 3.1 tally out (UDP) | Program/preview tally per camera, with camera names |
| **Stream Deck, X-keys, Loupedeck, …** | Bitfocus Companion → Open CCU HTTP actions | See [STREAMDECK.md](STREAMDECK.md) |
| **MIDI controllers** (Behringer X-Touch Mini, Korg nanoKONTROL, Akai…) | Web MIDI in Chrome/Edge | Learn mode: move a knob, click the panel control it should drive |
| **Gamepads and joysticks** (Xbox, PlayStation, USB flight sticks) | Gamepad API in the browser | PTZ: left stick pan/tilt, right stick zoom, A/B/X/Y presets 1–4, LB/RB change camera |

## Blackmagic ATEM camera panels

1. Connect Open CCU to the ATEM (header → ATEM IP).
2. On each camera's strip, set its **ATEM input**.
3. In **Panels**, tick **Follow ATEM panel** for cameras that are *not* controlled by the ATEM over SDI, such as a PYXIS on the network, a RED, a PTZOptics or a Pocket over Bluetooth.
4. Select that camera number on the ATEM Camera Control Panel and shade as usual. Open CCU forwards lift, gamma, gain, offset, contrast, saturation, hue, iris, focus, zoom, ISO, gain, shutter, white balance and tint, color bars and record.

Leave SDI-connected Blackmagic cameras unticked. The ATEM already controls them, and forwarding would apply each change twice.

The burst of values the ATEM sends right after connecting is ignored, so connecting doesn't overwrite your cameras. The panel shows the last few camera-control messages it received.

## SKAARHOJ

1. Put the panel in **Raw Panel** mode (SKAARHOJ's free, documented protocol) so it listens on port 9923.
2. In **Panels → SKAARHOJ**, add the panel's IP. It starts with an example mapping.
3. Press keys on the panel. Their component numbers (`HWC#12=Down`) appear under the mapping, so you can map them.

The mapping is JSON: **component number → action**:

```json
{
  "1": "select/1",            "2": "select/2",
  "10": "cam/sel/pvw",        "11": "cam/sel/pgm",       "12": "atem/cut",
  "13": "cam/sel/rec/toggle",
  "20": "cam/sel/iso/{dir}",  "21": "cam/sel/wb/{dir}",  "22": "cam/sel/black/{dir}",
  "30": "cam/sel/iris/{abs}",
  "55.1": "cam/3/ptz/up",     "55.8": "cam/3/ptz/stop"
}
```

- `select/N` picks the camera that `cam/sel/…` actions apply to (an RCP-style camera select row).
- Any action from [STREAMDECK.md](STREAMDECK.md) works: `cam/2/preset/3`, `cam/sel/lut/sdi/toggle`, `atem/auto`…
- `{dir}` is filled in by encoders (up or down, repeated for fast turns). `{abs}` comes from faders and T-bars (0–100). `{speed}` comes from joysticks.
- Four-way keys use `id.edge`, for example `55.1`.

**Feedback:**
- Camera select keys show tally (red program, green preview), amber when selected, and the camera name.
- PGM/PVW/REC keys light red or green.
- Keys mapped to ISO, white balance or iris show the current value.

To try it without hardware, use SKAARHOJ's free Raw Panel Dummies emulator, or the minimal fake panel in this repo:

```
node tools/mockskaarhoj.mjs 9923 8499
curl -X POST "http://127.0.0.1:8499/press?line=HWC%2320%3DEnc%3A2"
```

## Cyanview, multiviewers and tally systems (TSL 3.1)

Add a **tally target** (`ip:port`). Open CCU sends each camera's tally once a second and on every change, with the camera name as the label.

- **Cyanview RCP:** use the RCP's IP and TSL port, with the **Cyanview** profile. Per Cyanview's docs, tally 1 = green and tally 2 = red, with the display ID matching the camera number.
- **Others:** the **Standard** profile sends red on tally 1 and green on tally 2.
- **Address:** either the camera's number in Open CCU or its ATEM input.

Cyanview can also control the same Blackmagic and PTZ cameras directly. Open CCU shows those changes live, so both can run side by side.

Check the output without hardware:

```
node tools/tsllisten.mjs 4000
```

## MIDI and gamepads

These run in the browser, so they work on the computer the panel is open on (Chrome or Edge).

- **MIDI:** click **ENABLE MIDI**, then **LEARN**. Move a knob, fader or button on the controller, then click a knob, lever, stepper or key in a camera strip.
  - Knobs and faders set the value across the control's range.
  - On ISO, shutter or white balance, turning steps up or down.
  - Buttons press the key they're mapped to.
  - Mappings are saved in this browser.
- **Gamepad:** pick the PTZ camera to drive. Stick speed follows that camera's SPEED slider.

## Status

| Integration | Tested |
|---|---|
| ATEM follower | Message translation and routing unit-tested. Not yet tried with a real ATEM Camera Control Panel |
| SKAARHOJ | Tested against the fake panel: select, encoders, fader, REC, PTZ four-way, and LED and display feedback. Not yet on a real panel. Display text layout to confirm with Raw Panel Dummies |
| TSL 3.1 | Packets unit-tested and received by the listener. Not yet on a Cyanview RCP |
| MIDI / gamepad | Built; not yet tried with hardware |

Planned: a VISCA-over-IP input, so IP PTZ joysticks (PTZOptics, Sony, Marshall…) can drive any camera; TSL 5.0; a native Companion module with feedback.
