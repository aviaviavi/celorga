// celorga:// URLs open a chat, note, heading, or file in the Celorga app from
// anywhere a link can be tapped: another app, a message, a browser, or an Org
// link inside Celorga itself. Each URL names an ordinary Org link target, so
// the apps resolve it with the same rules as an in-corpus link.
//
//   celorga://thread/UUID                 -> org2-chat:UUID
//   celorga://id/ID                       -> id:ID
//   celorga://file/notes/a.org?line=42    -> file:notes/a.org::42
//   celorga://open?target=TARGET          -> TARGET (id:, file:, or org2-chat:)
//
// File paths are corpus-relative: absolute paths, home paths, and ".."
// segments are rejected, because the link may be opened on another device.
// The Swift apps parse the same grammar; test/fixtures/celorga-urls.json keeps
// the three parsers in agreement.

export const CELORGA_URL_SCHEME = "celorga";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function safeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.startsWith("~") || path.includes("\\")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function fileTarget(path: string, selector: string): string | null {
  if (!safeRelativePath(path)) return null;
  return selector ? `file:${path}::${selector}` : `file:${path}`;
}

function allowedTarget(target: string): string | null {
  const chat = /^org2-chat:([0-9a-f-]{36})(#[0-9a-f-]{36})?$/i.exec(target);
  if (chat && UUID_PATTERN.test(chat[1]!)) return `org2-chat:${chat[1]!.toLowerCase()}${(chat[2] ?? "").toLowerCase()}`;
  if (/^id:\S/.test(target)) return target;
  if (target.startsWith("file:")) {
    const rest = target.slice(5);
    const separator = rest.indexOf("::");
    return fileTarget(separator < 0 ? rest : rest.slice(0, separator), separator < 0 ? "" : rest.slice(separator + 2));
  }
  return null;
}

/** The Org link target a celorga:// URL names, or null when it names nothing Celorga opens. */
export function celorgaUrlTarget(url: string): string | null {
  const match = /^celorga:\/\/([^/?#]*)(\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/i.exec(url.trim());
  if (!match) return null;
  const kind = match[1]!.toLowerCase();
  const path = (match[2] ?? "").replace(/^\//, "");
  const query = new URLSearchParams(match[3] ?? "");
  switch (kind) {
    case "thread":
    case "chat": {
      const id = decode(path.replace(/\/$/, ""));
      return id && UUID_PATTERN.test(id) ? `org2-chat:${id.toLowerCase()}` : null;
    }
    case "id": {
      const id = decode(path.replace(/\/$/, ""));
      return id && /^\S+$/.test(id) ? `id:${id}` : null;
    }
    case "file": {
      const segments = path.split("/").map(decode);
      if (segments.some((segment) => segment === null)) return null;
      const line = query.get("line");
      if (line !== null && !/^[1-9][0-9]*$/.test(line)) return null;
      return fileTarget(segments.join("/"), line ?? "");
    }
    case "open": {
      const target = query.get("target");
      return target ? allowedTarget(target.trim()) : null;
    }
    default:
      return null;
  }
}

/** A celorga:// URL that opens an Org link target, or null when the target has no portable URL. */
export function celorgaUrlForTarget(target: string): string | null {
  const normalized = allowedTarget(target.trim());
  if (!normalized) return null;
  const chat = /^org2-chat:([0-9a-f-]{36})$/.exec(normalized);
  if (chat) return `celorga://thread/${chat[1]}`;
  if (normalized.startsWith("id:")) return `celorga://id/${encodeURIComponent(normalized.slice(3))}`;
  if (!normalized.startsWith("file:")) return `celorga://open?target=${encodeURIComponent(normalized)}`;
  const rest = normalized.slice("file:".length);
  const separator = rest.indexOf("::");
  const selector = separator < 0 ? "" : rest.slice(separator + 2);
  if (selector === "" || /^[1-9][0-9]*$/.test(selector)) {
    const path = (separator < 0 ? rest : rest.slice(0, separator)).split("/").map(encodeURIComponent).join("/");
    return `celorga://file/${path}${selector ? `?line=${selector}` : ""}`;
  }
  // Heading and custom-ID searches keep their Org selector.
  return `celorga://open?target=${encodeURIComponent(normalized)}`;
}
