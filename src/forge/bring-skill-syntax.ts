/** EK3-05, OFF unless BRAAVO_SKILL_IMPORT=1. Apart from the work itself, so that the help does not load it. */
export const skillImportEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_SKILL_IMPORT === "1";
export const BRING_SKILL_SYNTAX = "braavo skills bring <name> --from claude|codex --dir <folder> [--json] | skills bring --accept <id> [--yes] [--json] | skills bring --discard <id> [--json]";
