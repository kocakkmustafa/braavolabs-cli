import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  description: string;
  dependencies: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
const installed = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }).sort();

/** The names in the bullet list of the README section "Runtime dependencies". */
function listed(): string[] {
  const section = readme.split(/^### Runtime dependencies$/m)[1]?.split(/^##/m)[0] ?? "";
  return [...section.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]!).sort();
}

describe("runtime dependencies in the published texts", () => {
  it("the README lists exactly the ones package.json installs", () => {
    expect(listed()).toEqual(installed);
  });

  it("the package description names exactly the same", () => {
    const named = /Runtime dependencies: (.+?)\. /.exec(pkg.description)?.[1]?.split(", ").sort();
    expect(named).toEqual(installed);
  });
});
