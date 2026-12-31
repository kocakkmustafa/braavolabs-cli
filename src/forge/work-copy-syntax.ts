/** KOD-06, OFF unless BRAAVO_WORK_COPIES=1. Apart from the work itself, so that the help does not load it. */
export const workCopiesEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_WORK_COPIES === "1";
export const WORK_COPIES_SYNTAX = "braavo code <task> --copy [--dir <path>] ... | code --copies [--json] | code --remove-copy <id> [--json]";
