# Tracker bridge

Makes the Animator applet usable with any tracker that speaks OSC, and with any
animation stored as BVH.

The Animator connects to `ws://127.0.0.1:8765` and applies frames shaped
`{ bones: { "<name>": { q: [x,y,z,w], p: [x,y,z] } } }`. This bridge is what
produces that shape.

## Run

```bash
npm run tracker:bridge                     # OSC on udp/9000, WebSocket on :8765
npm run tracker:bridge -- --osc 9100 --ws 8766
npm run tracker:bridge -- --bvh take.bvh --bvh-loop
```

Then in the Animator: set the tracker gateway to `ws://127.0.0.1:8765` and press
Connect. The applet reports "Live - N bones driven" once frames arrive.

## OSC addresses it understands

| address | meaning |
|---|---|
| `/bone/<name>/q` with 4 floats | bone quaternion (x, y, z, w) |
| `/bone/<name>/p` with 3 floats | bone position |
| `/tracking/trackers/<n>/position` with 3 floats | tracker position → bone `tracker<n>` |
| `/tracking/trackers/<n>/rotation` with 3 floats (Euler degrees) | converted to a quaternion |

`--tracker-prefix foot` renames the tracker bones (e.g. `foot1`). Bone names are
matched by the Animator case-insensitively with a `mixamorig:` prefix stripped, so
Mixamo rigs map directly.

## Verify without a tracker

```bash
npm run test:tracker          # codecs: OSC packets and BVH parsing (24 cases)
npm run test:tracker-bridge   # the bridge's own wiring, headless
```

Both run in CI-style checks with no socket peer and no Blender/Unity/Animator open.
