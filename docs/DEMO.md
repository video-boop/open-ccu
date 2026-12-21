# Demo: six cameras without any hardware

Open CCU starts in virtual demo mode when `cameras.json` is missing or empty. `npm start` is enough: the server launches the fake cameras, connects a virtual ATEM, and the panel draws Bethel Church production stills that follow iris, gain, white balance, tint, lift/gamma/gain, saturation and tally.

```
npm start
```

Open http://127.0.0.1:8420. You should see Cam 1 Wide (live), Cam 3 Band/Keys (preview), and the other simulated cameras with their matching Bethel stills. Drag iris, master gain and paint knobs; use PVW / PGM / CUT / AUTO for tally.

| Variable | Effect |
|---|---|
| *(default, no saved cameras)* | Virtual demo |
| `OPEN_CCU_DEMO=1` | Force virtual demo even if `cameras.json` lists cameras |
| `OPEN_CCU_DEMO=0` | Hardware mode: empty panel until you add a camera |
| `?demo` | Simulated video only (existing hardware cameras stay in control) |

Hardware mode is unchanged once a real camera is saved. Virtual cameras are not written to `cameras.json`.

## Manual mocks (optional)

The older workflow still works if you want the fake devices in separate terminals:

```
node tools/mockcam.mjs 8451 "PYXIS 6K"
node tools/mockcam.mjs 8452 "Cinema Camera 6K"
node tools/mockptz.mjs 5691
node tools/mockptz.mjs 5692
node tools/mockred.mjs 9991
node tools/mockcam.mjs 8456 "URSA Broadcast G2"
node tools/mockcolorbox.mjs 8461
```

Then add those hosts yourself, or open `/?demo` for simulated video.

To set a show state from a script, use the action API in [STREAMDECK.md](STREAMDECK.md).

## Regenerating screenshots

Start Edge or Chrome headless with remote debugging, then run the capture script:

```
msedge --headless=new --remote-debugging-port=9333 --disable-renderer-backgrounding --disable-background-timer-throttling --autoplay-policy=no-user-gesture-required about:blank
node tools/screenshots.mjs 9333 docs/images
```
