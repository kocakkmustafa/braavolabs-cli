/** A person moves the chats of one computer to another one, with the real commands and daemons. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../../exit-codes";
import { builtCli, modelTurn, world, type World } from "./harness";

let cli: ReturnType<typeof builtCli>, at: World;
beforeAll(async () => { cli = builtCli(); at = await world(({ path }) => (path.endsWith("/chat/completions") ? modelTurn("A made-up answer.") : undefined)); }, 90_000);
afterAll(async () => { await at?.close(); cli?.remove(); });
const env = { BRAAVO_CHAT_MOVE: "1" };

describe("journey: the chats move to a new computer", () => {
  it("exports beside a running daemon, looks, asks, adds, and the new daemon shows the same", async () => {
    const old = cli.computer(at), fresh = cli.computer(at), file = join(old.home, "chats.jsonl");
    const key = "madeUpKeyWithoutAnyShape"; // only its exact value can be known
    const ok = async (pc: typeof old, args: string[], o = {}) => { const r = await pc.run(args, { env, ...o }); expect(r.status, args.join(" ") + r.stderr + r.stdout).toBe(EXIT.OK); return r.stdout; };
    const shown = async (pc: typeof old) => {
      const { conversations } = JSON.parse(await ok(pc, ["chat", "list", "--json"]));
      return Promise.all(conversations.map(async (c: { id: string }) => JSON.parse(await ok(pc, ["chat", "show", c.id, "--json"]))));
    };
    await ok(old, ["keys", "add", "openai"], { env: { BRAAVO_KEY: key } });
    await ok(old, ["daemon", "start"]);
    try {
      await ok(old, ["chat", "Where do I put the tea?", "--model", "OLLAMA/made-up"]);
      await ok(old, ["chat", `And the cups? ${key}`, "--continue", "last"]);

      // Without the switch the words mean what they meant before.
      expect((await old.run(["chat", "export", "--all", "--out", file])).status).toBe(EXIT.USAGE);
      expect((await old.run(["help"])).stdout).not.toContain("chat import");
      expect(await ok(old, ["help"])).toContain("chat import <file>");

      expect(await ok(old, ["chat", "export", "--all", "--out", file])).toContain("Chats: 1, messages: 4.");
      expect(readFileSync(file, "utf8")).toContain("And the cups? [redacted]");
      expect(readFileSync(file, "utf8")).not.toContain(key);
      expect(readFileSync(file, "utf8")).not.toContain(readFileSync(join(old.home, ".braavo", "daemon", "token"), "utf8").trim());
      const again = await old.run(["chat", "export", "--all", "--out", file], { env });
      expect([again.status, again.stderr]).toEqual([EXIT.GENERAL, expect.stringContaining("exists already")]);

      // Nobody there to ask: nothing is added. A no: the same. A yes adds.
      expect((await fresh.run(["chat", "import", file], { env })).status).toBe(EXIT.CONFIRMATION_REQUIRED);
      expect(await ok(fresh, ["chat", "import", file], { answers: [[/Add the missing chats\?/, "n"]] })).toContain("Nothing was added.");
      expect(existsSync(join(fresh.home, ".braavo", "braavo.db"))).toBe(false);
      const added = await ok(fresh, ["chat", "import", file], { answers: [[/Add the missing chats\?/, "y"]] });
      expect(added).toContain("Missing here: 1.");
      expect(added).toContain("Chats added: 1, messages: 4.");
      expect(JSON.parse(await ok(fresh, ["chat", "import", file, "--yes", "--json"]))).toMatchObject({ chats: 1, here: 1, missing: 0, added: 0 });

      await ok(fresh, ["daemon", "start"]);
      const there = await shown(fresh);
      expect(there).toEqual(JSON.parse(JSON.stringify(await shown(old)).replaceAll(key, "[redacted]")));
      expect(there[0].messages).toHaveLength(4);
      const running = await fresh.run(["chat", "import", file, "--yes"], { env });
      expect([running.status, running.stderr]).toEqual([EXIT.GENERAL, expect.stringContaining("The daemon is running.")]);
      await ok(fresh, ["chat", "And the spoons?", "--continue", "last"]);
      expect((await shown(fresh))[0].messages).toHaveLength(6);
    } finally { await old.run(["daemon", "stop"]); await fresh.run(["daemon", "stop"]); }
  }, 120_000);
});
