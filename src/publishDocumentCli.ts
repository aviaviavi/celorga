import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { findConfigFile, loadConfig } from "./config.js";
import {
  GOOGLE_DOCS_MIME_TYPE,
  GOOGLE_SHEETS_MIME_TYPE,
  GOOGLE_SLIDES_MIME_TYPE,
  PDF_MEDIA_TYPE,
  GOOGLE_DRIVE_MULTIPART_MAX_BYTES,
  GOOGLE_DRIVE_FILE_SCOPE,
  prepareGoogleWorkspaceUpload,
  preparePublishedDocument,
  publishToGoogleWorkspace,
  writeWebPublicationBundle,
  type GoogleWorkspaceDestination,
  type PreparedPublishedDocument,
} from "./publishDocument.js";
import {
  beamerRawLatexWarning,
  compilePublishedBeamerPdf,
  preparePublishedBeamer,
} from "./publishedDocumentBeamer.js";
import { brandEnv } from "./brandNames.js";
import {
  BUCKET_ACCESS_KEY_ID_ENV,
  BUCKET_CACHE_CONTROL,
  BUCKET_SECRET_ACCESS_KEY_ENV,
  bucketObjectKey,
  bucketPublicUrl,
  bucketRestrictedAccess,
  checkBucketTarget,
  describeBucketAccess,
  normalizeBucketTarget,
  publishArtifactToBucket,
  readBucketLinkAccess,
  revokeBucketPublication,
  setBucketLinkAccess,
  validateBucketObjectId,
  type BucketAccess,
  type BucketCredentials,
  type BucketTarget,
} from "./publishBucket.js";
import { BUCKET_GATE_DEPLOY_USAGE, runPublishBucketDeployGate } from "./bucketGateDeploy.js";
import {
  appGoogleAccessToken,
  appPublicationStableKey,
  appPublicBucketDisplayName,
  appPublicBucketIdentity,
  chooseAppGoogleCredential,
  dateToAppleDate,
  readAppGoogleCredentials,
  readAppPublicBucketConfiguration,
  readAppPublicBucketCredentials,
  readAppPublicLinks,
  writeAppPublicLinks,
  type AppGoogleCredential,
  type AppPublicBucketConfiguration,
} from "./appPublishSettings.js";
import {
  PPTX_MEDIA_TYPE,
  checkSlidesPptxTarget,
  inspectPptx,
  publishPptxToGoogleSlides,
  readDrivePublicationBinding,
  readSlidesPptxBinding,
  recordDrivePublicationBinding,
  recordSlidesPptxBinding,
  type SlidesCommentLanding,
  type SlidesPptxRemoteState,
} from "./publishPptxSlides.js";

type PublishDestination = "web" | "beamer-pdf" | "bucket" | GoogleWorkspaceDestination;
type OutputFormat = "text" | "json";

type PublishDocumentArguments = {
  file: string;
  line?: number;
  title?: string;
  destination: PublishDestination;
  outDir?: string;
  outFile?: string;
  pdfFile?: string;
  pptxFile?: string;
  discardSlidesEdits: boolean;
  keepComments: boolean;
  documentId?: string;
  folderId?: string;
  expectedVersion?: string;
  accessTokenEnv: string;
  bucket?: BucketArguments;
  configPath?: string;
  allowIndexing: boolean;
  replaceExisting: boolean;
  /** Use the Celorga app's publishing setup on this Mac (`--app`). */
  useApp: boolean;
  googleAccount?: string;
  apply: boolean;
  format: OutputFormat;
};

/** What `--app` filled in, reported in the result and used after publishing. */
type AppResolution = {
  bucket?: { configuration: AppPublicBucketConfiguration; stableKey: string; existingLinkId?: string; format: string };
  google?: { credential?: AppGoogleCredential; documentIdSource?: string };
  credentials?: BucketCredentials;
};

type BucketArguments = {
  endpoint?: string;
  bucket?: string;
  region?: string;
  publicBaseUrl?: string;
  keyPrefix?: string;
  objectId?: string;
  allow: string[];
  makePublic: boolean;
  accessKeyEnv: string;
  secretKeyEnv: string;
};

const BUCKET_USAGE = `  celorga publish document --file FILE --to bucket --endpoint URL [--bucket NAME] --public-base-url URL [--region auto] [--key-prefix p/] [--allow EMAIL|@DOMAIN ...] [--pdf-file FILE.pdf] [--line N] [--apply] [--format text|json]
  celorga publish document --file FILE --to bucket ... --object-id ID --replace-existing [--allow EMAIL|@DOMAIN ... | --public] [--apply]
  celorga publish bucket access show --endpoint URL [--bucket NAME] --public-base-url URL --object-id ID [--format text|json]
  celorga publish bucket access set --endpoint URL [--bucket NAME] --public-base-url URL --object-id ID (--allow EMAIL|@DOMAIN ... | --public) [--apply] [--format text|json]
  celorga publish bucket check --endpoint URL [--bucket NAME] --public-base-url URL [--region auto] [--key-prefix p/] [--apply] [--format text|json]
  celorga publish bucket revoke --endpoint URL [--bucket NAME] --public-base-url URL --object-id ID [--region auto] [--key-prefix p/] [--apply] [--format text|json]`;

/** Parses one bucket option at args[index]; returns the next index, or undefined when the option is not a bucket option. */
function parseBucketOption(args: string[], index: number, bucket: BucketArguments): number | undefined {
  const argument = args[index];
  if (argument === "--endpoint") bucket.endpoint = requiredValue(args, index, argument);
  else if (argument === "--bucket") bucket.bucket = requiredValue(args, index, argument);
  else if (argument === "--region") bucket.region = requiredValue(args, index, argument);
  else if (argument === "--public-base-url") bucket.publicBaseUrl = requiredValue(args, index, argument);
  else if (argument === "--key-prefix") {
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error("--key-prefix requires a value (use \"\" for none)");
    bucket.keyPrefix = value;
  }
  else if (argument === "--object-id") bucket.objectId = validateBucketObjectId(requiredValue(args, index, argument));
  else if (argument === "--allow") bucket.allow.push(requiredValue(args, index, argument));
  else if (argument === "--public") {
    bucket.makePublic = true;
    return index;
  }
  else if (argument === "--access-key-env") bucket.accessKeyEnv = requiredValue(args, index, argument);
  else if (argument === "--secret-key-env") bucket.secretKeyEnv = requiredValue(args, index, argument);
  else return undefined;
  return index + 1;
}

function bucketTarget(bucket: BucketArguments): BucketTarget {
  if (!bucket.endpoint) throw new Error("bucket publishing requires --endpoint URL");
  if (!bucket.publicBaseUrl) throw new Error("bucket publishing requires --public-base-url URL");
  return normalizeBucketTarget({
    endpoint: bucket.endpoint,
    bucket: bucket.bucket,
    region: bucket.region,
    publicBaseUrl: bucket.publicBaseUrl,
    keyPrefix: bucket.keyPrefix,
  });
}

function bucketCredentials(bucket: BucketArguments): BucketCredentials {
  for (const name of [bucket.accessKeyEnv, bucket.secretKeyEnv]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("--access-key-env and --secret-key-env must name environment variables");
  }
  const accessKeyId = String(brandEnv(bucket.accessKeyEnv) || "").trim();
  const secretAccessKey = String(brandEnv(bucket.secretKeyEnv) || "").trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`Bucket publishing requires ${bucket.accessKeyEnv} and ${bucket.secretKeyEnv} in the environment`);
  }
  const sessionToken = String(brandEnv("CELORGA_BUCKET_SESSION_TOKEN") || "").trim();
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

function newBucketArguments(): BucketArguments {
  return { allow: [], makePublic: false, accessKeyEnv: BUCKET_ACCESS_KEY_ID_ENV, secretKeyEnv: BUCKET_SECRET_ACCESS_KEY_ENV };
}

/** The access requested on the command line; undefined keeps the current access (public for a new link). */
function requestedBucketAccess(bucket: BucketArguments): BucketAccess | undefined {
  if (bucket.allow.length && bucket.makePublic) throw new Error("--allow and --public cannot be combined");
  if (bucket.makePublic) return { kind: "public" };
  return bucket.allow.length ? bucketRestrictedAccess(bucket.allow) : undefined;
}

function googleDestinationLabel(destination: GoogleWorkspaceDestination): string {
  if (destination === "google-slides") return "Google Slides";
  if (destination === "google-sheets") return "Google Sheets";
  if (destination === "google-drive-pdf") return "Google Drive PDF";
  return "Google Docs";
}

function googleTargetMediaType(destination: GoogleWorkspaceDestination): string {
  if (destination === "google-slides") return GOOGLE_SLIDES_MIME_TYPE;
  if (destination === "google-sheets") return GOOGLE_SHEETS_MIME_TYPE;
  if (destination === "google-drive-pdf") return PDF_MEDIA_TYPE;
  return GOOGLE_DOCS_MIME_TYPE;
}

function usage(exitCode: number): never {
  console.error(`Usage:
  celorga publish document --file FILE --to web --out-dir DIR [--line N] [--allow-indexing] [--replace-existing] [--apply] [--format text|json]
  celorga publish document --file FILE --to beamer-pdf --out-file FILE.pdf [--line N] [--replace-existing] [--apply] [--format text|json]
  celorga publish document --file FILE --to google-docs [--folder-id ID] [--line N] [--apply] [--format text|json]
  celorga publish document --file FILE --to google-slides [--folder-id ID] [--line N] [--apply] [--format text|json]
  celorga publish document --file FILE --to google-slides --pptx-file FILE.pptx [--folder-id ID | --document-id ID --replace-existing] [--discard-slides-edits] [--keep-comments] [--line N] [--apply] [--format text|json]
  celorga publish document --file FILE --to google-sheets [--folder-id ID] [--line N] [--apply] [--format text|json]
  celorga publish document --file FILE --to google-drive-pdf --pdf-file FILE.pdf [--folder-id ID] [--line N] [--apply] [--format text|json]
  celorga publish document --file FILE --to google-docs|google-slides|google-sheets --document-id ID [--if-version VERSION] --replace-existing [--apply] [--format text|json]
  celorga publish document --file FILE --to public-link [--pdf-file FILE.pdf] [--allow EMAIL|@DOMAIN ... | --public] [--line N] [--apply] [--format text|json]
  celorga publish document --file FILE --to google-docs|google-slides|google-sheets|google-drive-pdf --app [--google-account EMAIL] [--line N] [--apply] [--format text|json]
${BUCKET_USAGE}

Publishes a disclosure-safe document or subtree. Commands preview by default.
--app (implied by --to public-link) publishes the way the Celorga app's
publish sheet does on this Mac, with nothing else to supply: a public link
uses the app's bucket and access key and updates the link the document
already has, and the app lists it; a Google destination uses the app's
connected Google account (the one that published the file, or
--google-account) and updates the Drive file recorded in the note, then
records it there for the app's Google Drive badge. Secrets come from macOS
Keychain, which may ask once to allow access, and are never printed.
Google credentials are read from ORG2_GOOGLE_DRIVE_ACCESS_TOKEN (or the
environment variable named by --access-token-env), never from an argument.
Bucket destinations are S3-compatible storage you own, such as Cloudflare R2
or Amazon S3. Keys are read from ${BUCKET_ACCESS_KEY_ID_ENV} and
${BUCKET_SECRET_ACCESS_KEY_ENV} (or --access-key-env/--secret-key-env).
Each link is an unguessable object ID; revoking deletes the object.
--allow restricts a link to Google accounts (alice@example.com) or Google
Workspace domains (@example.org). It requires a Celorga gate at the public
base URL (see celorga publish bucket deploy-gate) and is refused otherwise.
Replacing a link keeps its current access unless --allow or --public is given.
--pptx-file uploads a prebuilt PowerPoint deck as Google Slides instead of
Celorga's generated deck. The deck text is checked for local paths, corpus
links, Org markup, hidden slides, comments, and author metadata. The Slides
file is recorded in the note (ORG2_PUBLISH_GOOGLE_SLIDES_*), and a later
publish replaces that file in place, keeping its ID and link. Replacement is
refused when the Slides file was edited in Slides after the last upload unless
--discard-slides-edits is given, and when it has comments unless
--keep-comments is given. Kept comments stay on the slide with the same
number, not with its content; the preview lists each comment thread with that
slide's title in the current and the new deck.`);
  process.exit(exitCode);
}

function requiredValue(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

function parseArguments(args: string[]): PublishDocumentArguments {
  let file = "";
  let line: number | undefined;
  let title: string | undefined;
  let destination: PublishDestination = "web";
  let outDir: string | undefined;
  let outFile: string | undefined;
  let pdfFile: string | undefined;
  let pptxFile: string | undefined;
  let discardSlidesEdits = false;
  let keepComments = false;
  let documentId: string | undefined;
  let folderId: string | undefined;
  let expectedVersion: string | undefined;
  let accessTokenEnv = "ORG2_GOOGLE_DRIVE_ACCESS_TOKEN";
  const bucket = newBucketArguments();
  let usesBucketOptions = false;
  let configPath: string | undefined;
  let allowIndexing = false;
  let replaceExisting = false;
  let useApp = false;
  let googleAccount: string | undefined;
  let apply = false;
  let format: OutputFormat = "text";

  for (let index = 2; index < args.length; index += 1) {
    const argument = args[index];
    const bucketNext = parseBucketOption(args, index, bucket);
    if (bucketNext !== undefined) {
      index = bucketNext;
      usesBucketOptions = true;
      continue;
    }
    if (argument === "--file") file = requiredValue(args, index++, argument);
    else if (argument === "--line") line = Number(requiredValue(args, index++, argument));
    else if (argument === "--title") title = requiredValue(args, index++, argument);
    else if (argument === "--to") {
      const value = requiredValue(args, index++, argument);
      if (!["web", "beamer-pdf", "bucket", "public-link", "google-docs", "google-slides", "google-sheets", "google-drive-pdf"].includes(value)) {
        throw new Error("--to must be web, beamer-pdf, bucket, public-link, google-docs, google-slides, google-sheets, or google-drive-pdf");
      }
      // A public link is the app's name for its configured bucket.
      if (value === "public-link") useApp = true;
      destination = (value === "public-link" ? "bucket" : value) as PublishDestination;
    } else if (argument === "--out-dir") outDir = requiredValue(args, index++, argument);
    else if (argument === "--out-file") outFile = requiredValue(args, index++, argument);
    else if (argument === "--pdf-file") pdfFile = requiredValue(args, index++, argument);
    else if (argument === "--pptx-file") pptxFile = requiredValue(args, index++, argument);
    else if (argument === "--discard-slides-edits") discardSlidesEdits = true;
    else if (argument === "--keep-comments") keepComments = true;
    else if (argument === "--document-id") documentId = requiredValue(args, index++, argument);
    else if (argument === "--folder-id") folderId = requiredValue(args, index++, argument);
    else if (argument === "--if-version") expectedVersion = requiredValue(args, index++, argument);
    else if (argument === "--access-token-env") accessTokenEnv = requiredValue(args, index++, argument);
    else if (argument === "--config") configPath = requiredValue(args, index++, argument);
    else if (argument === "--allow-indexing") allowIndexing = true;
    else if (argument === "--replace-existing") replaceExisting = true;
    else if (argument === "--app") useApp = true;
    else if (argument === "--google-account") googleAccount = requiredValue(args, index++, argument);
    else if (argument === "--apply") apply = true;
    else if (argument === "--json") format = "json";
    else if (argument === "--format") {
      const value = requiredValue(args, index++, argument);
      if (value !== "text" && value !== "json") throw new Error("--format must be text or json");
      format = value;
    } else {
      throw new Error(`Unknown publish document option: ${argument}`);
    }
  }

  if (!file) throw new Error("publish document requires --file FILE");
  if (line !== undefined && (!Number.isInteger(line) || line < 1)) throw new Error("--line must be a positive integer");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(accessTokenEnv)) throw new Error("--access-token-env must name an environment variable");
  if (usesBucketOptions && destination !== "bucket") throw new Error("bucket options require --to bucket");
  if (pptxFile && destination !== "google-slides") throw new Error("--pptx-file only applies to --to google-slides");
  if (discardSlidesEdits && !pptxFile) throw new Error("--discard-slides-edits requires --pptx-file");
  if (keepComments && !pptxFile) throw new Error("--keep-comments requires --pptx-file");
  if (useApp && (destination === "web" || destination === "beamer-pdf")) {
    throw new Error("--app applies to public links (--to public-link) and Google destinations");
  }
  if (googleAccount && (destination === "web" || destination === "beamer-pdf" || destination === "bucket")) {
    throw new Error("--google-account only applies to Google destinations");
  }
  if (googleAccount && !useApp) throw new Error("--google-account requires --app");
  if (destination === "bucket") {
    if (outDir || outFile) throw new Error("--out-dir and --out-file do not apply to --to bucket");
    if (documentId || folderId || expectedVersion) throw new Error("Google Drive options require a Google destination");
    if (bucket.objectId && !replaceExisting) throw new Error("updating --object-id requires --replace-existing");
    if (!bucket.objectId && replaceExisting) throw new Error("--replace-existing requires --object-id for bucket publishing");
    // With --app the link this document already has is found after parsing.
    if (!useApp && !bucket.objectId && bucket.makePublic) throw new Error("--public only applies when replacing a link; new links are public unless --allow is given");
    if (!useApp) bucketTarget(bucket);
    requestedBucketAccess(bucket);
  } else if (destination === "web") {
    if (!outDir) throw new Error("web publishing requires --out-dir DIR");
    if (outFile || pdfFile) throw new Error("--out-file and --pdf-file do not apply to --to web");
    if (documentId || folderId || expectedVersion) throw new Error("Google Drive options require a Google destination");
  } else if (destination === "beamer-pdf") {
    if (!outFile) throw new Error("Beamer PDF publishing requires --out-file FILE.pdf");
    if (outDir || pdfFile) throw new Error("--out-dir and --pdf-file do not apply to --to beamer-pdf");
    if (allowIndexing) throw new Error("--allow-indexing only applies to --to web");
    if (documentId || folderId || expectedVersion) throw new Error("Google Drive options require a Google destination");
  } else {
    if (outDir || outFile) throw new Error("--out-dir and --out-file only apply to local destinations");
    if (allowIndexing) throw new Error("--allow-indexing only applies to --to web");
    if (documentId && folderId) throw new Error("--folder-id cannot be used when updating --document-id");
    if (documentId && !replaceExisting) throw new Error("updating --document-id requires --replace-existing");
    if (!documentId && expectedVersion) throw new Error("--if-version requires --document-id");
    if (!documentId && replaceExisting) throw new Error("--replace-existing requires --document-id for Google publishing");
    if (destination === "google-drive-pdf" && apply && !pdfFile) {
      throw new Error("Google Drive PDF publishing requires --pdf-file FILE.pdf when applying");
    }
    if (destination !== "google-drive-pdf" && pdfFile) {
      throw new Error("--pdf-file only applies to --to google-drive-pdf");
    }
  }

  return {
    file,
    ...(line !== undefined ? { line } : {}),
    ...(title !== undefined ? { title } : {}),
    destination,
    ...(outDir !== undefined ? { outDir } : {}),
    ...(outFile !== undefined ? { outFile } : {}),
    ...(pdfFile !== undefined ? { pdfFile } : {}),
    ...(pptxFile !== undefined ? { pptxFile } : {}),
    discardSlidesEdits,
    keepComments,
    ...(documentId !== undefined ? { documentId } : {}),
    ...(folderId !== undefined ? { folderId } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    accessTokenEnv,
    ...(destination === "bucket" ? { bucket } : {}),
    ...(configPath !== undefined ? { configPath } : {}),
    allowIndexing,
    replaceExisting,
    useApp,
    ...(googleAccount !== undefined ? { googleAccount } : {}),
    apply,
    format,
  };
}

/**
 * `--app`: fills in what the Celorga app's publish sheet would use. A public
 * link takes the app's bucket and access key and updates the link this
 * document already has; a Google destination takes the app's Google account
 * and updates the Drive file recorded in the note. Options given on the
 * command line win. Secrets are read only when applying (or for a Slides
 * deck's read-only checks).
 */
async function resolveAppSettings(
  arguments_: PublishDocumentArguments,
  prepared: ReturnType<typeof prepare>,
): Promise<AppResolution> {
  if (!arguments_.useApp) return {};
  if (arguments_.destination === "bucket") {
    const bucket = arguments_.bucket ?? (arguments_.bucket = newBucketArguments());
    const configuration = readAppPublicBucketConfiguration();
    if (!configuration) {
      throw new Error("No public bucket is set up in the Celorga app on this Mac. Set one up in Settings → Sharing → Public Links.");
    }
    bucket.endpoint ??= configuration.endpoint;
    if (bucket.bucket === undefined && configuration.bucket) bucket.bucket = configuration.bucket;
    bucket.region ??= configuration.region;
    bucket.publicBaseUrl ??= configuration.publicBaseURL;
    bucket.keyPrefix ??= configuration.keyPrefix;
    bucketTarget(bucket);
    const formats = arguments_.pdfFile ? ["pdf", "beamerSlides"] : ["html"];
    const identity = appPublicBucketIdentity(configuration);
    const links = readAppPublicLinks();
    let existingLinkId: string | undefined;
    let format = formats[0]!;
    for (const candidate of formats) {
      const key = appPublicationStableKey(prepared.file, arguments_.line, candidate);
      const link = links.find((entry) => entry.stableKey === key && entry.targetIdentity === identity);
      if (link) {
        existingLinkId = link.id;
        format = candidate;
        break;
      }
    }
    if (!bucket.objectId && existingLinkId) {
      bucket.objectId = existingLinkId;
      arguments_.replaceExisting = true;
    }
    if (!bucket.objectId && bucket.makePublic) {
      throw new Error("--public only applies when replacing a link; this document has no public link yet, and new links are public unless --allow is given");
    }
    const credentials = arguments_.apply ? appBucketCredentials(bucket) : undefined;
    return {
      bucket: {
        configuration,
        stableKey: appPublicationStableKey(prepared.file, arguments_.line, format),
        ...(existingLinkId ? { existingLinkId } : {}),
        format,
      },
      ...(credentials ? { credentials } : {}),
    };
  }
  if (arguments_.destination === "web" || arguments_.destination === "beamer-pdf") return {};
  const binding = readDrivePublicationBinding(fs.readFileSync(prepared.file, "utf8"), arguments_.destination, arguments_.line);
  let documentIdSource: string | undefined;
  if (!arguments_.pptxFile && !arguments_.documentId && binding.fileId) {
    if (arguments_.folderId) {
      throw new Error(`--folder-id only applies to a new file; this note already records ${binding.fileId}`);
    }
    arguments_.documentId = binding.fileId;
    arguments_.replaceExisting = true;
    if (!arguments_.expectedVersion && binding.version) arguments_.expectedVersion = binding.version;
    documentIdSource = "recorded in the note";
  }
  const needsToken = arguments_.apply || Boolean(arguments_.pptxFile);
  let credential: AppGoogleCredential | undefined;
  if (needsToken && !String(brandEnv(arguments_.accessTokenEnv) || "").trim()) {
    credential = chooseAppGoogleCredential(readAppGoogleCredentials(), {
      account: arguments_.googleAccount,
      publishedBy: binding.account,
    });
    process.env[arguments_.accessTokenEnv] = await appGoogleAccessToken(credential);
    if (binding.oauthClient && binding.oauthClient !== credential.clientID) {
      prepared.publication.warnings.push(
        "this file was published with a different Google OAuth client; Drive may refuse the update until it is published from that client",
      );
    }
  }
  return { google: { ...(credential ? { credential } : {}), ...(documentIdSource ? { documentIdSource } : {}) } };
}

function appBucketCredentials(bucket: BucketArguments): BucketCredentials {
  if (brandEnv(bucket.accessKeyEnv) && brandEnv(bucket.secretKeyEnv)) return bucketCredentials(bucket);
  const credentials = readAppPublicBucketCredentials();
  if (!credentials) {
    throw new Error("The Celorga app on this Mac has no access key for its public bucket. Enter it in Settings → Sharing → Public Links.");
  }
  return credentials;
}

/** Adds or updates the link in the app's list, so the app shows it and updates it in place. */
function recordAppPublicLink(
  resolution: NonNullable<AppResolution["bucket"]>,
  prepared: ReturnType<typeof prepare>,
  destination: Record<string, unknown>,
): void {
  const objectId = String(destination.objectId || "");
  const url = String(destination.url || "");
  if (!objectId || !url) return;
  const links = readAppPublicLinks();
  const existing = links.find((entry) => entry.id === objectId);
  const now = dateToAppleDate(new Date());
  const access = destination.access as BucketAccess | undefined;
  const link = {
    ...(existing ?? {}),
    id: objectId,
    title: prepared.publication.manifest.title,
    url,
    mediaType: String(destination.mediaType || "text/html"),
    sourcePath: prepared.file,
    formatRawValue: resolution.format,
    stableKey: resolution.stableKey,
    targetIdentity: appPublicBucketIdentity(resolution.configuration),
    bucketName: appPublicBucketDisplayName(resolution.configuration),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    allowList: access?.kind === "restricted" ? access.allow : null,
  };
  writeAppPublicLinks([link, ...links.filter((entry) => entry.id !== objectId)]);
}

function prepare(arguments_: PublishDocumentArguments): { publication: PreparedPublishedDocument; file: string; configPath?: string } {
  const file = path.resolve(arguments_.file);
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`Not a file: ${file}`);
  const discoveredConfig = arguments_.configPath
    ? path.resolve(arguments_.configPath)
    : findConfigFile(path.dirname(file)) || undefined;
  const config = discoveredConfig ? loadConfig(discoveredConfig) : undefined;
  const sourceText = fs.readFileSync(file, "utf8");
  const publication = preparePublishedDocument({
    sourceText,
    sourcePath: file,
    ...(discoveredConfig ? { corpusRoot: path.dirname(discoveredConfig) } : {}),
    ...(arguments_.line !== undefined ? { line: arguments_.line } : {}),
    ...(arguments_.title ? { title: arguments_.title } : {}),
    allowIndexing: arguments_.allowIndexing,
    linkAbbreviations: config?.links?.abbreviations,
    linearTeam: config?.links?.linearTeam,
  });
  return { publication, file, ...(discoveredConfig ? { configPath: discoveredConfig } : {}) };
}

function readPdfArtifact(pdfFile: string): Buffer {
  const bytes = fs.readFileSync(path.resolve(pdfFile));
  if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`Not a PDF file: ${pdfFile}`);
  return bytes;
}

/**
 * A Slides file published from a PowerPoint file would lose its template if
 * Celorga's generated deck replaced it, so that replacement needs --pptx-file.
 */
function refuseGeneratedDeckOverPptx(arguments_: PublishDocumentArguments, file: string): void {
  if (arguments_.destination !== "google-slides" || !arguments_.documentId) return;
  const binding = readSlidesPptxBinding(fs.readFileSync(file, "utf8"), arguments_.line);
  if (binding.pptxSha256 && binding.fileId === arguments_.documentId) {
    throw new Error(`Google Slides file ${arguments_.documentId} was published from a PowerPoint file; pass --pptx-file FILE.pptx to replace it, or publish Celorga's generated deck as a new file`);
  }
}

async function publishPptxDeck(
  arguments_: PublishDocumentArguments,
  prepared: ReturnType<typeof prepare>,
): Promise<Record<string, unknown>> {
  const pptxPath = path.resolve(arguments_.pptxFile!);
  if (!fs.existsSync(pptxPath) || !fs.statSync(pptxPath).isFile()) throw new Error(`File not found: ${pptxPath}`);
  const deck = inspectPptx(fs.readFileSync(pptxPath));
  const binding = readSlidesPptxBinding(fs.readFileSync(prepared.file, "utf8"), arguments_.line);
  const documentId = arguments_.documentId ?? binding.fileId;
  if (documentId && arguments_.folderId) {
    throw new Error(`--folder-id only applies to a new Slides file; this note already records ${documentId}`);
  }
  const warnings: string[] = [];
  if (fs.statSync(pptxPath).mtimeMs < fs.statSync(prepared.file).mtimeMs) {
    warnings.push("the note changed after the PowerPoint file was built; rebuild the deck if the change should be in it");
  }
  if (documentId && binding.pptxSha256 === deck.sha256 && binding.fileId === documentId) {
    warnings.push("this exact PowerPoint file was already uploaded to the recorded Slides file");
  }
  if (documentId && binding.fileId === documentId && !binding.modifiedTime) {
    warnings.push("no upload time is recorded, so edits made in Slides cannot be detected before this replacement");
  }
  const accessToken = String(brandEnv(arguments_.accessTokenEnv) || "").trim();
  const base = {
    destination: "google-slides",
    action: documentId ? "update" : "create",
    mimeType: GOOGLE_SLIDES_MIME_TYPE,
    inputMediaType: PPTX_MEDIA_TYPE,
    pptx: {
      file: pptxPath,
      bytes: deck.byteLength,
      sha256: deck.sha256,
      slides: deck.slideCount,
      speakerNotes: deck.speakerNoteCount,
      titles: deck.titles,
    },
    findings: deck.findings,
    warnings,
    maxArtifactBytes: GOOGLE_DRIVE_MULTIPART_MAX_BYTES,
    requiredOAuthScope: GOOGLE_DRIVE_FILE_SCOPE,
    sharing: "Google Drive permissions are inherited and are not changed by this command",
    ...(documentId
      ? { documentId, documentIdSource: arguments_.documentId ? "--document-id" : "recorded in the note" }
      : {}),
    ...(arguments_.folderId ? { folderId: arguments_.folderId } : {}),
  };

  if (!arguments_.apply) {
    const blocked = [...deck.findings];
    if (deck.byteLength > GOOGLE_DRIVE_MULTIPART_MAX_BYTES) blocked.push(`the PowerPoint file is larger than ${GOOGLE_DRIVE_MULTIPART_MAX_BYTES} bytes`);
    let remote: SlidesPptxRemoteState | { checked: false; reason: string } | undefined;
    if (documentId) {
      if (accessToken) {
        remote = await checkSlidesPptxTarget(documentId, binding, {
          accessToken,
          discardSlidesEdits: arguments_.discardSlidesEdits,
          keepComments: arguments_.keepComments,
          newTitles: deck.titles,
        });
        blocked.push(...remote.blocked);
        delete (remote as { etag?: string }).etag;
      } else {
        remote = { checked: false, reason: `${arguments_.accessTokenEnv} is not set, so comments and Slides edits were not checked` };
      }
    }
    if (blocked.length) process.exitCode = 2;
    return { ...base, ...(remote ? { remote } : {}), blocked };
  }

  if (!accessToken) throw new Error(`Google Slides publishing requires ${arguments_.accessTokenEnv} in the environment`);
  const result = await publishPptxToGoogleSlides(prepared.publication, deck, {
    accessToken,
    binding,
    discardSlidesEdits: arguments_.discardSlidesEdits,
    keepComments: arguments_.keepComments,
    ...(documentId ? { documentId } : {}),
    ...(arguments_.folderId ? { folderId: arguments_.folderId } : {}),
  });
  const current = fs.readFileSync(prepared.file, "utf8");
  atomicWriteBuffer(prepared.file, Buffer.from(recordSlidesPptxBinding(current, result.binding, arguments_.line), "utf8"));
  return { ...base, ...result, recordedIn: prepared.file };
}

function redactionCount(publication: PreparedPublishedDocument): number {
  return Object.values(publication.redactions).reduce((sum, count) => sum + count, 0);
}

function atomicWriteBuffer(filePath: string, content: Buffer): void {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  const temporaryPath = path.join(
    parent,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporaryPath, content, { mode: 0o644, flag: "wx" });
    fs.renameSync(temporaryPath, filePath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }
}

function printTextPreview(
  arguments_: PublishDocumentArguments,
  prepared: ReturnType<typeof prepare>,
  destination: Record<string, unknown>,
): void {
  const verb = arguments_.apply ? "published" : "would publish";
  console.log(`${verb}: ${prepared.publication.manifest.title}`);
  console.log(`source: ${prepared.file}${arguments_.line ? ` (subtree at line ${arguments_.line})` : ""}`);
  console.log(`artifact: ${prepared.publication.manifest.bytes} bytes, ${prepared.publication.assets.length} embedded image${prepared.publication.assets.length === 1 ? "" : "s"}`);
  console.log(`disclosure: ${redactionCount(prepared.publication)} private or unsafe element${redactionCount(prepared.publication) === 1 ? "" : "s"} removed`);
  if (arguments_.destination === "web") {
    console.log(`destination: web bundle at ${String(destination.outDir || arguments_.outDir)}`);
  } else if (arguments_.destination === "bucket") {
    const action = arguments_.bucket?.objectId ? "replace" : "new link in";
    console.log(`destination: ${action} bucket ${String(destination.bucket)} (${String(destination.mediaType)})`);
    if (destination.url) console.log(`url: ${String(destination.url)}`);
    const access = destination.access as (BucketAccess & { description?: string }) | { kind: "unchanged"; description: string } | undefined;
    if (access) console.log(`access: ${access.kind === "unchanged" ? access.description : describeBucketAccess(access as BucketAccess)}`);
  } else if (arguments_.destination === "beamer-pdf") {
    console.log(`destination: Beamer PDF at ${String(destination.outFile || arguments_.outFile)}`);
  } else if (arguments_.pptxFile) {
    const pptx = destination.pptx as { file: string; slides: number; bytes: number };
    console.log(`deck: ${pptx.file} (${pptx.slides} slide${pptx.slides === 1 ? "" : "s"}, ${pptx.bytes} bytes)`);
    const target = destination.documentId
      ? `replace Google Slides ${String(destination.documentId)} in place (${String(destination.documentIdSource)})`
      : `new Google Slides${arguments_.folderId ? ` in folder ${arguments_.folderId}` : ""}`;
    console.log(`destination: ${target}`);
    if (destination.webViewLink) console.log(`url: ${String(destination.webViewLink)}`);
    const remote = destination.remote as (SlidesPptxRemoteState & { checked?: false; reason?: string }) | undefined;
    if (remote?.checked === false) console.log(`remote: not checked; ${remote.reason}`);
    else if (remote) console.log(`remote: ${remote.comments ? "has comments" : "no comments"}; ${remote.editedSinceLastUpload === undefined ? "Slides edits cannot be detected" : remote.editedSinceLastUpload ? `edited in Slides since the last upload (${remote.modifiedTime})` : `no Slides edits since the last upload${remote.modifiedWithoutSlideEdits ? ` (${remote.modifiedWithoutSlideEdits})` : ""}`}`);
    const threads = (remote?.commentThreads ?? (destination.commentThreads as SlidesCommentLanding[] | undefined)) || [];
    if (threads.length) {
      const verb = arguments_.apply ? "kept" : arguments_.keepComments ? "kept by the replacement" : "on the Slides file";
      console.log(`comments ${verb} (each stays on the slide with the same number, not with its content):`);
      for (const thread of threads) {
        console.log(`  [${thread.resolved ? "resolved" : "open"}] ${thread.author || "unknown"}: "${thread.comment}" -> ${thread.afterReplace}`);
      }
      if (remote?.oldTitlesUnavailable) console.log(`  note: ${remote.oldTitlesUnavailable}`);
    }
    for (const finding of (destination.findings as string[]) || []) console.log(`finding: ${finding}`);
    for (const warning of (destination.warnings as string[]) || []) console.log(`warning: ${warning}`);
    for (const reason of (destination.blocked as string[]) || []) console.log(`blocked: ${reason}`);
    if (destination.recovered) console.log(`note: ${String(destination.recovered)}`);
    if (destination.recordedIn) console.log(`recorded: Slides file ${String(destination.fileId)} in ${String(destination.recordedIn)}`);
  } else if (arguments_.documentId) {
    const lastObserved = arguments_.expectedVersion ? `; last observed Drive version ${arguments_.expectedVersion}` : "";
    console.log(`destination: ${googleDestinationLabel(arguments_.destination)} ${arguments_.documentId}; current ETag checked before replacement${lastObserved}`);
  } else {
    console.log(`destination: new ${googleDestinationLabel(arguments_.destination)}${arguments_.folderId ? ` in folder ${arguments_.folderId}` : ""}`);
  }
  for (const warning of prepared.publication.warnings) console.log(`warning: ${warning}`);
  if (!arguments_.apply) console.log("preview only; pass --apply to publish");
}

export async function runPublishDocumentCommand(args: string[]): Promise<boolean> {
  if (args[0] !== "publish" || args[1] !== "document") return false;
  if (args.includes("--help") || args.includes("-h")) usage(0);
  const arguments_ = parseArguments(args);
  const prepared = prepare(arguments_);
  const app = await resolveAppSettings(arguments_, prepared);

  let destination: Record<string, unknown>;
  if (arguments_.destination === "bucket") {
    const bucket = arguments_.bucket ?? newBucketArguments();
    const target = bucketTarget(bucket);
    const pdfBytes = arguments_.pdfFile ? readPdfArtifact(arguments_.pdfFile) : undefined;
    const mediaType = pdfBytes ? PDF_MEDIA_TYPE : "text/html";
    const body = pdfBytes ?? Buffer.from(prepared.publication.html, "utf8");
    const access = requestedBucketAccess(bucket);
    if (arguments_.apply) {
      destination = await publishArtifactToBucket({
        target,
        credentials: app.credentials ?? bucketCredentials(bucket),
        objectId: bucket.objectId,
        body,
        mediaType,
        access,
      });
      if (app.bucket) {
        recordAppPublicLink(app.bucket, prepared, destination);
        destination = { ...destination, recordedInApp: true };
      }
    } else {
      const key = bucket.objectId ? bucketObjectKey(target, bucket.objectId, mediaType) : undefined;
      destination = {
        destination: "bucket",
        action: bucket.objectId ? "replace" : "create",
        ...(bucket.objectId ? { objectId: bucket.objectId } : {}),
        ...(key ? { key, url: bucketPublicUrl(target, key) } : { objectId: "assigned when published" }),
        mediaType,
        bytes: body.byteLength,
        bucket: target.bucket,
        endpoint: target.endpoint,
        publicBaseUrl: target.publicBaseUrl,
        cacheControl: BUCKET_CACHE_CONTROL,
        access: access
          ? { ...access, description: describeBucketAccess(access) }
          : bucket.objectId
            ? { kind: "unchanged", description: "keeps the link's current access" }
            : { kind: "public", description: "anyone with the unguessable link; revoke by deleting the object" },
        ...(access?.kind === "restricted"
          ? { requiresGate: "a Celorga gate must answer at the public base URL; checked before upload when applying" }
          : {}),
        ...(app.bucket
          ? { appSettings: app.bucket.existingLinkId ? "the Celorga app's bucket; updates this document's existing link" : "the Celorga app's bucket; creates this document's first link" }
          : {}),
      };
    }
  } else if (arguments_.destination === "web") {
    const outDir = path.resolve(arguments_.outDir || "");
    destination = arguments_.apply
      ? writeWebPublicationBundle(prepared.publication, { outDir, replaceExisting: arguments_.replaceExisting })
      : {
          destination: "web",
          action: fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0 ? "replace" : "create",
          outDir,
          indexPath: path.join(outDir, "index.html"),
          manifestPath: path.join(outDir, "manifest.json"),
          requiresHosting: true,
          authentication: "enforced by the selected host; the bundle contains no corpus access",
        };
  } else if (arguments_.destination === "beamer-pdf") {
    const outFile = path.resolve(arguments_.outFile || "");
    const rawLatex = beamerRawLatexWarning(fs.readFileSync(prepared.file, "utf8"));
    if (rawLatex) prepared.publication.warnings.push(rawLatex);
    const preparedBeamer = preparePublishedBeamer(prepared.publication.document);
    if (arguments_.apply) {
      const existed = fs.existsSync(outFile);
      if (existed && !arguments_.replaceExisting) {
        throw new Error(`Beamer PDF already exists: ${outFile}. Pass --replace-existing to update it.`);
      }
      const pdf = compilePublishedBeamerPdf(prepared.publication.document);
      atomicWriteBuffer(outFile, pdf.bytes);
      destination = {
        destination: "beamer-pdf",
        action: existed ? "replace" : "create",
        outFile,
        mediaType: pdf.mediaType,
        bytes: pdf.byteLength,
        artifactHash: pdf.sha256,
        slideCount: pdf.slideCount,
      };
    } else {
      destination = {
        destination: "beamer-pdf",
        action: fs.existsSync(outFile) ? "replace" : "create",
        outFile,
        mediaType: "application/pdf",
        sourceMediaType: "application/x-latex",
        sourceBytes: preparedBeamer.byteLength,
        sourceHash: preparedBeamer.sha256,
        slideCount: preparedBeamer.slideCount,
      };
    }
  } else if (arguments_.pptxFile) {
    destination = await publishPptxDeck(arguments_, prepared);
  } else {
    refuseGeneratedDeckOverPptx(arguments_, prepared.file);
    if (arguments_.apply) {
      const accessToken = String(brandEnv(arguments_.accessTokenEnv) || "").trim();
      if (!accessToken) throw new Error(`${googleDestinationLabel(arguments_.destination)} publishing requires ${arguments_.accessTokenEnv} in the environment`);
      const published = await publishToGoogleWorkspace(prepared.publication, arguments_.destination, {
        accessToken,
        ...(arguments_.pdfFile ? { pdfBytes: fs.readFileSync(path.resolve(arguments_.pdfFile)) } : {}),
        ...(arguments_.documentId ? { documentId: arguments_.documentId } : {}),
        ...(arguments_.folderId ? { folderId: arguments_.folderId } : {}),
        ...(arguments_.expectedVersion ? { expectedVersion: arguments_.expectedVersion } : {}),
        replaceExisting: arguments_.replaceExisting,
      });
      destination = published as unknown as Record<string, unknown>;
      if (arguments_.useApp) {
        // Record the file the way the app does, so the app's Google Drive
        // badge and the next `--app` publish update it in place.
        const current = fs.readFileSync(prepared.file, "utf8");
        const credential = app.google?.credential;
        atomicWriteBuffer(prepared.file, Buffer.from(recordDrivePublicationBinding(current, arguments_.destination, {
          fileId: published.fileId,
          url: published.webViewLink,
          ...(published.version ? { version: published.version } : {}),
          publishedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          ...(credential?.accountEmail ? { account: credential.accountEmail } : {}),
          ...(credential?.clientID ? { oauthClient: credential.clientID } : {}),
        }, arguments_.line), "utf8"));
        destination = { ...destination, recordedIn: prepared.file };
      }
    } else {
      const upload = arguments_.destination === "google-drive-pdf" && !arguments_.pdfFile
        ? undefined
        : prepareGoogleWorkspaceUpload(
            prepared.publication,
            arguments_.destination,
            arguments_.pdfFile ? fs.readFileSync(path.resolve(arguments_.pdfFile)) : undefined,
          );
      destination = {
        destination: arguments_.destination,
        action: arguments_.documentId ? "update" : "create",
        mimeType: googleTargetMediaType(arguments_.destination),
        ...(upload
          ? {
              inputMediaType: upload.mediaType,
              uploadBytes: upload.byteLength,
              artifactHash: upload.sha256,
            }
          : {
              inputMediaType: PDF_MEDIA_TYPE,
              renderingRequired: true,
            }),
        maxArtifactBytes: GOOGLE_DRIVE_MULTIPART_MAX_BYTES,
        requiredOAuthScope: GOOGLE_DRIVE_FILE_SCOPE,
        sharing: "Google Drive permissions are inherited and are not changed by this command",
        updateGuards: "the target must have no comments and its current ETag must still match when replacement begins",
        ...(arguments_.documentId ? { documentId: arguments_.documentId, expectedVersion: arguments_.expectedVersion } : {}),
        ...(app.google?.documentIdSource ? { documentIdSource: app.google.documentIdSource } : {}),
        ...(arguments_.folderId ? { folderId: arguments_.folderId } : {}),
        ...(arguments_.useApp ? { appSettings: "the Celorga app's Google account; the token is read when applying" } : {}),
      };
    }
  }

  const payload = {
    $schema: "org2:publish-document-command-result:v1",
    applied: arguments_.apply,
    source: {
      file: prepared.file,
      selection: prepared.publication.manifest.selection,
      sourceHash: prepared.publication.sourceHash,
      ...(arguments_.line !== undefined ? { line: arguments_.line } : {}),
      ...(prepared.configPath ? { configPath: prepared.configPath } : {}),
    },
    artifact: {
      ...prepared.publication.manifest,
      projectionHash: prepared.publication.projectionHash,
      assets: prepared.publication.assets,
    },
    disclosure: {
      redactions: prepared.publication.redactions,
      warnings: prepared.publication.warnings,
    },
    destination,
  };
  if (arguments_.format === "json") console.log(JSON.stringify(payload, null, 2));
  else printTextPreview(arguments_, prepared, destination);
  return true;
}

/** `celorga publish bucket check|revoke`: verify a bucket target or delete a link's objects. */
export async function runPublishBucketCommand(args: string[]): Promise<boolean> {
  if (args[0] !== "publish" || args[1] !== "bucket") return false;
  if (args[2] === "access") return runPublishBucketAccess(args);
  if (args[2] === "deploy-gate") return runPublishBucketDeployGate(args);
  const action = args[2];
  if (args.includes("--help") || args.includes("-h") || (action !== "check" && action !== "revoke")) {
    console.error(`Usage:\n${BUCKET_USAGE}\n${BUCKET_GATE_DEPLOY_USAGE}\n\ncheck uploads a probe, reads it through --public-base-url, and deletes it; with a Celorga gate in front it also\nconfirms that a restricted probe asks for sign-in. revoke deletes every artifact stored for --object-id.\naccess show reads who can open a link; access set changes it without changing the URL. Commands preview by default.`);
    process.exit(action === undefined || args.includes("--help") || args.includes("-h") ? 0 : 1);
  }
  const bucket = newBucketArguments();
  let apply = false;
  let format: OutputFormat = "text";
  for (let index = 3; index < args.length; index += 1) {
    const next = parseBucketOption(args, index, bucket);
    if (next !== undefined) {
      index = next;
      continue;
    }
    const argument = args[index];
    if (argument === "--apply") apply = true;
    else if (argument === "--json") format = "json";
    else if (argument === "--format") {
      const value = requiredValue(args, index++, argument);
      if (value !== "text" && value !== "json") throw new Error("--format must be text or json");
      format = value;
    } else throw new Error(`Unknown publish bucket option: ${argument}`);
  }
  const target = bucketTarget(bucket);
  if (bucket.allow.length || bucket.makePublic) throw new Error(`--allow and --public do not apply to publish bucket ${action}`);
  if (action === "revoke" && !bucket.objectId) throw new Error("publish bucket revoke requires --object-id ID");
  if (action === "check" && bucket.objectId) throw new Error("--object-id does not apply to publish bucket check");

  let result: Record<string, unknown>;
  if (!apply) {
    result = action === "check"
      ? { destination: "bucket", action: "check", plan: "upload a probe object, read it through the public base URL, then delete it" }
      : {
          destination: "bucket",
          action: "revoke",
          objectId: bucket.objectId,
          deletedKeys: [bucketObjectKey(target, bucket.objectId!, "text/html"), bucketObjectKey(target, bucket.objectId!, PDF_MEDIA_TYPE)],
        };
  } else if (action === "check") {
    result = await checkBucketTarget({ target, credentials: bucketCredentials(bucket) });
  } else {
    result = await revokeBucketPublication({ target, credentials: bucketCredentials(bucket), objectId: bucket.objectId! });
  }
  const payload = {
    $schema: "org2:publish-bucket-command-result:v1",
    applied: apply,
    target: { endpoint: target.endpoint, bucket: target.bucket, region: target.region, publicBaseUrl: target.publicBaseUrl, keyPrefix: target.keyPrefix },
    result,
  };
  if (format === "json") {
    console.log(JSON.stringify(payload, null, 2));
  } else if (!apply) {
    console.log(`would ${action === "check" ? "check" : "revoke"} bucket ${target.bucket} at ${target.endpoint}`);
    if (action === "revoke") console.log(`object: ${bucket.objectId}`);
    console.log("preview only; pass --apply to run");
  } else if (action === "check") {
    console.log(`bucket ${target.bucket}: writable`);
    console.log(result.publiclyReadable ? `public URL: readable (${target.publicBaseUrl})` : `public URL: NOT readable. ${String(result.detail || "")}`);
    const gate = result.gate as { detected: boolean; signIn?: boolean; enforcesAllowList?: boolean } | undefined;
    if (!gate?.detected) console.log("gate: none (links are public; --allow is unavailable)");
    else if (!gate.signIn) console.log("gate: found, but sign-in is NOT configured");
    else console.log(gate.enforcesAllowList ? "gate: found; restricted links ask for sign-in" : "gate: found, but a restricted probe did NOT ask for sign-in");
  } else {
    console.log(`revoked: ${bucket.objectId}`);
  }
  // JSON callers read publiclyReadable; text mode signals a failed check by exit status.
  if (apply && action === "check" && format === "text") {
    const gate = result.gate as { detected: boolean; signIn?: boolean; enforcesAllowList?: boolean } | undefined;
    if (!result.publiclyReadable || (gate?.detected && !(gate.signIn && gate.enforcesAllowList))) process.exitCode = 1;
  }
  return true;
}

/** `celorga publish bucket access show|set`: read or change who can open a link. */
async function runPublishBucketAccess(args: string[]): Promise<boolean> {
  const action = args[3];
  if (args.includes("--help") || args.includes("-h") || (action !== "show" && action !== "set")) {
    console.error(`Usage:\n${BUCKET_USAGE}\n\naccess show reads the allow-list stored with a link. access set replaces it (--allow) or\nremoves it (--public) without changing the content or URL; restricting requires a Celorga gate.`);
    process.exit(action === undefined || args.includes("--help") || args.includes("-h") ? 0 : 1);
  }
  const bucket = newBucketArguments();
  let apply = false;
  let format: OutputFormat = "text";
  for (let index = 4; index < args.length; index += 1) {
    const next = parseBucketOption(args, index, bucket);
    if (next !== undefined) {
      index = next;
      continue;
    }
    const argument = args[index];
    if (argument === "--apply" && action === "set") apply = true;
    else if (argument === "--json") format = "json";
    else if (argument === "--format") {
      const value = requiredValue(args, index++, argument);
      if (value !== "text" && value !== "json") throw new Error("--format must be text or json");
      format = value;
    } else throw new Error(`Unknown publish bucket access option: ${argument}`);
  }
  const target = bucketTarget(bucket);
  if (!bucket.objectId) throw new Error(`publish bucket access ${action} requires --object-id ID`);
  const access = requestedBucketAccess(bucket);
  if (action === "show" && access) throw new Error("--allow and --public apply to access set, not access show");
  if (action === "set" && !access) throw new Error("publish bucket access set requires --allow EMAIL|@DOMAIN or --public");

  const credentials = bucketCredentials(bucket);
  let result: Record<string, unknown>;
  if (action === "show") {
    const current = await readBucketLinkAccess({ target, credentials, objectId: bucket.objectId });
    if (!current) throw new Error(`No artifact is stored for object ${bucket.objectId}`);
    result = { destination: "bucket", action: "access-show", objectId: bucket.objectId, ...current, description: describeBucketAccess(current.access) };
  } else if (!apply) {
    const current = await readBucketLinkAccess({ target, credentials, objectId: bucket.objectId });
    if (!current) throw new Error(`No artifact is stored for object ${bucket.objectId}`);
    result = {
      destination: "bucket",
      action: "access",
      objectId: bucket.objectId,
      key: current.key,
      url: current.url,
      previousAccess: current.access,
      access,
      ...(access!.kind === "restricted" ? { requiresGate: "checked before the change when applying" } : {}),
    };
  } else {
    result = await setBucketLinkAccess({ target, credentials, objectId: bucket.objectId, access: access! });
  }
  const payload = {
    $schema: "org2:publish-bucket-command-result:v1",
    applied: action === "set" ? apply : false,
    target: { endpoint: target.endpoint, bucket: target.bucket, region: target.region, publicBaseUrl: target.publicBaseUrl, keyPrefix: target.keyPrefix },
    result,
  };
  if (format === "json") {
    console.log(JSON.stringify(payload, null, 2));
  } else if (action === "show") {
    console.log(`object: ${bucket.objectId}`);
    console.log(`url: ${String(result.url)}`);
    console.log(`access: ${String(result.description)}`);
  } else {
    console.log(`${apply ? "changed" : "would change"} access for ${bucket.objectId}`);
    console.log(`url: ${String(result.url)} (unchanged)`);
    console.log(`from: ${describeBucketAccess(result.previousAccess as BucketAccess)}`);
    console.log(`to: ${describeBucketAccess(access!)}`);
    if (!apply) console.log("preview only; pass --apply to change it");
  }
  return true;
}
