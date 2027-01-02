# Sketches

Put your hand-drawn pictures in these folders. A file with the right name takes the place of the built-in drawing the
next time the page is loaded. Delete the file to get the built-in drawing back. No code needs to change.

- **File types:** `svg`, `png`, `webp`, `avif`, `jpg` or `gif`.
- **Names:** as in the tables below, for example `weather/rain.png`. Capitals do not matter.
- **Shape:** any size works and nothing is stretched. The shapes in the tables fill their place best.
- **Background:** transparent (`png`, `webp` or `svg`) for `weather` and `icons`.

## weather

| Name | Where | Shape |
|---|---|---|
| `clear`, `partly`, `cloud`, `rain`, `snow`, `storm`, `fog` | TAF table | square, shown at 38 pixels |
| `sunrise`, `sunset` | TAF table | square, 16 pixels |
| `sun`, `moon` | Sun card on the METAR tab | square, 38 pixels |
| `okta` | one cloud in the cloud chart (METAR and TAF) | 5 wide, 3 high |

The page is dark, so use light or coloured lines here. With your own `okta` the clouds no longer take the colour of the
layer; the line and the label still have it.

## icons

Small, so keep them simple. Icons keep their own colours. All are square unless noted.

| Name | Where | Background |
|---|---|---|
| `logo` | top left | dark |
| `favicon` | browser tab, on every page | |
| `search`, `settings` | toolbar | dark |
| `star`, `starred` | save button next to an airport's name, empty and saved | dark |
| `runway` | button for the runway diagram (11 wide, 6 high) | dark |
| `airspace`, `sigmet`, `fir`, `daynight`, `point`, `journey` | buttons on the map | white, blue when switched on |
| `special`, `waypoints` | squares below the airspace button | coloured |
| `helipad`, `microlight` | small airfields on the map, 20 pixels | map |
| `parachute`, `glider`, `kite` | special areas on the map | coloured |

## pictures

Larger pictures at the top of pages that are still nearly empty: `radar`, `history`, `dashboard`.
