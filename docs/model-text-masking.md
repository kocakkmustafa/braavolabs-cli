# Personal data in text for a model (EK1-06)

Switch `BRAAVO_MODEL_TEXT_MASKING=1`, off by default. Off: every request is byte for byte what it was. It is read by the program
that makes the call: set it for `braavo direct`, `braavo local`, `braavo code` and for `braavo daemon`. `braavo daemon install`
writes it into the LaunchAgent when it is set during the install; an agent installed before keeps running without it.

Questions that go through the server (`braavo ask`, `braavo company` runs there) are the server's own, with its own switch.

## What happens
Before a request leaves for a language model, values found by their shape are replaced by marks: `[EMAIL_3f9a01bc_1]`, and the same
with `PHONE`, `IBAN`, `CARD` and `ID`. The eight signs are chance, drawn once by each running program, and say nothing about the
value: who writes a page or a file cannot guess a mark, and `rows[email_1]` in a code is none. The same value gets the same mark
within one request. In the answer, and in the arguments of the tool calls the model asks for, marks become values again, so the
person and the tools see the real ones, also while the answer is still arriving. One line in the system prompt tells the model to
use the marks as they stand. A tool result that is JSON stays JSON.

It covers the system prompt, all messages, tool results and earlier tool calls: `braavo direct`, `braavo local`, `braavo fix` and
`braavo monitor` with their direct or local model, and every model call of the daemon and of `braavo code` (chat, routines, tasks,
goals, repair, the second model's review), for every provider, also a local one (its address may be on another machine). The table of
marks exists only in memory for that one request; it is neither stored nor logged. A provider that repeats the request in an error
repeats marks. A budget or reservation is measured on the text that is sent. Code: `src/core/personal-data.ts` (the detector, the
same file in the desktop app, after the platform's), `src/core/model-text.ts` (a request).

The eight signs are the same from one request to the next; when they already stand in a text of the request, new ones are drawn. So a mark
copied from an earlier conversation stands for nothing. One that a text hides in a code (`\u005bEMAIL_…`) is not noticed: a model that
decodes and repeats it would name a value of its own request. Masking does not stop what a model does with a hostile text.

A mark always stands for a whole value, because a model that writes to a cut address writes to somebody else. Where the begin or
the end of a value is not certain, the value is left as it is and goes to the model.

## What is found
- e-mail addresses made of letters, digits and `. _ + -`, with a domain that ends in letters;
- phone numbers
  - with `+` or `00`: countries with one fixed length (Turkey, USA and Canada, UK, France, Spain, Netherlands, Poland and others, the
    list `NATIONAL` in the code) in any grouping; other countries only as code, one short area code and one block (`+49 30 1234567`);
  - Turkish with the 0 or with 90, or a mobile number in groups (`532 123 45 67`); North American, French and British in their usual
    groups; any other number of ten or eleven digits in one piece that starts with 0;
- IBANs of the countries in the registry, with a correct checksum;
- payment cards that start with 2 to 6, of 13 to 19 digits in one piece or in the usual groups, with a correct check digit;
- Turkish identity numbers with correct check digits.

## What is NOT found
Nobody may promise more than the list above.
- names, user names, postal addresses, birth dates, health or other free descriptions of a person;
- identity, passport, tax and customer numbers of other countries; bank account numbers that are no IBAN; IP addresses;
- e-mail addresses with other characters in the name (`o'brien@`, `a&b@`, `a!b@`, `a#b@`), two addresses with only a hyphen between, in quotes, on a bare IP, or glued to more
  text; with a letter written as a code (`ay\u015fe@`, `m&uuml;ller@`), a sign written as a code (`john&#95;doe@`), a backslash of Markdown (`mary\_ann@`),
  a tag (`ada.<wbr>lovelace@`) or a hidden character inside (signs of the writing direction too), broken or coded by raw mail (`=3D`, a line before it that ends with `=`), glued to a word of another script; with the full-width `＠`; right
  before a word with a capital and only a point between (`ada@example.com.Please`), so also with a capital ending (`Ada@Firma.Com.Tr`); with
  an `@` before it; right behind a quote, plus, short dash or Markdown sign that touches a word (`name+'ada@…'`, `**Mail.**ada@…`, `Mail–ada@…`). The signs `|`, `=`, `/`, `?`, `{` and the backtick count as the end of
  what stands before: of `ops/eu@x.com` only `eu@x.com` becomes a mark;
- a number of another country with more digits behind a space, tab, bracket or dash (`+49 30 1234567–12`); a national number with an extension
  of up to four digits behind a dash (`0231 1234567-0`; but behind a number in pairs two digits count as a second line, `0212 123 45 67-68`, and `-9:00` as a time, with any dash, also a coded one); a national number in groups, other
  than a Turkish mobile one, with one more pair of digits behind the same sign (`0211 123 45 67 89`, also `0212 123 45 67 10 adet`),
  because longer German numbers look like that; British numbers with a digit less (`+44 800 123456`);
- service numbers abroad (`+90 444 …`, `+31 800 …`, `+61 13…`); IBANs with dashes or hard spaces, cards with points; numbers with
  narrow hard spaces (U+202F), double spaces or tabs inside; a mobile number without 0 right behind another group of digits, also with a short dash or `**` between
  (`10:00:01 532 123 45 67`, `1) 532 123 45 67`); two cards joined by a hyphen; numbers in the coding of web addresses (`%2B90532…`); or right behind a letter or `_` (`tel_0532…`);
- numbers in another shape: ten Turkish digits without the 0 and without spaces, German and other national numbers in groups, foreign
  numbers in more groups than above, a national number right behind its country code without `+`, digits written as words or in
  non-Latin digits, or split by a line break;
- values that are encoded: a percent sign and 40 or a JSON escape in place of the @ sign, base64;
- a value typed with one wrong digit (checksum), or cut in two, by another process or by a limit on length here;
- text that goes elsewhere: embeddings for the memory search (your own Ollama), web pages the daemon opens, connectors and MCP
  servers, and everything another coding program (Claude Code, Codex, Gemini and others) sends itself: one started by `braavo spawn` or
  a coder run, an employee from `braavo company hire-cli` with the tasks and memory it is given, and one that reads tasks, answers
  and memory through `braavo mcp serve`;
- `braavo direct` or `braavo local` started inside a command that the coder runs: such a command gets a clean environment, without
  this switch;
- the definitions of tools (names, descriptions, schemas), pictures, sound and files;
- text already sent before the switch was turned on.

## Side effects
- A number that only looks like one of these is masked too (about one in ten long ids that start with 2 to 6 passes the check digit
  of a card). The person sees no difference, but the model cannot calculate with it or judge it ("is this address valid?").
- In a shell command a value with spaces or brackets needs quotes around its mark. The model is told so; the approval shows the
  command as it runs.
- A value that stood as a bare number in JSON comes back as text when the model repeats it; a tool that insists on a number refuses it.
- In plain text a backslash and n, r or t right before an address reads as a line end: `CORP\nancy@…` would give `ancy@…`. JSON text,
  where this is right, is far more common.
- A decimal behind a comma or a part of a list in one piece can look like a number of ten, eleven or 13 to 19 digits.
- Digits in one piece that go on like a hash (`05321234567e13d…`: letters a to f and then a digit, or eight such signs), the short hashes in the `index` line of a
  diff, UUIDs, and 14 digits that are a date and a time (`20261224000400`) get no mark, so that code and diffs stay as they are; a number written like that stays too.
- An address right behind `=` that begins like a sign of raw mail (`to=42ada@x.com`, `email=DEniz@x.com`: most hexadecimal pairs) and one with a name of Chinese,
  Japanese or Thai signs and Latin letters or digits together (`李四1@163.com`) get no mark.
- The plus sign of an added line in a diff and a number of the right length behind it (`+4294967295`) read as an international number. The reviewer of
  the command line gets a space between them; another model that reads such a diff sees a mark there.
- A package with its version (`next@15.0.0-canary.beta`) and a label of Kotlin (`this@Example`, `super@`, `return@` before a capital) are no addresses.
- A national number with a dash and a second one that is written in none of the shapes above (`0231 1234567-030 123456`) gets no mark at all.
- A short hash of digits only, outside the `index` line of a diff, can read as a foreign number together with what follows (`00657724 2026 roadmap`).
- A longer German number that begins like a Turkish mobile number or like a number in one piece becomes a mark for that part only
  (`0531 123 45 67 89`, `0301234567 89`), so does one in pairs with an extension of two digits behind a dash (`0231 123 45 67-12`, which looks
  like two Turkish lines), and so does one with a single digit more (`0211 123 4567 8`), with an extension behind a stroke or a dash
  with spaces (`0231 1234567 - 12`), or with a tag, a coded dash, or a coded space and an own 0
  behind the country code (`+39 <b>347 123 4567</b>`, `+33&nbsp;01 23 45 67 89`). `00` behind a price or a time is no prefix (`3,00 90 532 123 45 67`).
- Of a web address with a password (`https://user:pw@host.com`) the part `pw@host.com` becomes an e-mail mark.
- A Turkish number with 90 in front of letters (`902121234567abcd`), and the last group of an unclear foreign number behind a
  stroke (`+49 / 03012345678`), becomes a mark for these digits only.
- A mark that the model changes or invents stays visible as a mark, also in the arguments of a tool: a mail to it fails.
- A mark in the coding of web addresses (`%5BEMAIL_…%5D`) becomes the value in that coding. One that the model writes into a web
  address without it becomes the plain value: a `+` in it then reads as a space.
- It is no protection against hostile instructions in a page or file: a model that follows them can write a mark into a web address,
  and the value goes there, as it would without masking.
