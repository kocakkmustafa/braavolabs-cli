import { workCopiesEnabled } from "./work-copy-syntax";

/** KOD-02, OFF unless BRAAVO_PHONE_CODE=1. A job works in a copy of its own, so it also needs BRAAVO_WORK_COPIES=1. */
export const phoneCodeEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_PHONE_CODE === "1" && workCopiesEnabled(env);
export const PHONE_CODE_SYNTAX = "braavo code --phone-add <name> --budget <usd> [--dir <path>] [--model PROVIDER/model] [--review-model PROVIDER/model] | code --phone-list [--json] | code --phone-remove <name> [--json] | code --phone-questions [--json] | code --phone-answer <id>";
