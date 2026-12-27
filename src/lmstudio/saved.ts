import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * Answers kept as files, for callers that want one written down without reading it. This server picks every name; a
 * caller never does. The name ends in the answer's id, so a file can be found again after a restart.
 */
export interface Saved { path: string; text: string }

export function prepareDir(dir: string): string {
  if (!isAbsolute(dir)) throw new Error("the folder for saved answers must be a full path");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function saveAnswer(dir: string, id: string, model: string, text: string, now = new Date()): Saved {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
  const slug = model.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60) || "model";
  const path = join(dir, `${stamp}-${slug}-${id}.md`);
  writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  return { path, text };
}

export function findSaved(dir: string, id: string): Saved | undefined {
  if (!/^[\w-]{16}$/.test(id)) return undefined;
  const name = readdirSync(dir).find((n) => n.endsWith(`-${id}.md`));
  return name === undefined ? undefined : { path: join(dir, name), text: readFileSync(join(dir, name), "utf8") };
}

const shown = (path: string) => (path.startsWith(homedir() + "/") ? "~" + path.slice(homedir().length) : path);

/** What the asking model gets instead of the text. */
export function receipt({ path, text }: Saved): string {
  const start = text.replace(/\s+/g, " ").trim();
  return `Saved on the user's computer: ${shown(path)}\n${text.length} characters, about ${start ? start.split(" ").length : 0} words. It begins: "${start.slice(0, 100)}${start.length > 100 ? "..." : ""}"\nTell the user the file name. If you need the text itself, call get_answer with read true.`;
}

const PART = 20_000;
export function readPart({ text }: Saved, from: number): string {
  let to = Math.min(text.length, from + PART);
  if (to < text.length && /[\uD800-\uDBFF]/.test(text[to - 1])) to--; // do not cut a character in half
  if (from >= text.length) return `Nothing there: the answer has ${text.length} characters.`;
  const note = to < text.length ? `\n\n---\nCharacters ${from} to ${to} of ${text.length}. For the next part, call get_answer with read true and from ${to}.` : "";
  return text.slice(from, to) + note;
}
