import { readFileSync, writeFileSync } from "fs";
import { Resvg } from "../.tmp-resvg/node_modules/@resvg/resvg-js/index.js";

const svg = readFileSync("cennik/icons/icon.svg", "utf8");
for (const s of [16, 32, 48, 128]) {
  const png = new Resvg(svg, { fitTo: { mode: "width", value: s } }).render().asPng();
  writeFileSync(`cennik/icons/icon${s}.png`, png);
  console.log("icon" + s + ".png");
}
