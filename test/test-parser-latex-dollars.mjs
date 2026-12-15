import assert from "node:assert/strict";
import { renderOrgDocumentToAppHtml } from "../dist/export.js";
import { parseOrgToCanonicalAst } from "../dist/parser.js";
import { printCanonicalAstToOrg } from "../dist/printer.js";
import { renderPresentationToBeamer } from "../dist/presentation.js";

function latexFragments(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) latexFragments(child, out);
    return out;
  }
  if (node.type === "LatexFragment") out.push(node.raw);
  for (const value of Object.values(node)) {
    if (value && typeof value === "object") latexFragments(value, out);
  }
  return out;
}

function fragmentsIn(source) {
  const document = parseOrgToCanonicalAst(source);
  assert.equal(printCanonicalAstToOrg(document), source);
  return latexFragments(document);
}

// Prose prices: the closing sign has a space before it, so neither is math.
const prices = "Pricing drops from $38,000 to $25,000 next year.\n";
assert.deepEqual(fragmentsIn(prices), []);
const rendered = renderOrgDocumentToAppHtml(parseOrgToCanonicalAst(prices));
assert.match(rendered.html, /\$38,000 to \$25,000/);

// A closing sign followed by a letter or digit is not a border either.
assert.deepEqual(fragmentsIn("Costs $5 or $10each.\n"), []);
assert.deepEqual(fragmentsIn("Paid $ 5$ today.\n"), []);
assert.deepEqual(fragmentsIn("Ends with $a,$ here.\n"), []);

// Real inline math still parses.
assert.deepEqual(fragmentsIn("Area is $\\pi r^2$, roughly.\n"), ["$\\pi r^2$"]);
assert.deepEqual(fragmentsIn("Let $x$ be fixed.\n"), ["$x$"]);
assert.deepEqual(fragmentsIn("Display $$a+b$$ math.\n"), ["$$a+b$$"]);

// Beamer keeps prose dollar signs, including inside emphasis, and still
// passes real math through.
const beamer = renderPresentationToBeamer(parseOrgToCanonicalAst(
  "* S\n** Pricing\nFrom $38,000 to $25,000, *now $5 or $10*, area $\\pi r^2$.\n",
)).tex;
assert.ok(beamer.includes("From \\$38,000 to \\$25,000"), beamer);
assert.ok(beamer.includes("\\textbf{now \\$5 or \\$10}"), beamer);
assert.ok(beamer.includes("area $\\pi r^2$."), beamer);

console.log("parser latex dollar tests: ok");
