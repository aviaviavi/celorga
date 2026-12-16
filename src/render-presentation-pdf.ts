#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { compileBeamerPdf } from "./beamerCompile.js";
import { parseNonNegativeIntegerArgument } from "./cliArguments.js";
import { parseOrgToCanonicalAst } from "./parser.js";
import { presentationSpeakerNotes, renderPresentationToBeamer } from "./presentation.js";
import { readStdinText } from "./stdin.js";

function usage(exitCode = 2): never {
  const command = path.basename(process.argv[1] ?? "render-presentation-pdf");
  console.error(
    `Usage: ${command} --source-path PATH [--source-line-offset N] [--latex-engine COMMAND] [--passes N] [--notes-output FILE]`,
  );
  process.exit(exitCode);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let sourcePath: string | undefined;
  let latexEngine: string | undefined;
  let passes = 1;
  let sourceLineOffset = 0;
  let notesOutput: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--help" || argument === "-h") usage(0);

    if (
      argument === "--source-path"
      || argument === "--source-line-offset"
      || argument === "--latex-engine"
      || argument === "--passes"
      || argument === "--notes-output"
    ) {
      const value = args[index + 1];
      if (value === undefined) usage();
      index += 1;
      if (argument === "--source-path") sourcePath = value;
      if (argument === "--latex-engine") latexEngine = value;
      if (argument === "--notes-output") notesOutput = value;
      if (argument === "--source-line-offset") {
        const parsed = parseNonNegativeIntegerArgument(value);
        if (parsed === null) usage();
        sourceLineOffset = parsed;
      }
      if (argument === "--passes") {
        passes = Number.parseInt(value, 10);
        if (!Number.isFinite(passes) || passes < 1 || passes > 4) usage();
      }
      continue;
    }

    usage();
  }

  if (!sourcePath) usage();

  const input = (await readStdinText()).replace(/\r\n/g, "\n");
  let rendered: ReturnType<typeof renderPresentationToBeamer>;
  try {
    const document = parseOrgToCanonicalAst(input, {
      sourceRanges: true,
      sourcePath,
      sourceLineOffset,
    });
    rendered = renderPresentationToBeamer(document);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
  const fatalDiagnostics = rendered.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (fatalDiagnostics.length > 0) {
    for (const diagnostic of fatalDiagnostics.slice(0, 3)) {
      console.error(
        `Error${diagnostic.line ? `:${diagnostic.line}` : ""}: ${diagnostic.message} (${diagnostic.code})`,
      );
    }
    process.exit(1);
  }

  const compiled = compileBeamerPdf(rendered.tex, {
    sourcePath,
    engine: latexEngine,
    passes,
  });
  if (!compiled.ok) {
    console.error(`Error: ${compiled.message}`);
    process.exit(1);
  }

  if (notesOutput) {
    // Speaker notes for a presenter view, keyed by the slide source line each PDF page links to.
    fs.writeFileSync(
      notesOutput,
      `${JSON.stringify({ slides: presentationSpeakerNotes(rendered.presentation) })}\n`,
      "utf8",
    );
  }
  process.stdout.write(compiled.pdf);
}

await main();
