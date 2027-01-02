import { phoneCodeEnabled } from "../forge/phone-code-syntax";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
/**
 * `braavo daemon install|uninstall` on macOS: a per-user LaunchAgent that keeps
 * `braavo daemon run` alive across logins (design §2, K4: agents run only on the
 * user's machine). No root, no system-wide daemon; the plist lives in
 * ~/Library/LaunchAgents and is loaded into the user's GUI domain so the login
 * keychain (BYOK keys) stays reachable.
 *
 * The plist carries no secrets, and of the environment only which of our own switches are on and the client ID of the
 * person's own GitHub App (not a secret):
 * the daemon reads its token and keys from ~/.braavo and the keychain itself. `exec`/fs are injected so
 * tests never touch the real launchctl.
 */

export const LAUNCHD_LABEL = "com.braavolabs.daemon";

export interface LaunchdDeps {
  home: string;
  uid: number;
  exec: (cmd: string, args: string[]) => void;
  writeFile: (path: string, data: string) => void;
  removeFile: (path: string) => void;
  exists: (path: string) => boolean;
  mkdir: (path: string) => void;
}

function defaultDeps(): LaunchdDeps {
  return {
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    exec: (cmd, args) => { execFileSync(cmd, args, { stdio: "ignore" }); },
    writeFile: (path, data) => writeFileSync(path, data, { mode: 0o644 }),
    removeFile: path => rmSync(path, { force: true }),
    exists: existsSync,
    mkdir: path => mkdirSync(path, { recursive: true }),
  };
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

/** The switches an install keeps: `sealed` and `receipts` count only with the relay. */
export interface ServiceSwitches { sealed?: boolean; receipts?: boolean; masking?: boolean; localAddress?: boolean; skillStore?: boolean; keyVault?: boolean; usageReports?: boolean; spendHolds?: boolean; callerIdentity?: boolean; phoneCode?: boolean; executor?: boolean; goalFinish?: boolean; githubClientId?: string }

/** What is switched on where `braavo daemon install` runs. Of a switch only on or off is kept, never its value. */
export const serviceSwitches = (env: NodeJS.ProcessEnv = process.env): Required<ServiceSwitches> => ({
  sealed: env.BRAAVO_SEALED_RELAY === "1", receipts: env.BRAAVO_RELAY_RECEIPTS === "1", masking: env.BRAAVO_MODEL_TEXT_MASKING === "1",
  localAddress: env.BRAAVO_LOCAL_ADDRESS === "1", skillStore: env.BRAAVO_SKILL_STORE === "1", keyVault: env.BRAAVO_KEY_VAULT === "1",
  usageReports: env.BRAAVO_USAGE_REPORTS === "1", spendHolds: env.BRAAVO_SPEND_HOLDS === "1", callerIdentity: env.BRAAVO_CALLER_IDENTITY === "1",
  phoneCode: phoneCodeEnabled(env), executor: env.BRAAVO_EXECUTOR === "1", goalFinish: env.BRAAVO_GOAL_FINISH === "1",
  githubClientId: (env.BRAAVO_GITHUB_CLIENT_ID ?? "").trim(),
});

type Target = { node: string; script: string; log: string; relay?: boolean } & ServiceSwitches;

/** The LaunchAgent: run in the foreground, restart only after a crash, log to the daemon log. */
export function renderPlist(o: Target): string {
  // launchd does not pass the shell's environment on: what protects the person's text must not get lost by an install.
  const env = [...(o.relay && o.sealed ? ["BRAAVO_SEALED_RELAY"] : []), ...(o.relay && o.receipts ? ["BRAAVO_RELAY_RECEIPTS"] : []), ...(o.masking ? ["BRAAVO_MODEL_TEXT_MASKING"] : []), ...(o.localAddress ? ["BRAAVO_LOCAL_ADDRESS"] : []), ...(o.skillStore ? ["BRAAVO_SKILL_STORE"] : []), ...(o.keyVault ? ["BRAAVO_KEY_VAULT"] : []),
    // Read by the daemon too: without them the service would report, reserve and sign unlike the terminal it was installed from.
    ...(o.usageReports ? ["BRAAVO_USAGE_REPORTS"] : []), ...(o.spendHolds ? ["BRAAVO_SPEND_HOLDS"] : []), ...(o.callerIdentity ? ["BRAAVO_CALLER_IDENTITY"] : []),
    ...(o.executor ? ["BRAAVO_EXECUTOR"] : []), ...(o.goalFinish ? ["BRAAVO_GOAL_FINISH"] : []),
    ...(o.relay && o.phoneCode ? ["BRAAVO_PHONE_CODE", "BRAAVO_WORK_COPIES"] : [])].map(name => [name, "1"]);
  if (o.githubClientId) env.push(["BRAAVO_GITHUB_CLIENT_ID", o.githubClientId]);
  const args = [o.node, o.script, "daemon", "run", ...(o.relay ? ["--relay"] : [])].map(a => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>${env.length ? `
  <key>EnvironmentVariables</key>
  <dict>${env.map(([name, value]) => `
    <key>${name}</key>
    <string>${xml(value)}</string>`).join("")}
  </dict>` : ""}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${xml(o.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(o.log)}</string>
</dict>
</plist>
`;
}

/**
 * Homebrew's real node path carries the version (…/Cellar/node/26.9.0/bin/node) and
 * disappears on `brew upgrade`; its `<prefix>/bin/node` link survives upgrades.
 */
export function stableNodePath(execPath: string, exists: (path: string) => boolean = existsSync): string {
  const m = /^(.*)\/Cellar\/node(?:@[^/]+)?\/[^/]+\/bin\/node$/.exec(execPath);
  return m && exists(`${m[1]}/bin/node`) ? `${m[1]}/bin/node` : execPath;
}

export interface InstallPlan { path: string; plist: string; label: string; domain: string }

export function planInstall(o: Target, deps: Pick<LaunchdDeps, "home" | "uid"> = defaultDeps()): InstallPlan {
  return { path: plistPath(deps.home), plist: renderPlist(o), label: LAUNCHD_LABEL, domain: `gui/${deps.uid}` };
}

/** Write the plist and (re)load it. Re-running replaces an older install in place. */
export function install(o: Target, partial: Partial<LaunchdDeps> = {}): InstallPlan {
  const deps = { ...defaultDeps(), ...partial };
  const plan = planInstall(o, deps);
  deps.mkdir(join(deps.home, "Library", "LaunchAgents"));
  if (deps.exists(plan.path)) {
    try { deps.exec("launchctl", ["bootout", `${plan.domain}/${plan.label}`]); } catch { /* not loaded */ }
  }
  deps.writeFile(plan.path, plan.plist);
  deps.exec("launchctl", ["bootstrap", plan.domain, plan.path]);
  return plan;
}

/** Unload and remove; returns false when nothing was installed. */
export function uninstall(partial: Partial<LaunchdDeps> = {}): boolean {
  const deps = { ...defaultDeps(), ...partial };
  const path = plistPath(deps.home);
  if (!deps.exists(path)) return false;
  try { deps.exec("launchctl", ["bootout", `gui/${deps.uid}/${LAUNCHD_LABEL}`]); } catch { /* already unloaded */ }
  deps.removeFile(path);
  return true;
}
