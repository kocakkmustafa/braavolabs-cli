import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { t } from "../forge/locale";
import { uuid } from "./executor-key-store";

// EK2-04 b: durable at-most-once record of dispatched effects. Three
// write-once files per effect: `.begun` (created exclusively and synced BEFORE
// the command starts), `.done` (its observed result) and `.closed` (nothing
// left to report). A begun effect without a result is unknown for ever: it is
// never run again and never settled. No command text or output is stored.
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const begunSchema = z.strictObject({ effectId: uuid, effectHash: hash, assignmentId: uuid, connectionId: uuid });
const doneSchema = z.strictObject({ outcome: z.enum(["succeeded", "failed"]), resultHash: hash });
export type BegunEffect = z.infer<typeof begunSchema>;
export type EffectResult = z.infer<typeof doneSchema>;

export type EffectJournal = ReturnType<typeof effectJournal>;

function syncDir(dir: string): void {
  if (process.platform === "win32") return; // directories cannot be opened for sync there
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function effectJournal(dir: string) {
  // The folder and the one above it: a link in either place could lead to an
  // empty journal, where an effect that already ran would look new.
  const check = () => {
    for (const d of [dirname(dir), dir]) {
      let s: Stats | undefined;
      try {
        // A new folder must survive a power loss too, or its records are gone with it.
        if (mkdirSync(d, { recursive: true, mode: 0o700 })) syncDir(dirname(d));
        s = lstatSync(d);
      } catch { /* a file or a dangling link in its place, or a disk error */ }
      if (!s?.isDirectory() || (process.getuid && (s.uid !== process.getuid() || (s.mode & 0o077) !== 0))) {
        throw new Error(t("The folder of the local safety record cannot be used or is not private to you. Nothing was run."));
      }
    }
  };
  check();
  const file = (id: string, kind: string) => join(dir, `${uuid.parse(id)}.${kind}`);
  const write = (path: string, value: unknown) => {
    const fd = openSync(path, "wx", 0o600);
    try { writeSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  };
  const read = <T>(schema: z.ZodType<T>, path: string): T | undefined => {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      return fstatSync(fd).isFile() ? schema.parse(JSON.parse(readFileSync(fd, "utf8"))) : undefined;
    } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
  };
  return {
    /** True for the one caller that may start this effect. Throws when it cannot be recorded. */
    begin(effect: BegunEffect): boolean {
      check();
      try { write(file(effect.effectId, "begun"), begunSchema.parse(effect)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
      syncDir(dir);
      return true;
    },
    has: (id: string): boolean => lstatSync(file(id, "begun"), { throwIfNoEntry: false }) !== undefined, // a link counts as begun
    finish(id: string, result: EffectResult): void {
      const path = file(id, "done");
      const temp = `${path}.${process.pid}.tmp`;
      write(temp, doneSchema.parse(result));
      renameSync(temp, path);
      syncDir(dir);
    },
    /** Best effort: an effect that stays open is only read back again, never run. */
    close(id: string, reason: "settled" | "abandoned" | "not_run" | "conflict"): void {
      try { write(file(id, "closed"), { reason }); } catch { /* stays open */ }
    },
    /** Effects begun earlier and not closed. `result` is missing when what happened is unknown. */
    open(): { effectId: string; effect?: BegunEffect; result?: EffectResult }[] {
      check();
      return readdirSync(dir).filter(n => n.endsWith(".begun")).map(n => n.slice(0, -6))
        .filter(id => uuid.safeParse(id).success && !lstatSync(file(id, "closed"), { throwIfNoEntry: false })?.isFile())
        .map(id => ({ effectId: id, effect: read(begunSchema, file(id, "begun")), result: read(doneSchema, file(id, "done")) }));
    },
  };
}
