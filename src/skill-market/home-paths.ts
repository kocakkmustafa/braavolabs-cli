/**
 * MAL-12: a home path names the person who made the run. The name is replaced, the rest of the path stays readable.
 * Known forms: /Users/<name>, /home/<name>, C:\Users\<name>, also inside a longer path, with doubled or mixed slashes.
 */

/** One sign of a name; "\ " is an escaped space. */
const SIGN = String.raw`(?:\\ |[^\\/\s"'${"`"}<>|:*?,;()[\]{}«»])`;
/** Already a placeholder: $USER, %USERNAME%, "..", "...". */
const PLACEHOLDER = String.raw`(?!\$|%\w+%|\.{1,3}(?![\w-]))`;
/** Folders that belong to nobody, and a source file in a project's own folder "Users" or "home". */
const NOBODY = String.raw`(?!(?:Shared|Public|Default|All Users)(?![\w.-])|[\w-]+\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|cs|java|kt|go|php|html?|s?css|json|mdx?)(?![\w\\/.-]))`;
/** Up to the next separator; the full stop that ends a sentence is no part of it. */
const NAME = `${PLACEHOLDER}${NOBODY}${SIGN}+(?<!\\.)`;

const HOMES: RegExp[] = [
  // Windows names can hold spaces: known in a longer path, or between quotes.
  /([A-Za-z]:[\\/]{1,4}Users[\\/]{1,4})(?!(?:Public|Default|All Users)[\\/])[^\\/\s"'`<>|:*?%$«]{1,64}(?: [^\\/\s"'`<>|:*?«]{1,64}){1,3}(?=[\\/])/gi,
  /((["'`])[A-Za-z]:[\\/]{1,4}Users[\\/]{1,4})(?!(?:Public|Default|All Users)\2)[^\\/\n"'`<>|:*?%$«]{1,64}(?=\2)/gi,
  new RegExp(String.raw`([A-Za-z]:[\\/]{1,4}Users[\\/]{1,4})${NAME}`, "gi"),
  // "/users/" in small letters is an address of an API.
  new RegExp(String.raw`([\\/]Users[\\/]{1,4})${NAME}`, "g"),
  // "home" is also a page, or a folder of a project: only in a path that starts at the root, and not in a web address.
  new RegExp(
    String.raw`(/home(?<=(?:^|[^\w.@/-]|file://[\w.-]{0,64})(?:\\?/[\w.@-]{1,64}){0,12}\\?/home)[\\/]{1,4})${NAME}`,
    "g",
  ),
  // A path written with dashes, as some tools name a project's folder.
  /((?<![\w.-])-Users-)[^\s\\/"'`«-]+(?=-)/g,
];

export const hideHomes = (text: string, mask: string): string =>
  HOMES.reduce((out, home) => out.replace(home, (_found, before: string) => before + mask), text);
