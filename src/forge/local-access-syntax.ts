/** EK1-06: apart from the command, so that the help loads neither the daemon's code nor its database. */
export const LOCAL_ACCESS_SYNTAX =
  "braavo local-access give <name> --models PROVIDER/model,... [--limit <usd>] [--days <1-90>] [--company <id>] | list [--json] | calls <id> [--json] | take-back <id>|all [--json]";
export const localAddressEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_LOCAL_ADDRESS === "1";
