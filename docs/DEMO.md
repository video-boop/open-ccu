# Demo: six cameras without any hardware

This runs Open CCU against simulated cameras. It's useful for trying the panel, training volunteers, trade-show demos, and regenerating the README screenshots.

## 1. Start the fake devices

Each command runs in its own terminal (or in the background):

```
node tools/mockcam.mjs 8451 "PYXIS 6K"
node tools/mockcam.mjs 8452 "Cinema Camera 6K"
node tools/mockptz.mjs 5691
node tools/mockptz.mjs 5692
node tools/mockred.mjs 9991
node tools/mockcam.mjs 8456 "URSA Broadcast G2"
node tools/mockcolorbox.mjs 8461
```

## 2. Use a separate folder for the demo

Copy the project to another folder so the demo's `cameras.json`, `settings.json` and `luts.json` don't mix with your real show. Then create `cameras.json` there:

```json
[
  { "id": "cam1", "name": "Center",     "host": "127.0.0.1:8451", "type": "rest" },
  { "id": "cam2", "name": "Wide",       "host": "127.0.0.1:8452", "type": "rest" },
  { "id": "cam3", "name": "Pulpit PTZ", "host": "127.0.0.1:5691", "type": "visca" },
  { "id": "cam4", "name": "Choir PTZ",  "host": "127.0.0.1:5692", "type": "visca" },
  { "id": "cam5", "name": "A-Cam",      "host": "127.0.0.1:9991", "type": "red" },
  { "id": "cam6", "name": "Handheld",   "host": "127.0.0.1:8456", "type": "rest" }
]
```

Start it on its own port:

```
PORT=8440 node server.js
```

## 3. Open it in demo mode

Open http://127.0.0.1:8440/?demo. Demo mode feeds each camera's preview with a moving test scene, so the previews, viewing LUTs and multiview all work without capture hardware. Add `&panel=luts` to open the LUT routing panel.

To set up a show state like the README images (tally, recording, shading, LUTs), use the action API from [STREAMDECK.md](STREAMDECK.md), for example:

```
curl -X POST http://127.0.0.1:8440/api/cam/5/rec/start
curl -X PUT -H "Content-Type: application/json" -d '{"status":"Program"}' http://127.0.0.1:8451/control/api/v1/camera/tallyStatus
```

## 4. Regenerate the screenshots

Start Edge or Chrome headless with remote debugging, then run the capture script:

```
msedge --headless=new --remote-debugging-port=9333 --disable-renderer-backgrounding --disable-background-timer-throttling --autoplay-policy=no-user-gesture-required about:blank
node tools/screenshots.mjs 9333 docs/images
```
