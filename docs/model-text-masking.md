# Personal data in text for a model (EK1-06)

Switch `BRAAVO_MODEL_TEXT_MASKING=1`, off by default. Off: every request is byte for byte what it was. It is read by the program
that makes the call: set it for `braavo direct`, `braavo local`, `braavo code` and for `braavo daemon`. `braavo daemon install`
writes it into the LaunchAgent when it is set during the install; an agent installed before keeps running without it.

Questions that go through the server (`braavo ask`, `braavo company` runs there) are the server's own, with its own switch.

## What happens
Before a request leaves for a language model, values found by their shape are replaced by marks: `[EMAIL_1]`, `[PHONE_1]`,
`[IBAN_1]`, `[CARD_1]`, `[ID_1]`. The same value gets the same mark within one request. In the answer, and in the arguments of the
tool calls the model asks for, marks become values again, so the person and the tools see the real ones, also while the answer is
still arriving. One line in the system prompt tells the model to use the marks as they stand. If the text already holds such marks,
others are used (`[EMAIL_3f9a01bc_1]`), and always when the model can ask for tools, because `rows[email_1]` is also ordinary code. The
eight signs are chance and say nothing about the value.

It covers the system prompt, all messages, tool results and earlier tool calls: `braavo direct`, `braavo local`, `braavo fix` and
`braavo monitor` with their direct or local model, and every model call of the daemon and of `braavo code` (chat, routines, tasks,
goals, repair, the second model's review), for every provider, also a local one (its address may be on another machine). The table of
marks exists only in memory for that one request; it is neither stored nor logged. A provider that repeats the request in an error
repeats marks. A budget or reservation is measured on the text that is sent. Code: `src/core/personal-data.ts` (the detector, the
same file in the desktop app, after the platform's), `src/core/model-text.ts` (a request).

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
- e-mail addresses with other characters in the name (`o'brien@`, `a&b@`), in quotes, on a bare IP, or glued to more text;
- numbers in another shape: ten Turkish digits without the 0 and without spaces, German and other national numbers in groups, foreign
  numbers in more groups than above, a national number right behind its country code without `+`, digits written as words or in
  non-Latin digits, or split by a line break; a number with a plus sign glued before it that is no foreign phone number, as in an added
  line of a diff (`+05321234567`); the coder's review of a change does find those;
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
- A mark that the model changes stays visible as a mark. One it invents does too, unless it is the mark of a value in this request:
  then the value stands there.
- It is no protection against hostile instructions in a page or file: a model that follows them can write a mark into a web address,
  and the value goes there, as it would without masking.
