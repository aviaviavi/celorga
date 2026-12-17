import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseOrgToCanonicalAst } from "../dist/parser.js";
import { compilePresentation, isPresentationDocument, presentationSpeakerNotes, renderPresentationToBeamer } from "../dist/presentation.js";
import { compileBeamerPdf, summarizeLatexFailure } from "../dist/beamerCompile.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "test", "fixtures", "presentation-beamer.org2");
const source = fs.readFileSync(fixture, "utf8");
const document = parseOrgToCanonicalAst(source, { sourceRanges: true });
const presentation = compilePresentation(document);

assert.equal(isPresentationDocument(document), true);
assert.equal(
  isPresentationDocument(parseOrgToCanonicalAst("#+TITLE: Ordinary note\n* Heading\nBody.\n")),
  false,
);
assert.equal(
  isPresentationDocument(parseOrgToCanonicalAst("* Section\n** Slide\n*** Block\n:PROPERTIES:\n:SLIDE_ENV: block\n:END:\n")),
  true,
);
assert.equal(
  isPresentationDocument(parseOrgToCanonicalAst("#+LATEX_CLASS_OPTIONS: [presentation,aspectratio=169]\n* Slide\n")),
  true,
);
assert.equal(presentation.metadata.title, "Org2 Presentation Compatibility");
assert.equal(presentation.metadata.frameLevel, 2);
assert.equal(presentation.metadata.toc, true);
assert.deepEqual(presentation.metadata.classOptions, ["presentation", "aspectratio=169"]);
assert.equal(presentation.sections.length, 2);
assert.equal(presentation.sections.reduce((count, section) => count + section.slides.length, 0), 3);
assert.deepEqual(presentation.diagnostics, []);

const left = presentation.sections[0].slides[0].elements.find(
  (element) => element.kind === "group" && element.columnWidth === "0.45",
);
assert.ok(left, "expected an indented legacy property drawer to produce a column");
assert.equal(left.environment, "block");

const rendered = renderPresentationToBeamer(document);
assert.ok(rendered.tex.includes("\\documentclass[presentation,aspectratio=169]{beamer}"));
assert.ok(rendered.tex.includes("\\usetheme{Madrid}"));
assert.ok(rendered.tex.includes("\\begin{column}{0.45\\columnwidth}"));
assert.ok(rendered.tex.includes("\\begin{block}<2->{Right}"));
assert.ok(rendered.tex.includes("\\begin{frame}[label={org2:1-columns-and-source},fragile]"));
assert.ok(rendered.tex.includes("\\href{org2-source-line://11}"));
assert.ok(rendered.tex.includes("\\begin{verbatim}\nconst answer = 42;"));
assert.equal(rendered.tex.includes("generated-result.png"), false);
assert.ok(rendered.tex.includes("\\includegraphics[height=0.5\\textwidth]{\\detokenize{diagram.png}}"));
assert.ok(rendered.tex.includes("\\note{Remember this\n\nMention the source ranges.}"));
assert.ok(rendered.tex.includes("\\begin{block}<3->{Native block}"));
// Speaker notes reach a presenter view as plain text, keyed by the slide's source line.
assert.deepEqual(presentationSpeakerNotes(rendered.presentation), [
  { line: 33, title: "Images and notes", notes: "Remember this\n\nMention the source ranges." },
]);
const noted = presentationSpeakerNotes(compilePresentation(parseOrgToCanonicalAst(`#+LATEX_CLASS: beamer
#+OPTIONS: H:2
* Section
** First
Shown on the slide.
*** Notes
:PROPERTIES:
:SLIDE_ROLE: note
:END:
Open with the *customer* story,
then the numbers.

1. Revenue
2. Churn
   - by plan
*** Left
:PROPERTIES:
:SLIDE_COLUMN: 0.5
:END:
**** Aside :B_note:
Skip if short on time.
** No notes here
Body.
`, { sourceRanges: true })));
assert.deepEqual(noted, [
  {
    line: 4,
    title: "First",
    notes: "Open with the customer story, then the numbers.\n\n1. Revenue\n2. Churn\n  • by plan\n\nAside\n\nSkip if short on time.",
  },
]);

assert.ok(rendered.tex.includes("southeast path \\ensuremath{\\searrow} and verify x \\ensuremath{\\geq} 2."));
assert.ok(rendered.tex.includes("\\usepackage{listings}"));
assert.ok(rendered.tex.includes("\\usepackage{xcolor}"));
assert.ok(rendered.tex.includes("literate={↘}{{\\ensuremath{\\searrow}}}1"));
assert.ok(rendered.tex.includes("flow ↘ target"));
assert.ok(rendered.tex.includes("\\pause"));
assert.ok(rendered.tex.includes("\\begin{quote}"));
assert.ok(rendered.tex.includes("\\begin{tabular}{ll}"));
assert.ok(rendered.tex.includes("\\vfill"));

const colorRendered = renderPresentationToBeamer(parseOrgToCanonicalAst(`#+LATEX_CLASS: beamer
* Section
** Status
[[color:fg=white;bg=#b42318][Blocked]]
`));
assert.ok(colorRendered.tex.includes("\\colorbox[HTML]{B42318}{\\textcolor[HTML]{F2F2F7}{Blocked}}"));

const topLevelList = document.children
  .flatMap((node) => node.type === "Headline" ? node.children : [])
  .flatMap((node) => node.type === "Headline" ? node.children : [])
  .find((node) => node.type === "Headline" && node.title[0]?.type === "Text" && node.title[0].value === "Left")
  ?.children.find((node) => node.type === "List");
assert.ok(topLevelList && topLevelList.type === "List");
assert.equal(topLevelList.items.length, 2, "dedenting after a nested list must resume the parent list");
assert.equal(topLevelList.items[0].children.filter((node) => node.type === "List").length, 1);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "org2-presentation-test-"));
try {
  const output = path.join(tmp, "deck.tex");
  const cli = path.join(root, "dist", "cli.js");
  const preview = JSON.parse(execFileSync(
    "node",
    [cli, "export", "beamer", "--file", fixture, "--out", output, "--format", "json"],
    { encoding: "utf8", cwd: root },
  ));
  assert.equal(preview.kind, "export-beamer-tex");
  assert.equal(preview.slideCount, 3);
  assert.equal(preview.slides.length, 3);
  assert.equal(preview.slides[0].title, "Columns and source");
  assert.equal(preview.slides[0].line, 11);
  assert.equal(fs.existsSync(output), false);

  // The text preview lists what would be written, not just one line.
  const textPreview = execFileSync(
    "node",
    [cli, "export", "beamer", "--file", fixture, "--out", output],
    { encoding: "utf8", cwd: root },
  );
  assert.match(textPreview, /^Previewed Beamer TeX: /);
  assert.match(textPreview, /Org2 Presentation Compatibility: 2 sections, 3 slides, 0 warnings/);
  assert.match(textPreview, /    1\. Columns and source \(line 11\)/);
  assert.match(textPreview, /Pass --apply to write the TeX, or --out - to print it\./);
  assert.equal(fs.existsSync(output), false);

  const printed = execFileSync(
    "node",
    [cli, "export", "beamer", "--file", fixture, "--out", "-"],
    { encoding: "utf8", cwd: root },
  );
  assert.equal(printed, rendered.tex);

  execFileSync(
    "node",
    [cli, "export", "beamer", "--file", fixture, "--out", output, "--apply"],
    { encoding: "utf8", cwd: root },
  );
  assert.equal(fs.readFileSync(output, "utf8"), rendered.tex);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const missingEngine = compileBeamerPdf(rendered.tex, {
  sourcePath: fixture,
  engine: "org2-definitely-missing-latex-engine",
});
assert.equal(missingEngine.ok, false);
assert.match(missingEngine.message, /Could not run/);

assert.equal(
  summarizeLatexFailure(
    "/tmp/deck.tex:18\n7: Package inputenc Error: Unicode character ↘ (U+2198)\n(inputenc) not set up for use with LaTeX.",
    "pdflatex",
    1,
  ),
  "pdflatex failed at generated line 187: Unicode character ↘ (U+2198) not set up for use with LaTeX.",
);
assert.equal(
  summarizeLatexFailure(
    "/tmp/deck.tex:54: Package pdftex.def Error: File `diagram.png' not found.",
    "pdflatex",
    1,
  ),
  "pdflatex failed at generated line 54: File `diagram.png' not found.",
);
// A header macro's \errmessage reaches the slide preview with its line
// instead of a bare exit status (the "Invalid screenshot" deck failure).
assert.equal(
  summarizeLatexFailure(
    "./deck.tex:212: Invalid screenshot.\nl.212 \\companyscreen\n\n./deck.tex:212:  ==> Fatal error occurred, no output PDF file produced!",
    "pdflatex",
    1,
  ),
  "pdflatex failed at generated line 212: Invalid screenshot. (while reading: \\companyscreen)",
);

// #+SUBTITLE becomes \subtitle in the preamble.
{
  const subtitled = renderPresentationToBeamer(parseOrgToCanonicalAst(
    "#+TITLE: Roadmap\n#+SUBTITLE: Scarf in /LFX/ 2027\n* Section\n** Slide\nBody.\n",
  ));
  assert.equal(subtitled.presentation.metadata.subtitle, "Scarf in /LFX/ 2027");
  assert.ok(subtitled.tex.includes("\\subtitle{Scarf in \\emph{LFX} 2027}"), subtitled.tex);
  const plain = renderPresentationToBeamer(parseOrgToCanonicalAst("#+TITLE: Roadmap\n* Section\n** Slide\nBody.\n"));
  assert.equal(plain.tex.includes("\\subtitle"), false);
}

// :noexport: and COMMENT headlines are dropped with their subtrees, and a
// section whose body can't be exported gets a diagnostic instead of
// silently disappearing.
{
  const deck = parseOrgToCanonicalAst([
    "#+TITLE: Roadmap",
    "* Kept",
    "** Slide one",
    "Visible.",
    "** Draft slide :noexport:",
    "Hidden draft.",
    "* Appendix :noexport:",
    "** Backup slide",
    "Hidden backup.",
    "* COMMENT Scratch",
    "** Scratch slide",
    "* Summary",
    "Closing thoughts with no slide heading.",
    "* Empty",
    "",
  ].join("\n"), { sourceRanges: true });
  const result = renderPresentationToBeamer(deck);
  const slideTitles = result.presentation.sections.flatMap((section) => section.slides.map((slide) => slide.title[0]?.value));
  assert.deepEqual(slideTitles, ["Slide one"]);
  assert.equal(result.tex.includes("Hidden"), false);
  assert.equal(result.tex.includes("Appendix"), false);
  assert.equal(result.tex.includes("Scratch"), false);
  const dropped = result.diagnostics.find((diagnostic) => diagnostic.code === "section-body-dropped");
  assert.ok(dropped, JSON.stringify(result.diagnostics));
  assert.equal(dropped.severity, "warning");
  assert.equal(dropped.line, 12);
  assert.match(dropped.message, /Section "Summary" has no level-2 slide headlines/);
  const empty = result.diagnostics.find((diagnostic) => diagnostic.code === "empty-section");
  assert.ok(empty);
  assert.match(empty.message, /"Empty"/);

  const customTags = compilePresentation(parseOrgToCanonicalAst(
    "#+EXCLUDE_TAGS: private\n* S\n** Public\n** Secret :private:\n** Plain :noexport:\n",
  ));
  assert.deepEqual(customTags.sections[0].slides.map((slide) => slide.title[0]?.value), ["Public", "Plain"]);
}

// Tables whose cells don't fit on a slide become a full-width tabularx with
// wrapping X columns for long text; short tables keep l columns; :align
// overrides either.
{
  const long = "A long roadmap cell that explains a quarter of work in a full sentence";
  const wide = renderPresentationToBeamer(parseOrgToCanonicalAst(
    `* S\n** Plan\n| Quarter | Work |\n|-+-|\n| Q1 | ${long} |\n`,
  ));
  assert.ok(wide.tex.includes("\\usepackage{tabularx}"));
  assert.ok(
    wide.tex.includes("\\begin{tabularx}{\\linewidth}{l>{\\raggedright\\arraybackslash}X}"),
    "short columns keep natural width; the long column wraps",
  );
  assert.ok(wide.tex.includes("\\end{tabularx}"));

  const aligned = renderPresentationToBeamer(parseOrgToCanonicalAst(
    `* S\n** Plan\n#+ATTR_LATEX: :align l p{6cm}\n| Quarter | Work |\n| Q1 | ${long} |\n`,
  ));
  assert.ok(aligned.tex.includes("\\begin{tabular}{l p{6cm}}"));
  const alignedThenOther = renderPresentationToBeamer(parseOrgToCanonicalAst(
    `* S\n** Plan\n#+ATTR_LATEX: :align |l|p{6cm}| :width 0.8\\linewidth\n| Quarter | Work |\n| Q1 | ${long} |\n`,
  ));
  assert.ok(alignedThenOther.tex.includes("\\begin{tabular}{|l|p{6cm}|}"));

  // A deck header that restyles \tabular keeps plain tabular for wide tables,
  // so its styling still applies (the LFX roadmap deck regression).
  const restyled = renderPresentationToBeamer(parseOrgToCanonicalAst(
    `#+BEAMER_HEADER: \\let\\lftabular\\tabular\n#+BEAMER_HEADER: \\renewcommand{\\tabular}[1]{\\lftabular{ll}}\n* S\n** Plan\n| Quarter | Work |\n|-+-|\n| Q1 | ${long} |\n`,
  ));
  assert.ok(restyled.tex.includes("\\begin{tabular}{ll}"), restyled.tex);
  assert.equal(restyled.tex.includes("\\begin{tabularx}"), false);
  const unrelated = renderPresentationToBeamer(parseOrgToCanonicalAst(
    `#+BEAMER_HEADER: \\let\\lftabular\\tabular\n* S\n** Plan\n| Quarter | Work |\n|-+-|\n| Q1 | ${long} |\n`,
  ));
  assert.ok(unrelated.tex.includes("\\begin{tabularx}"), "saving \\tabular under another name is not a redefinition");
  const afterRestyled = renderPresentationToBeamer(parseOrgToCanonicalAst(
    `* S\n** Plan\n| Quarter | Work |\n|-+-|\n| Q1 | ${long} |\n`,
  ));
  assert.ok(afterRestyled.tex.includes("\\begin{tabularx}"), "the header setting does not leak into the next deck");
}

console.log("presentation beamer tests passed");
