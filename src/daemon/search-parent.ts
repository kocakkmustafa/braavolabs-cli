/**
 * ENT-11: can a search text without a slash reach the parent folder?
 *
 * The search tools write the braces of a pattern out first and then compare every result with the names a folder lists.
 * No folder lists `..`, so a wildcard, a negated class or a group (`.?`, `.[!x]`, `.@(.)`) does not find it (tried: the
 * `glob` package 10, 11 and 13, Node's own glob, ripgrep). It is reached
 * only when the written-out text is `..` itself, and a class of one letter counts as that letter: `.{.,x}`, `[.][.]`.
 *
 * The results are not written out, there can be too many. Read from left to right, each one is in one of a few states
 * (nothing yet, one dot, two dots, inside a class), and only the set of these is kept. The text is the agent's and
 * the daemon waits meanwhile: all texts of one request share what may be read, and past it the answer is yes, so that a
 * person is asked.
 */
export const readBudget = (left = 1_000_000) => ({ left });

type State = "start" | "dot" | "parent" | `${"start" | "dot"}[${"" | "x" | "."}`;

/** One more letter. Nothing is returned when the text cannot become `..` any more. */
function after(state: State, letter: string): State | undefined {
  if (letter === "\\") return state; // Comes only out of `{Z..a}`, and the tools drop it.
  if (state === "parent") return undefined;
  if (state === "start" || state === "dot") {
    if (letter === "[") return `${state}[`;
    return letter !== "." ? undefined : state === "start" ? "dot" : "parent";
  }
  // Inside a class. With a dot in it, it counts as a dot: `[z-a.]` is one, and which others are is not worth the rules.
  const [before, seen] = state.split("[") as ["start" | "dot", "" | "x" | "."];
  if (seen === "" && (letter === "!" || letter === "^")) return undefined;
  if (letter === "]" && seen === ".") return before === "start" ? "dot" : "parent";
  if (letter === "]" && seen === "x") return undefined;
  return letter === "." || seen === "." ? `${before}[.` : `${before}[x`;
}

/** `{a..e}`: every letter between the two, with the signs that stand between `Z` and `a`. */
function letters(body: string): string[] | undefined {
  const ends = body.length < 20 ? /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.-?\d+)?$/.exec(body) : null;
  if (!ends) return undefined;
  const [from, to] = [ends[1]!.charCodeAt(0), ends[2]!.charCodeAt(0)].sort((a, b) => a - b) as [number, number];
  return Array.from({ length: to - from + 1 }, (_, i) => String.fromCharCode(from + i));
}

/** For a text without a slash or a backslash; with one of them acp.ts lets only plain names pass. */
export function spellsParent(text: string, budget = readBudget()): boolean {
  const step = () => {
    if (--budget.left < 0) throw new Error("too long to read");
  };

  /**
   * The choices of the brace that opens at `open`, and where it ends. One without a comma is an ordinary letter, and so
   * is a `}` before the first comma: `{x},.}` is `x}` or `.`.
   */
  function choices(part: string, open: number): { parts: string[]; end: number } | undefined {
    const parts: string[] = [];
    let depth = 0;
    let from = open + 1;
    for (let i = from; i < part.length; i++) {
      step();
      const letter = part[i];
      if (letter === "{") depth++;
      else if (letter === "}" && depth > 0) depth--;
      else if (letter === "," && depth === 0) {
        parts.push(part.slice(from, i));
        from = i + 1;
      } else if (letter === "}") {
        const range = parts.length === 0 ? letters(part.slice(from, i)) : undefined;
        if (range) return { parts: range, end: i };
        if (parts.length > 0) return { parts: [...parts, part.slice(from, i)], end: i };
      }
    }
    return undefined;
  }

  function read(part: string, begin: Set<State>): Set<State> {
    let states = begin;
    for (let i = 0; i < part.length && states.size > 0; i++) {
      step();
      const brace = part[i] === "{" ? choices(part, i) : undefined;
      const next = new Set<State>();
      if (brace) {
        for (const one of brace.parts) for (const state of read(one, states)) next.add(state);
        i = brace.end;
      } else {
        for (const state of states) {
          const then = after(state, part[i]!);
          if (then) next.add(then);
        }
      }
      states = next;
    }
    return states;
  }

  try {
    return read(text, new Set<State>(["start"])).has("parent");
  } catch {
    return true;
  }
}
