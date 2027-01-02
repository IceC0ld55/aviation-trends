# Aviation Dashboard

A self-hosted website that puts the things a student pilot or aviation enthusiast looks up every day in one place:
decoded weather, forecasts, NOTAMs, airspace and airport data, for any airport in the world.

![METAR tab: decoded report with flight category, wind and runway, clouds](docs/metar.webp)

## What it does

- **Dashboard:** your saved airports with their current weather. Beside each one you see whether it is within your personal
  minimums for wind, gusts, crosswind, visibility and ceiling, now and for the next 6 hours. Every aircraft
  has its own limits, cruise speed and fuel burn, with starting values for common types.
- **Runway conditions:** how wet, icy or snowy the runway is, with the codes explained. For UK airports with a current
  SNOWTAM, and for airports that report it in their METAR (mostly Russia and Central Asia).
- **METAR:** decodes the raw report into flight category, crosswind and headwind for the best runway, cloud layers,
  sun times, QFE, density altitude and carburettor icing risk.
- **Trends:** click a card to see the day as a graph, continued by the TAF as a dotted line. For saved airports the
  past seven days can be laid over it.
- **TAF:** an hour-by-hour table, with TEMPO, PROB and BECMG groups shown in the hours they apply to.
- **Map:** airports, controlled airspace, SIGMETs, FIR outlines, waypoints, helipads, microlight
  airfields and the day and night line.
- **Waypoint:** pick any point on the map for its FIR, the five nearest airports with distance and direction, and the weather.
- **Journey planner:** click airports and points on the map to build a route, with track, wind-corrected heading, distance,
  time and fuel for your airspeed and wind. Beacons and VFR reporting points are shown to plan with.
- **Airports:** runways, frequencies, local time, a runway diagram with taxiways, and suggested VFR circuits.
- **NOTAMs (for UK Airports ONLY):** decoded and sorted by how serious they are.

| Trends | TAF |
|---|---|
| ![Temperature of today and the past week](docs/trend.webp) | ![Hourly forecast table](docs/taf.webp) |
| **Map** | **Airport** |
| ![SIGMETs over Europe](docs/map.webp) | ![Runways, frequencies and wind](docs/airport.webp) |

## Run it

You need [Docker](https://docs.docker.com/get-docker/) with Compose. No accounts or API keys are required.

1. Download the project and start it:

   ```bash
   git clone https://github.com/IceC0ld55/aviation-trends.git
   cd aviation-trends
   docker compose up -d --build
   ```

2. Load the airports, runways and frequencies (needed once):

   ```bash
   docker compose exec api python -m app.importer
   ```

3. Open <http://localhost:8080>.

To show airspace on the map, add the countries you want on the Settings page.

## Future work

- **Radar:** the Radar tab is a placeholder for now. The plan is a live map of nearby aircraft, and a history of past
  traffic, for people who run their own ADS-B receiver.
- **Flight planning:** possible additions to the journey planner are forecast winds, magnetic headings, a printable
  navigation log, and the weather and NOTAMs along a route.

Ideas are welcome: open an [issue](https://github.com/IceC0ld55/aviation-trends/issues).

## For collaborators

Bug reports, ideas and pull requests are all welcome. For a larger change, please open an
[issue](https://github.com/IceC0ld55/aviation-trends/issues) first, so we can agree on the approach.

1. [Fork the repository](https://github.com/IceC0ld55/aviation-trends/fork) on GitHub, then clone your fork:

   ```bash
   git clone https://github.com/YOUR-USERNAME/aviation-trends.git
   cd aviation-trends
   ```

2. Create a branch from `develop`, where new work is collected before it goes into `main`:

   ```bash
   git switch develop
   git switch -c feature/my-change
   ```

3. Start the site as described in [Run it](#run-it) and make your change. The backend (`api/app`, Python with FastAPI)
   reloads by itself when you save. For the frontend (`web/public`, plain JavaScript with no build step), refresh the page.
4. Commit, then push the branch to your fork:

   ```bash
   git push -u origin feature/my-change
   ```

5. Open a pull request into `develop`. Say what changed and how you tested it, with a screenshot if it is visible.

Never commit `.env` or `web/public/config.js`: they are for your own keys, and Git ignores them. Contributions are
released under the project's MIT License.

## Data sources

| Data | Source |
|---|---|
| METAR, TAF, SIGMET | [NOAA Aviation Weather Center](https://aviationweather.gov/data/api/) |
| Airports, runways, frequencies | [OurAirports](https://ourairports.com/data/) |
| Airspace, waypoints, microlight airfields | [openAIP](https://www.openaip.net), CC BY-NC 4.0 |
| Taxiways, built-up areas, map | [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, ODbL |
| FIR outlines | [VAT-Spy Data Project](https://github.com/vatsimnetwork/vatspy-data-project), CC BY-SA 4.0 |
| UK NOTAMs, SNOWTAMs and circuit rules | [NATS AIS](https://nats-uk.ead-it.com/) |
| Place names | [Nominatim](https://nominatim.org), OpenStreetMap contributors, ODbL |
| Weather at a picked point | [Open-Meteo](https://open-meteo.com), CC BY 4.0 |
| Figures of common aircraft | [AOPA](https://www.aopa.org/go-fly/aircraft-and-ownership) and others, listed in [aircraft.json](web/public/aircraft.json) |
| Starting limits | [FAA](https://www.faa.gov/newsroom/safety-briefing/personal-minimums-worksheet) example for pilots with little experience |
| Meaning of the runway condition codes | UK CAA, [CAP 413 supplement](https://caa.co.uk/publication/download/18484) |
| City lights | [Natural Earth](https://www.naturalearthdata.com/) |

The map uses [Leaflet](https://leafletjs.com). Sun times use the [SunCalc](https://github.com/mourner/suncalc) algorithm.

**For learning and planning only, not for navigation.** Always use official sources before a flight.

## Credits

Heavily inspired by [metar-taf.com](https://metar-taf.com/). This is an independent project and is not affiliated with it.

## License

The code is under the [MIT License](LICENSE). The data listed above and Leaflet keep their own licenses.
