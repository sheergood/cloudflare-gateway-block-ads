// Builds geo.js, the small map file the dashboard draws its world map from. It only needs to
// be run again to change how the map looks; deploy.sh uploads the geo.js that is committed.
//
//   npm pack d3@7.9.0 world-atlas@2.0.2 topojson-client@3.1.0 i18n-iso-countries@7.14.0
//   (unpack each .tgz into its own folder, then)
//   node dashboard/make-geo.mjs d3/package world-atlas/package topojson-client/package i18n-iso-countries/package > dashboard/geo.js
//
// What it writes, all as fractions of the map's width and height so the page needs no map
// library of its own:
//   land  a grid of dots, one bit each, set where the dot is on land (rows are offset by half
//         a dot like a honeycomb)
//   at    where each country sits: the middle of its largest piece, per two-letter code
// The map is the Natural Earth projection, cut off above 84°N and below 58°S (no Antarctica).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const [d3Dir, atlasDir, topoDir, isoDir] = process.argv.slice(2).map((p) => resolve(p));
if (!isoDir) { console.error("usage: node make-geo.mjs <d3> <world-atlas> <topojson-client> <i18n-iso-countries>"); process.exit(2); }
// Both libraries ship one browser file that fills in "exports" when it finds one.
const library = (file) => { const exports = {}; new Function("exports", "module", readFileSync(file, "utf8"))(exports, { exports }); return exports; };
const d3 = library(d3Dir + "/dist/d3.min.js");
const topo = library(topoDir + "/dist/topojson-client.min.js");
const json = (p) => JSON.parse(readFileSync(p, "utf8"));

const COLS = 150, NORTH = 84, SOUTH = -58, UNITS = 1000;
const projection = d3.geoNaturalEarth1().fitWidth(UNITS, { type: "Sphere" });
const top = projection([0, NORTH])[1], bottom = projection([0, SOUTH])[1];
const step = UNITS / (COLS + 0.5), rows = Math.round((bottom - top) / (step * Math.sqrt(3) / 2));

const coarse = json(atlasDir + "/land-110m.json");
const land = topo.feature(coarse, coarse.objects.land);
const bits = new Uint8Array(Math.ceil(COLS * rows / 8));
let dots = 0;
for (let r = 0; r < rows; r++) for (let c = 0; c < COLS; c++) {
  const x = (c + 0.5 + (r % 2) / 2) * step, y = top + (r + 0.5) / rows * (bottom - top);
  const where = projection.invert([x, y]);
  if (!where) continue;
  const back = projection(where);                    // off the edge of the globe: the round trip misses
  if (Math.hypot(back[0] - x, back[1] - y) > 0.01) continue;
  if (d3.geoContains(land, where)) { bits[(r * COLS + c) >> 3] |= 1 << ((r * COLS + c) & 7); dots++; }
}

const fine = json(atlasDir + "/countries-50m.json");
const alpha2 = new Map(json(isoDir + "/codes.json").map(([a2, , numeric]) => [numeric, a2]));
const at = {};
for (const f of topo.feature(fine, fine.objects.countries).features) {
  const code = alpha2.get(String(f.id).padStart(3, "0"));
  if (!code) continue;
  const pieces = f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates;
  const biggest = pieces.map((p) => ({ type: "Polygon", coordinates: p })).sort((a, b) => d3.geoArea(b) - d3.geoArea(a))[0];
  const [x, y] = projection(d3.geoCentroid(biggest));
  const spot = [Math.round(x), Math.round((y - top) / (bottom - top) * UNITS)];
  if (spot[1] >= 0 && spot[1] <= UNITS) at[code] = spot;      // Antarctica is below the cut
}

const sorted = Object.fromEntries(Object.keys(at).sort().map((k) => [k, at[k]]));
process.stdout.write(`// Made by make-geo.mjs from Natural Earth data (public domain, by way of the world-atlas package). Don't edit by hand.
// ${dots} land dots on a ${COLS} x ${rows} grid, and where ${Object.keys(at).length} countries sit. Positions are thousandths of the map's width and height.
window.GEO = ${JSON.stringify({ cols: COLS, rows, ratio: +(UNITS / (bottom - top)).toFixed(4), land: Buffer.from(bits).toString("base64"), at: sorted })};
`);
