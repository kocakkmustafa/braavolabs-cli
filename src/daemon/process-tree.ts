import { execFileSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";

/** Ends a process and everything it started, also what moved into a group of its own. */
export function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    // No groups and no `ps` there. By its whole path: Windows would first look for a program of that name in the folder this one stands in.
    try { execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { timeout: 5_000, stdio: "ignore", windowsHide: true }); }
    catch { /* gone, or only the program itself can be ended */ }
    child.kill("SIGKILL");
    return;
  }
  const all = [child.pid];
  try {
    const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] })
      .trim().split("\n").map(row => row.trim().split(/\s+/).map(Number));
    for (let i = 0; i < all.length; i++) for (const [pid, parent] of rows) if (parent === all[i] && !all.includes(pid)) all.push(pid);
  } catch { /* no process list here: the group below is all there is */ }
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* no group, or gone */ }
  for (const pid of all) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}
