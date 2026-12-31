# Aviation dashboard

A self-hosted website that puts the things a student pilot or aviation enthusiast looks up every day in one place:
decoded weather, forecasts, NOTAMs, airspace and airport data, for any airport in the world.

![METAR tab: decoded report with flight category, wind and runway, clouds](docs/metar.webp)

## What it does

- **METAR:** decodes the raw report into flight category, crosswind and headwind for the best runway, cloud layers,
  sun times, QFE, density altitude and carburettor icing risk.
- **Trends:** click a card to see the day as a graph, continued by the TAF as a dotted line. For saved airports the
  past seven days can be laid over it.
- **TAF:** an hour-by-hour table, with TEMPO, PROB and BECMG groups shown in the hours they apply to.
- **Map:** airports, controlled airspace, SIGMETs, FIR outlines, waypoints and the day and night line.
- **Airports:** runways, frequencies, local time, a runway diagram with taxiways, and suggested VFR circuits.
- **NOTAMs:** decoded and sorted by how serious they are, for UK aerodromes.

| Trends | TAF |
|---|---|
| ![Temperature of today and the past week](docs/trend.webp) | ![Hourly forecast table](docs/taf.webp) |
| **Map** | **Airport** |
| ![SIGMETs over Europe](docs/map.webp) | ![Runways, frequencies and wind](docs/airport.webp) |

## Run it

You need Docker with Compose. No accounts or API keys are required.

```bash
git clone https://github.com/IceC0ld55/aviation-trends.git
cd aviation-trends
docker compose up -d --build
docker compose exec api python -m app.importer         # airports, runways and frequencies
docker compose exec api python -m app.airspace gb de   # optional: airspace, by country code
```

Then open <http://localhost:8080>. For a lighter background map, copy `web/public/config.example.js` to
`web/public/config.js` and add a CARTO key.

## How it works

```
browser ── nginx ──┬── static files      web/public   plain JavaScript, no framework or build step
                   └── /api ── FastAPI   api/app      one module per subject
                                 ├── SQLite           airports, airspace, stored weather
                                 └── free data services
```

- **Own decoders.** METARs and TAFs are parsed from the raw text in `metar.py` and `taf.py`, which keeps the exact
  visibility and the change groups.
- **Fast pages, current weather.** Reports are downloaded in advance every three hours (`prefetch.py`). A page shows the
  stored report at once and swaps in the newest a moment later. If a service is down, the stored report stays, with its
  time (`wxstore.py`).
- **Runway geometry.** Taxiways from OpenStreetMap are projected onto each runway to find its exits, and circuits are
  shaped to avoid built-up areas (`taxiways.py`, `circuit.py`).

## Branches

| Branch | For |
|---|---|
| `main` | the finished version |
| `develop` | work that goes into the next version |
| `feature/...` | one larger change each, merged into `develop` when it is done |

## Data sources

| Data | Source |
|---|---|
| METAR, TAF, SIGMET | [NOAA Aviation Weather Center](https://aviationweather.gov/data/api/) |
| Airports, runways, frequencies | [OurAirports](https://ourairports.com/data/) |
| Airspace, waypoints | [openAIP](https://www.openaip.net), CC BY-NC 4.0 |
| Taxiways, built-up areas, map | [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, ODbL |
| FIR outlines | [VAT-Spy Data Project](https://github.com/vatsimnetwork/vatspy-data-project), CC BY-SA 4.0 |
| UK NOTAMs and circuit rules | [NATS AIS](https://nats-uk.ead-it.com/) |
| City lights | [Natural Earth](https://www.naturalearthdata.com/) |

The map uses [Leaflet](https://leafletjs.com). Sun times use the [SunCalc](https://github.com/mourner/suncalc) algorithm.

**For learning and planning only, not for navigation.** Always use official sources before a flight.

## License

The code is under the [MIT License](LICENSE). The data listed above and Leaflet keep their own licenses.
