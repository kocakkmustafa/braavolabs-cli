import ts from "typescript";
import * as gatewayStore from "../daemon/gateway-store";
import { daemonPaths } from "../daemon/lifecycle";
import * as usageOutbox from "../daemon/usage-outbox";

const modules: Record<string, unknown> = { "./daemon/gateway-store": gatewayStore, "./daemon/usage-outbox": usageOutbox };

/**
 * For tests that run one command case of braavo.ts by itself: the actual function that ends the access of other tools,
 * with the actual modules it loads, on the files of a throw-away folder (never those of the person who runs the tests).
 */
export function accessEnd(source: ts.SourceFile, root: string) {
  const actual = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "endAccessOfOthers");
  if (!actual) throw Error("Missing actual endAccessOfOthers");
  return {
    source: actual.getText(source),
    // A script of node:vm has no import() of its own.
    imports: [/\bimport\(/g, "loadModule("] as const,
    scope: {
      daemonPaths: () => daemonPaths(root),
      loadModule: async (name: string) => { if (!modules[name]) throw Error("Not given to this test: " + name); return modules[name]; },
    },
  };
}
