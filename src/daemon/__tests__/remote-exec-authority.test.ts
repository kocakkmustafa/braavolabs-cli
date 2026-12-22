import { describe, expect, it } from "vitest";
import { decideRemoteExec, RemoteExecGate, type RemoteExecGrant } from "../remote-exec-authority";

// BRA-450 EK2-04: every negative case is "the command does not run". Synthetic ids only.
const COMPUTER = "11111111-1111-4111-8111-111111111111";
const EFFECT = { effectId: "22222222-2222-4222-8222-222222222222", effectHash: "opaque-server-hash-1" };
const NOW = 1_800_000_000_000;
const ctx = { now: NOW, computerId: COMPUTER, effect: EFFECT };
const grant = (over: Partial<RemoteExecGrant> = {}): RemoteExecGrant => ({
  mode: "execute", kind: "ssh", ...EFFECT, computerId: COMPUTER, target: "deploy@build.example", operations: ["uptime"], expiresAt: NOW + 60_000, ...over,
});
const dgrant = (over: Partial<RemoteExecGrant> = {}) => grant({ kind: "docker", target: "web", operations: ["docker exec web ls /app"], ...over });
const reason = (d: ReturnType<typeof decideRemoteExec>) => (d.remote && !d.allow ? d.reason : d.remote ? "ALLOW" : "LOCAL");
const SSH = "ssh deploy@build.example uptime";

describe("remote execution authority", () => {
  it("leaves local commands alone", () => {
    expect(decideRemoteExec("npm test", undefined, ctx)).toEqual({ remote: false });
    expect(decideRemoteExec("git commit -m fix", undefined, ctx)).toEqual({ remote: false });
  });

  it("allows exactly the granted ssh target and operation", () => {
    expect(decideRemoteExec(SSH, grant(), ctx)).toMatchObject({ remote: true, allow: true, kind: "ssh", target: "deploy@build.example", operation: "uptime" });
    expect(decideRemoteExec('ssh deploy@build.example "uptime"', grant(), ctx)).toMatchObject({ allow: true });
  });

  it("allows exactly the granted docker exec, and only for the same tool", () => {
    expect(decideRemoteExec("docker exec web ls /app", dgrant(), ctx)).toMatchObject({ allow: true, kind: "docker" });
    expect(reason(decideRemoteExec("podman exec web ls /app", dgrant(), ctx))).toBe("operation_not_granted");
  });

  it("read-only is never execution", () => {
    expect(reason(decideRemoteExec(SSH, grant({ mode: "read" }), ctx))).toBe("read_only_not_execution");
    expect(reason(decideRemoteExec("docker exec web ls /app", dgrant({ mode: "read" }), ctx))).toBe("read_only_not_execution");
    // a run location readback or any non-grant object is not a grant
    expect(reason(decideRemoteExec(SSH, { executionHost: "server", status: "RUNNING" }, ctx))).toBe("grant_malformed");
    expect(reason(decideRemoteExec(SSH, undefined, ctx))).toBe("no_grant");
    expect(reason(decideRemoteExec(SSH, null, ctx))).toBe("no_grant");
  });

  it("refuses a malformed, expired, foreign, mismatched or wrong-kind grant", () => {
    expect(reason(decideRemoteExec(SSH, grant({ effectHash: "" }), ctx))).toBe("grant_malformed");
    expect(reason(decideRemoteExec(SSH, grant({ operations: [] }), ctx))).toBe("grant_malformed");
    expect(reason(decideRemoteExec(SSH, grant({ effectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".toUpperCase() }), ctx))).toBe("grant_malformed");
    expect(reason(decideRemoteExec(SSH, grant({ expiresAt: NOW }), ctx))).toBe("expired");
    expect(reason(decideRemoteExec(SSH, grant({ computerId: "33333333-3333-4333-8333-333333333333" }), ctx))).toBe("wrong_computer");
    expect(reason(decideRemoteExec("docker exec web ls /app", grant(), ctx))).toBe("wrong_kind");
  });

  it("binds the grant to the effect the server dispatched", () => {
    expect(reason(decideRemoteExec(SSH, grant({ effectHash: "tampered" }), ctx))).toBe("effect_mismatch");
    expect(reason(decideRemoteExec(SSH, grant({ effectId: "44444444-4444-4444-8444-444444444444" }), ctx))).toBe("effect_mismatch");
    expect(reason(decideRemoteExec(SSH, grant(), { ...ctx, effect: { ...EFFECT, effectHash: "other" } }))).toBe("effect_mismatch");
  });

  it("refuses another target or operation, and a wider command than granted", () => {
    expect(reason(decideRemoteExec("ssh root@build.example uptime", grant(), ctx))).toBe("target_not_granted");
    expect(reason(decideRemoteExec("ssh deploy@other.example uptime", grant(), ctx))).toBe("target_not_granted");
    expect(reason(decideRemoteExec("ssh -p 2222 deploy@build.example uptime", grant(), ctx))).toBe("target_not_granted");
    expect(reason(decideRemoteExec("ssh deploy@build.example reboot", grant(), ctx))).toBe("operation_not_granted");
    expect(reason(decideRemoteExec('ssh -l "deploy -p 2222" host uptime', grant({ target: "-l deploy -p 2222 host" }), ctx))).toBe("unsupported_syntax");
    expect(reason(decideRemoteExec('ssh deploy@build.example "uptime; reboot"', grant(), ctx))).toBe("operation_not_granted");
    expect(reason(decideRemoteExec("docker exec web rm -rf /app", dgrant(), ctx))).toBe("operation_not_granted");
    expect(reason(decideRemoteExec("docker exec db ls /app", dgrant(), ctx))).toBe("target_not_granted");
  });

  it("a newline inside quotes is never folded into a granted operation", () => {
    expect(reason(decideRemoteExec("ssh deploy@build.example 'echo\nreboot'", grant({ operations: ["echo reboot"] }), ctx))).toBe("unsupported_syntax");
  });

  it("refuses open-ended or tunnelling ssh regardless of the grant (reason is structural)", () => {
    const cases: Array<[string, string]> = [
      ["ssh deploy@build.example", "no_remote_command"],
      ["ssh -L 8080:localhost:80 deploy@build.example uptime", "forbidden_option"],
      ["ssh -o ProxyCommand=x deploy@build.example uptime", "forbidden_option"],
      ["ssh -F cfg deploy@build.example uptime", "forbidden_option"],
      ["ssh -i key deploy@build.example uptime", "forbidden_option"],
      ["ssh -J jump deploy@build.example uptime", "forbidden_option"],
      ["ssh -N deploy@build.example", "forbidden_option"],
      ["ssh -p2222 deploy@build.example uptime", "forbidden_option"],
      ["ssh deploy@build.example -oProxyCommand=x uptime", "forbidden_option"],
    ];
    for (const [c, why] of cases) {
      // grants that match the visible target and operation as closely as possible: only the structure can refuse
      for (const g of [grant(), grant({ target: c.replace(/^ssh /, ""), operations: ["uptime"] }), undefined]) expect(reason(decideRemoteExec(c, g, ctx))).toBe(why);
    }
  });

  it("refuses privileged docker shapes regardless of the grant (reason is structural)", () => {
    const cases: Array<[string, string]> = [
      ["docker run --privileged alpine sh", "forbidden_option"],
      ["docker run -v /:/host alpine ls", "forbidden_option"],
      ["docker run --network=host alpine ls", "forbidden_option"],
      ["docker run -d alpine ls", "forbidden_option"],
      ["docker -H tcp://x:2375 exec web ls", "forbidden_option"],
      ["docker exec -it web sh", "forbidden_option"],
      ["docker run --mount type=bind,src=/,dst=/h alpine ls", "forbidden_option"],
      ["docker exec web cat /var/run/docker.sock", "forbidden_option"],
      ["docker run alpine", "no_remote_command"],
      ["docker build .", "operation_forbidden"],
      ["docker cp web:/x .", "operation_forbidden"],
      ["docker exec web sh -c 'ls /app'", "unsupported_syntax"],
    ];
    for (const [c, why] of cases) {
      for (const g of [dgrant({ target: "web", operations: [c] }), dgrant({ target: "alpine", operations: ["docker run alpine ls"] }), undefined]) {
        expect(reason(decideRemoteExec(c, g, ctx))).toBe(why);
      }
    }
  });

  it("does not let a changed spelling of the tool slip past as a local command", () => {
    for (const c of ["SSH deploy@build.example reboot", "s\\sh deploy@build.example reboot", "ss''h deploy@build.example reboot", "Docker exec web sh", "autossh -M 0 build.example", "limactl shell vm sh", "slogin deploy@build.example reboot", "s$'s'h deploy@build.example reboot", "ss\\\nh deploy@build.example reboot", "ssh-copy-id deploy@build.example", "podman-remote exec web rm -rf /app"]) {
      expect(decideRemoteExec(c, undefined, ctx)).toMatchObject({ remote: true, allow: false });
    }
  });

  it("refuses an empty or non-plain word, so argv boundaries match the grant", () => {
    expect(reason(decideRemoteExec("docker exec web ls '' /app", dgrant({ operations: ["docker exec web ls /app"] }), ctx))).toBe("unsupported_syntax");
    expect(reason(decideRemoteExec("ssh deploy@build.example \"rm\u00a0-rf /x\"", grant({ operations: ["rm -rf /x"] }), ctx))).toBe("unsupported_syntax");
  });

  it("refuses wrappers, chains, substitution, redirects and transfers", () => {
    expect(reason(decideRemoteExec("sudo ssh deploy@build.example uptime", grant(), ctx))).toBe("indirect_remote_tool");
    expect(reason(decideRemoteExec("env docker exec web ls /app", dgrant(), ctx))).toBe("indirect_remote_tool");
    expect(reason(decideRemoteExec('bash -c "ssh deploy@build.example uptime"', grant(), ctx))).toBe("indirect_remote_tool");
    expect(reason(decideRemoteExec("echo hi | nc build.example 22", grant(), ctx))).toBe("compound");
    expect(reason(decideRemoteExec(`${SSH} && ${SSH}`, grant(), ctx))).toBe("compound");
    expect(reason(decideRemoteExec(`${SSH}; rm -rf ~`, grant(), ctx))).toBe("compound");
    expect(reason(decideRemoteExec("ssh deploy@build.example $(cat key)", grant(), ctx))).toBe("unsupported_syntax");
    expect(reason(decideRemoteExec(`${SSH} > out.txt`, grant(), ctx))).toBe("unsupported_syntax");
    expect(reason(decideRemoteExec("ssh deploy@build.example ls ~", grant(), ctx))).toBe("unsupported_syntax");
    expect(reason(decideRemoteExec("ssh deploy@build.example 'a\\'b'", grant(), ctx))).toBe("unparsed");
    expect(reason(decideRemoteExec("scp file deploy@build.example:/tmp", grant(), ctx))).toBe("transfer_tool");
    expect(reason(decideRemoteExec("rsync -a . deploy@build.example:/srv", grant(), ctx))).toBe("transfer_tool");
    expect(reason(decideRemoteExec("docker compose up", dgrant(), ctx))).toBe("operation_forbidden");
  });

  it("consumes a grant once and refuses a second command on it", () => {
    const gate = new RemoteExecGate(COMPUTER, () => NOW);
    const g = grant({ operations: ["uptime", "df -h"] });
    expect(gate.authorize(SSH, g, EFFECT)).toMatchObject({ allow: true });
    expect(reason(gate.authorize(SSH, g, EFFECT))).toBe("already_used");
    expect(reason(gate.authorize("ssh deploy@build.example df -h", g, EFFECT))).toBe("already_used");
  });

  it("a refusal does not consume the grant", () => {
    const gate = new RemoteExecGate(COMPUTER, () => NOW);
    const g = grant();
    expect(reason(gate.authorize("ssh deploy@build.example reboot", g, EFFECT))).toBe("operation_not_granted");
    expect(gate.authorize(SSH, g, EFFECT)).toMatchObject({ allow: true });
  });

  it("the gate honors its clock for expiry", () => {
    let t = NOW;
    const gate = new RemoteExecGate(COMPUTER, () => t);
    const g = grant();
    t = NOW + 60_001;
    expect(reason(gate.authorize(SSH, g, EFFECT))).toBe("expired");
  });
});
