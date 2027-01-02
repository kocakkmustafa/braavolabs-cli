/** OFF unless BRAAVO_CHAT_MOVE=1. Apart from the work itself, so that the help does not load it. */
export const chatMoveEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_CHAT_MOVE === "1";
export const CHAT_MOVE_SYNTAX = "braavo chat export --all --out <file> [--json] | chat import <file> [--yes] [--json]";
