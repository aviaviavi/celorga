import assert from "node:assert/strict";
import { parseOrgToCanonicalAst } from "../dist/parser.js";
import { renderPublishedDocumentToOdp } from "../dist/publishedDocumentOdf.js";

function storedZipEntries(bytes) {
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    entries.set(bytes.subarray(nameStart, nameStart + nameLength).toString("utf8"), bytes.subarray(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return entries;
}

// A 4x2 PNG: the image frame keeps its 2:1 aspect ratio.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAEUlEQVR42mNk+M9QzwAEjDAGACCDAv8cI7IoAAAAAElFTkSuQmCC",
  "base64",
);
const source = `#+TITLE: Roadmap
#+SUBTITLE: Scarf in LFX
* Summary
** The short version
Data in January, Insights in February.

| Phase | What it delivers |
|-------+------------------|
| 0. Foundations | Package-to-project mapping, Scarf data in the CDP, product specs, and the usage-analytics policy |

#+begin_quote
*Earliest useful version.* The full Adoption tab in February.
#+end_quote
** A chart
[[data:image/png;base64,${png.toString("base64")}]]
`;

const odp = renderPublishedDocumentToOdp(parseOrgToCanonicalAst(source), "Roadmap");
const content = storedZipEntries(odp.bytes).get("content.xml").toString("utf8");
const pages = content.split("<draw:page ").slice(1);
assert.equal(pages.length, 3, "title page and two slides");
assert.match(pages[0], /Scarf in LFX/, "the title page shows #+SUBTITLE");

// The table is its own frame on the page, not inside the text box, and its
// columns are sized to their content.
const summary = pages[1];
const textBoxes = [...summary.matchAll(/<draw:text-box>([\s\S]*?)<\/draw:text-box>/g)].map((match) => match[1]);
assert.ok(textBoxes.every((box) => !box.includes("<table:table")), "no table inside a text box");
assert.match(summary, /<draw:frame draw:style-name="BodyFrame" draw:name="Table 1\.1"[^>]*><table:table /);
const widths = [...content.matchAll(/style:column-width="([\d.]+)cm"/g)].map((match) => Number(match[1]));
assert.equal(widths.length, 2);
assert.ok(widths[1] > widths[0] * 3, `the long column is wider: ${widths}`);
assert.ok(Math.abs(widths[0] + widths[1] - 25.6) < 0.05);
assert.match(summary, /text:style-name="TableHeaderText">Phase</);

// Quote text renders its markup instead of literal *bold* markers.
assert.doesNotMatch(summary, /\*Earliest useful version\.\*/);
assert.match(summary, /<text:span text:style-name="Bold">Earliest useful version\.<\/text:span>/);

// The image is a frame on the page, centered, with its aspect ratio.
const chart = pages[2];
const imageFrame = /<draw:frame draw:style-name="Image"[^>]*svg:width="([\d.]+)cm" svg:height="([\d.]+)cm"><draw:image /.exec(chart);
assert.ok(imageFrame, chart);
assert.ok(Math.abs(Number(imageFrame[1]) / Number(imageFrame[2]) - 2) < 0.02, "keeps the 2:1 aspect ratio");
assert.ok([...chart.matchAll(/<draw:text-box>([\s\S]*?)<\/draw:text-box>/g)].every((match) => !match[1].includes("draw:image")));

console.log("ODP slide layout tests passed");
