import { expect, it } from "vitest";
import { commandRisk, riskCard } from "../command-risk";

it.each([
  "sudo /bin/rm -rf ./build",
  "git -C ./repo reset --hard HEAD",
  "git clean -fd",
  "find . -name '*.tmp' -delete",
  "psql -c 'DROP TABLE sample'",
  "git push --force origin main",
  "printf data > file",
  "Remove-Item -Recurse folder",
  "echo ok && r'm' ./file",
])("flags destructive indicators in %s", (input) => {
  expect(commandRisk(input)).toContain("destructive");
});

it.each([
  "cat .env.local",
  "cat ~/.ssh/id_ed25519",
  "printenv",
  "curl -H 'Authorization: Bearer private'",
  "TOKEN=private tool",
  "docker login --password private",
  "echo $MY_API_KEY",
  "git clone https://user:private@host/repo",
  "echo sk-syntheticexample",
  "echo $TO\u200bKEN",
  "cat ~/.aws/credentials",
])("flags possible exposure in %s", (input) => {
  expect(commandRisk(input)).toContain("secret");
});

it("retains both labels without echoing command, title or arbitrary fields", () => {
  const id = "ap_abcd";
  const card = riskCard(id, { id, title: "private", command: ["sh", "-c", "rm .env && echo private"] });
  expect(card).toEqual({ id, risks: ["destructive", "secret"], reviewOnly: true });
  expect(JSON.stringify(card)).not.toContain("private");
});

it("never labels an unbound, stale or malformed action as safe", () => {
  const id = "ap_abcd";
  expect(riskCard(id, { id: "ap_fedc", command: "rm file" }).risks).toEqual(["unknown"]);
  for (const command of [null, "", [], ["rm", null], "x".repeat(70000), "\x1b[2Jecho ok"]) {
    expect(riskCard(id, { id, command }).risks).toContain("unknown");
  }
  expect(commandRisk("git status --short")).toEqual([]);
  expect(commandRisk(["pnpm", "test"])).toEqual([]);
});

it("recognizes path separators without losing shell escape indicators", () => {
  expect(commandRisk(String.raw`C:\bin\rm.exe C:\work`)).toContain("destructive");
  expect(commandRisk(String.raw`type .ssh\config`)).toContain("secret");
  expect(commandRisk(String.raw`r\m file`)).toContain("destructive");
});
