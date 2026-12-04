// Rich messages contain structured blocks; render them as Markdown for the agent.
import type { RichBlock, RichButton, RichCaption, RichListItem, RichMessage, RichText } from "./telegram.ts";

const MAX_HEADING = 6;

// Photo references mapped to local paths after download.
type Paths = ReadonlyMap<string, string>;

// Render structured content as Markdown, naming downloaded photos by local path.
export function richToMarkdown(m: RichMessage, paths: Paths = new Map()): string {
  return blocks(m.blocks, paths);
}

export function richPhotos(m: RichMessage): string[] {
  return m.photos;
}

function blocks(list: RichBlock[], paths: Paths): string {
  return list.map(b => block(b, paths)).filter(s => s !== "").join("\n\n");
}

function block(b: RichBlock, paths: Paths): string {
  const type = b.kind;
  switch (type) {
    case "paragraph":
    case "footer":
      return text(b.text);
    case "heading":
      return `${"#".repeat(Math.min(Math.max(Number(b.size) || 1, 1), MAX_HEADING))} ${text(b.text)}`;
    case "pre":
      return `\`\`\`${b.language ?? ""}\n${text(b.text)}\n\`\`\``;
    case "divider":
      return "---";
    case "mathematicalExpression":
      return `$$\n${b.expression}\n$$`;
    case "anchor":
    case "thinking":
      return "";
    case "list":
      return b.items.map(i => listItem(i, paths)).join("\n");
    case "blockquote":
      return quote(blocks(b.blocks, paths), b.credit);
    case "expandableBlockquote":
    case "pullquote":
      return quote(text(b.text), b.credit);
    case "collage":
    case "slideshow":
      return withCaption(blocks(b.blocks, paths), b.caption);
    case "table":
      return table(b.cells);
    case "details":
      return [`**${text(b.summary)}**`, blocks(b.blocks, paths)].filter(Boolean).join("\n\n");
    case "map":
      return withCaption(`(map: ${b.location?.latitude}, ${b.location?.longitude})`, b.caption);
    case "buttons":
      return b.buttons.map(button).join(" · ");
    case "photo": {
      const id = b.photo.at(-1)?.reference;
      const path = id === undefined ? undefined : paths.get(id);
      return withCaption(path ? `(photo: ${path})` : media("photo", undefined, id), b.caption);
    }
    case "video":
    case "animation":
    case "audio":
    case "voiceNote":
    case "document": {
      const f = b.file;
      const name = f?.title ?? f?.name;
      return withCaption(media(type === "voiceNote" ? "voice note" : type, name, f?.reference), b.caption);
    }
    case "unknown":
      return b.text !== undefined ? text(b.text) : blocks(b.blocks, paths);
  }
}

// The label comes from Telegram ("1.", "•", "a)"); what follows it is indented
// to line up under the first line.
function listItem(item: RichListItem, paths: Paths): string {
  const label = item.label || "-";
  const box = item.hasCheckbox ? (item.isChecked ? "[x] " : "[ ] ") : "";
  const body = item.blocks
    .map(b => block(b, paths))
    .filter(s => s !== "")
    .join("\n");
  const pad = " ".repeat(label.length + 1);
  return `${label} ${box}${body.split("\n").join(`\n${pad}`)}`;
}

// Other files retain their reference for download_attachment to fetch.
export function media(kind: string, name: string | undefined, fileId: string | undefined): string {
  return `(${kind}${name ? `: ${name}` : ""}${fileId ? `, file_id: ${fileId}` : ""})`;
}

function quote(body: string, credit: RichText | undefined): string {
  const lines = body.split("\n");
  const by = text(credit);
  if (by) lines.push(`— ${by}`);
  return lines.map(l => (l ? `> ${l}` : ">")).join("\n");
}

function withCaption(body: string, caption: RichCaption | undefined): string {
  if (!caption) return body;
  const parts = [text(caption.text), caption.credit === undefined ? "" : `— ${text(caption.credit)}`].filter(Boolean);
  return parts.length ? `${body} ${parts.join(" ")}` : body;
}

function table(rows: RichText[][]): string {
  const cells = rows.map(r => r.map(text));
  if (!cells.length) return "";
  const width = Math.max(...cells.map(r => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => (r[i] ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`;
  return [line(cells[0] ?? []), `| ${Array(width).fill("---").join(" | ")} |`, ...cells.slice(1).map(line)].join("\n");
}

function button(b: RichButton | undefined): string {
  const label = text(b?.text);
  const url = b?.url;
  return url ? `[${label}](${url})` : label;
}

function text(t: RichText | undefined): string {
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.map(text).join("");
  if (!t) return "";
  switch (t.kind) {
    case "bold":
      return `**${text(t.text)}**`;
    case "italic":
      return `*${text(t.text)}*`;
    case "strikethrough":
      return `~~${text(t.text)}~~`;
    case "code":
      return `\`${text(t.text)}\``;
    case "url": {
      const label = text(t.text);
      return label === t.url ? label : `[${label}](${t.url})`;
    }
    case "customEmoji":
      return String(t.alternativeText ?? "");
    case "mathematicalExpression":
      return `$${t.expression}$`;
    case "button":
      return button(t.button);
    case "anchor":
      return "";
    case "unknown":
      return text(t.text);
  }
}
