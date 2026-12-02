import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The `ids` quoted in `text`, each once. */
function idsIn(text: string, ids: ReadonlySet<string>): Set<string> {
  return new Set(
    [...text.matchAll(/"([^"\n]*)"/g)].map((m) => m[1] as string).filter((s) => ids.has(s)),
  );
}

/** The index of the `{` that encloses `at` in `text`, or -1 at the top level. */
function enclosingBrace(text: string, at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (text[i] === "}") depth++;
    else if (text[i] === "{" && depth-- === 0) return i;
  }
  return -1;
}

/**
 * The hand-kept lists of two or more of `ids` in `text`, by their starting offset: an array of
 * strings, a union of string types, and the keys or `case` labels of one object, interface or
 * `switch`.
 */
function listsIn(text: string, ids: ReadonlySet<string>): number[] {
  const starts: number[] = [];
  for (const m of text.matchAll(/\[\s*"[^"\n]*"(?:\s*,\s*"[^"\n]*")*\s*,?\s*\]/g)) {
    if (idsIn(m[0], ids).size >= 2) starts.push(m.index);
  }
  for (const m of text.matchAll(/"[^"\n]*"(?:\s*\|\s*"[^"\n]*")+/g)) {
    if (idsIn(m[0], ids).size >= 2) starts.push(m.index);
  }
  const byBrace = new Map<number, Set<string>>();
  for (const m of text.matchAll(/(?:^|[{,]|\bcase)\s*"?([a-z0-9-]+)"?\??\s*:/gm)) {
    const id = m[1] as string;
    if (!ids.has(id)) continue;
    const brace = enclosingBrace(text, m.index + m[0].length);
    byBrace.set(brace, new Set([...(byBrace.get(brace) ?? []), id]));
  }
  for (const [brace, found] of byBrace) if (found.size >= 2) starts.push(brace);
  return starts.sort((a, b) => a - b);
}

/**
 * Each hand-kept list of two or more of `ids` in the `.ts` files under `dir` but those `skip`
 * names (by their path from `dir`, with `/`): `file:line: its first line`, sorted by file. A guard
 * that no code, fake, fixture or test keeps a list of the cloud providers' ids (ADR 0041 D10).
 */
export function idListsUnder(
  dir: string,
  ids: ReadonlySet<string>,
  skip: (file: string) => boolean,
): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !skip(file))
    .sort()
    .flatMap((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      return listsIn(text, ids).map((at) => {
        const line = text.slice(0, at).split("\n").length;
        return `${file}:${line}: ${text.split("\n")[line - 1]?.trim()}`;
      });
    });
}
