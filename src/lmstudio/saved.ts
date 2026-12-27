import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { AskError } from "./engine.js";

/** Only names this server gives out. Anything else in the folder is the user's own: never listed, read, moved or deleted. */
const NAME = /^\d{4}-\d{2}-\d{2}-\d{4}-[\w.-]+\.md$/;
const DAY = 86_400_000;
const PART = 20_000;
const shown = (path: string) => (path.startsWith(homedir() + "/") ? "~" + path.slice(homedir().length) : path);
const slug = (s: string, fallback: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, "-").slice(0, 60).replace(/^[-.]+|[-.]+$/g, "") || fallback;
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const opening = (s: string, max: number) => { const f = flat(s.slice(0, max * 4)); return f.length > max ? `${f.slice(0, max)}...` : f; };
/** Move a cut so that it does not split a character in half. */
const whole = (s: string, i: number) => (i > 0 && i < s.length && /[\uD800-\uDBFF]/.test(s[i - 1]) ? i - 1 : i);

interface Entry { name: string; path: string; kept: boolean; time: number }

/**
 * Answers kept as files on the user's computer, for apps to search, read in parts, or hand to a local model without
 * loading them into their own context. Every connected app sees all of them (the user's choice). A file is deleted
 * after `days` unless it was moved to the `kept` folder, by keep_answer or by hand.
 */
export class Answers {
  private timer?: NodeJS.Timeout;
  private kept: string;
  constructor(private dir: string, private days: number, private log: (l: string) => void) {
    if (!isAbsolute(dir)) throw new Error("the folder for saved answers must be a full path");
    this.kept = join(dir, "kept");
    mkdirSync(this.kept, { recursive: true, mode: 0o700 });
    this.sweep();
    this.timer = setInterval(() => this.sweep(), 3_600_000).unref();
  }
  close() { clearInterval(this.timer); }

  private entries(): Entry[] {
    const at = (dir: string, kept: boolean) => readdirSync(dir).filter((n) => NAME.test(n)).flatMap((name) => {
      const path = join(dir, name), st = lstatSync(path, { throwIfNoEntry: false });
      return st?.isFile() ? [{ name, path, kept, time: st.mtimeMs }] : [];
    });
    return [...at(this.dir, false), ...at(this.kept, true)].sort((a, b) => b.time - a.time);
  }

  sweep(now = Date.now()) {
    if (!this.days) return;
    try { for (const e of this.entries()) if (!e.kept && now - e.time > this.days * DAY) { unlinkSync(e.path); this.log(`lmstudio: deleted ${e.name}, older than ${this.days} days`); } }
    catch (e) { this.log(`lmstudio: could not sweep saved answers: ${(e as Error).message}`); }
  }

  save(title: string, model: string, text: string, now = new Date()): string {
    const p = (n: number) => String(n).padStart(2, "0");
    const stem = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}-${slug(title, "answer")}-${slug(model, "model")}`;
    for (let n = 1; ; n++) {
      const name = `${stem}${n > 1 ? `-${n}` : ""}.md`;
      if (existsSync(join(this.kept, name))) continue;
      try { writeFileSync(join(this.dir, name), text, { flag: "wx", mode: 0o600 }); return name; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
  }

  private entry(file: string): Entry {
    const e = this.entries().find((x) => x.name === basename(file));
    if (!e) throw new AskError(`No saved answer named '${file}'. Call find_answers for the names; old ones are deleted${this.days ? ` after ${this.days} days` : ""} unless kept.`);
    return e;
  }
  text(file: string): string { return readFileSync(this.entry(file).path, "utf8"); }

  /** What the asking app gets in place of the text. */
  receipt(name: string, text: string): string {
    const words = flat(text) ? flat(text).split(" ").length : 0;
    return `Saved on the user's computer as ${name}\nFolder: ${shown(this.dir)}. ${text.length} characters, about ${words} words. It begins: "${opening(text, 100)}"\nTell the user the file name. To use it without loading it all, pass its name to ask_model (files), find_answers (search) or read_answer (a part).${this.days ? ` It is deleted after ${this.days} days unless you call keep_answer.` : ""}`;
  }

  part(file: string, from: number, length: number): string {
    const text = this.text(file);
    if (from >= text.length) return `Nothing there: ${basename(file)} has ${text.length} characters.`;
    const start = whole(text, from);
    let to = whole(text, Math.min(text.length, start + Math.min(length, PART)));
    if (to <= start) to = Math.min(text.length, start + 2);
    return `${text.slice(start, to)}\n\n---\n${basename(file)}, characters ${start} to ${to} of ${text.length}.${to < text.length ? ` The next part starts at from ${to}.` : " That is the end."}`;
  }

  find(search?: string, file?: string): string {
    const all = file === undefined ? this.entries() : [this.entry(file)];
    if (!all.length) return "No saved answers. ask_model saves one when given save_as.";
    if (!search) {
      const lines = all.slice(0, 30).map((e) => {
        const text = readFileSync(e.path, "utf8");
        const until = e.kept ? " | kept" : this.days ? ` | deleted after ${new Date(e.time + this.days * DAY).toISOString().slice(0, 10)}` : "";
        return `${e.name} | ${text.length} characters${until} | "${opening(text, 80)}"`;
      });
      return lines.join("\n") + (all.length > 30 ? `\n\n${all.length - 30} older ones not shown; use search to find them.` : "");
    }
    const wanted = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"), out: string[] = [];
    let hits = 0;
    for (const e of all) {
      const text = readFileSync(e.path, "utf8"), found: string[] = [];
      for (const m of text.matchAll(wanted)) {
        if (++hits > 20) continue; // count on, show no more
        const a = whole(text, Math.max(0, m.index - 80)), b = whole(text, Math.min(text.length, m.index + m[0].length + 80));
        found.push(`  at ${m.index}: ${a ? "..." : ""}${flat(text.slice(a, b))}${b < text.length ? "..." : ""}`);
      }
      if (found.length) out.push(e.name, ...found);
    }
    if (!hits) return `'${search}' is in none of the ${all.length} saved answers searched. It must match exactly, apart from capitals.`;
    return `${out.join("\n")}\n\n${hits} found${hits > 20 ? ", the first 20 shown" : ""}. read_answer with from set to one of these positions shows more.`;
  }

  keep(file: string): string {
    const e = this.entry(file);
    if (e.kept) return `${e.name} is already kept.`;
    const to = join(this.kept, e.name);
    if (existsSync(to)) throw new AskError(`The kept folder already has a file named ${e.name}; ask the user to rename one.`);
    renameSync(e.path, to);
    return `Kept: ${shown(to)}. It will not be deleted automatically, and works with the same name as before.`;
  }
}
