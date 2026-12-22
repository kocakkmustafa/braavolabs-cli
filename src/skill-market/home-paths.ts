/**
 * MAL-12: a home path names the person who made the run. The name is replaced, the rest of the path stays readable.
 * Known forms: /Users/<name>, /home/<name>, C:\Users\<name> and network paths, also inside a longer path, with doubled or
 * escaped slashes. A path is read once, from its first home on: "Users" or "home" further down is a folder of a project.
 */

/** Signs that end a path in a text. */
const END = "\\s\"'`<>|:*?,;&=()[\\]{}«»";
/** One sign of a name; "\ " is an escaped space. */
const SIGN = String.raw`(?:\\ |[^\\/${END}])`;
/** Already a placeholder: $USER, %USERNAME%, "..", "...". */
const PLACEHOLDER = String.raw`(?!\$|%\w+%|\.{1,3}(?![\w-]))`;
/** Folders that belong to nobody, and a source file in a project's own folder "Users" or "home". */
const NOBODY = String.raw`(?!(?:Shared|Public|Default|All Users)(?![\w.-])|[\w-]+\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|cs|java|kt|go|php|html?|s?css|json|mdx?)(?![\w\\/.-]))`;
/** Up to the next separator; the full stop that ends a sentence is no part of it. */
const NAME = `${PLACEHOLDER}${NOBODY}${SIGN}+(?<!\\.)`;
/** On Windows a name can hold spaces. Each further word starts with a capital, so that no text after a path is taken. */
const WORDS = String.raw`[^\\/${END}$%]{1,64}(?: [\p{Lu}\p{Lo}][\p{L}\p{M}\d.-]{0,64}){1,3}`;
const DRIVE = String.raw`[A-Za-z]:[\\/]{1,4}[Uu][Ss][Ee][Rr][Ss]`;
const WINDOWS_REST = String.raw`((?:[\\/][^${END}]*)?)`;
/** "\n" as two signs, in a JSON text, ends a path here. */
const REST = String.raw`((?:\\?/(?:\\[ /]|[^\\${END}])*)?)`;

/**
 * Where a path from the root starts: not in a relative path ("src/home/hero"), a web address or a route ("#/home/x").
 * Also behind an option (-I/home/x), curl's " @", "\n" as two signs, a variable, a remote address and a macOS volume.
 */
const START = String.raw`(?:^|[^\w.@/#»)\]}-]|(?<![\w-])-[A-Za-z]|[ \t]@|\\[nrt]|\$\w{1,40}|\$\{\w{1,40}\}|(?<![\w+.-])(?!https?:)[A-Za-z][\w+.-]{1,20}:///?[\w.@:-]{0,100}|/Volumes/[^/\n]{1,64})`;

/** Groups: what stands before the name, and the rest of the path. */
const HOMES: RegExp[] = [
  new RegExp(String.raw`(${DRIVE}\\{1,4})(?!All Users)${WORDS}(?=\\)${WINDOWS_REST}`, "gu"),
  new RegExp(`(${DRIVE}/{1,4})(?!All Users)${WORDS}(?=/)${WINDOWS_REST}`, "gu"),
  new RegExp(String.raw`((?<=["'${"`"}])${DRIVE}[\\/]{1,4})(?!All Users)${WORDS}(?=["'${"`"}])()`, "gu"),
  new RegExp(String.raw`(${DRIVE}[\\/]{1,4})${NAME}${WINDOWS_REST}`, "g"),
  // \Users\x, \\server\c$\Users\x, \\wsl.localhost\Ubuntu\home\x
  new RegExp(
    String.raw`((?<![\w.\\-])(?:\\{1,4}Users|\\{2,4}(?:[\w.$-]{1,64}\\{1,4}){1,3}(?:Users|home))\\{1,4})${NAME}${WINDOWS_REST}`,
    "g",
  ),
  // "/users/" in small letters is an address of an API.
  new RegExp(
    String.raw`(/(?:Users|home)(?<=${START}(?:\\?/[\w.@-]{1,64}){0,12}\\?/(?:Users|home))(?:\\?/){1,4})${NAME}${REST}`,
    "g",
  ),
  // A path written with dashes, as some tools name a project's folder; a dash in the name itself cannot be told apart.
  /((?:(?<![\w.-])-Users|(?<=[\\/])(?:-home|[A-Za-z]--Users))-)[^\s\\/"'`«-]+(?=-)()/g,
];

/** `rest` judges what follows the name in the same path. */
export const hideHomes = (text: string, mask: string, rest: (path: string) => string): string =>
  HOMES.reduce(
    (out, home) => out.replace(home, (_found, before: string, after: string) => before + mask + rest(after)),
    text,
  );
