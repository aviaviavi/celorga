import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { celorgaUrlForTarget, celorgaUrlTarget } from "../dist/celorgaUrl.js";
import { renderOrgDocumentToAppHtml } from "../dist/export.js";
import { parseOrgToCanonicalAst } from "../dist/parser.js";

// The Mac and iOS apps parse the same fixture, so all three agree on what a
// celorga:// URL opens.
const fixture = JSON.parse(readFileSync(resolve("test/fixtures/celorga-urls.json"), "utf8"));
for (const { url, target } of fixture.parse) {
  assert.equal(celorgaUrlTarget(url), target, url);
}
for (const { target, url } of fixture.format) {
  assert.equal(celorgaUrlForTarget(target), url, target);
  if (url) assert.equal(celorgaUrlTarget(url), target.startsWith("org2-chat:") ? target.toLowerCase() : target, `round trip ${target}`);
}

// Inside Celorga, a celorga:// link to a chat or ID opens in place; a file URL
// is corpus-relative, so it goes to the app's URL handler unchanged.
const html = renderOrgDocumentToAppHtml(parseOrgToCanonicalAst([
  "[[celorga://thread/C16F31B8-DE3C-49DF-A011-DC2BC623E21E][Axoniq export]]",
  "[[celorga://id/render-target][Target]]",
  "[[celorga://file/notes/recipes.org?line=4][Recipes]]",
  "",
].join("\n"))).html;
assert.match(html, /href="org2-workspace:\/\/open-thread\?id=c16f31b8-de3c-49df-a011-dc2bc623e21e"/);
assert.match(html, /href="org2-workspace:\/\/open-link\?target=id%3Arender-target"/);
assert.match(html, /href="celorga:\/\/file\/notes\/recipes\.org\?line=4"/);

console.log("celorga:// URLs parse, format, and render to app links");
