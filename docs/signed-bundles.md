# Signed packages (EK3-06)

Off in every build: it needs `BRAAVO_SIGNED_BUNDLES=1`, a registry key and a platform with `SIGNED_BUNDLES=true`.

| Command | What it does |
|---|---|
| `braavo skills bundle export <company-id> --requests <file.json> --out <new-file>` | writes the signed package of a company; the signature is checked before the file is written, and no file is written over |
| `braavo skills bundle verify <file>` | checks the signature and shows every skill, plugin, connection and agent tool the package asks for, and every job with its trigger and steps |
| `braavo skills bundle apply <file> [--bindings <file.json>] --yes` | the same check, shows the tools you give away as well, then the platform creates a draft company from it |

`--requests` holds `{"skillRequests": [], "pluginRequests": [], "connectorRequests": []}`; `--bindings` holds `[{"agent": "agent-1", "tools": ["mcp_<connector>_<tool>"]}]`.

The signature is accepted only from the registry key of this build, after asking whether that key changed. It proves that the package is unchanged since Braavolabs exported it, not that somebody reviewed it. A changed file ends with the exit code of a failed verification and nothing is sent. What the platform enforces when a package is applied: `docs/signed-bundles.md` in its repository. Skills of a package are installed afterwards with `braavo skills install`, which asks as always and works only while community skills are switched on (`docs/skill-catalog.md`).

`braavo skills catalog --import-from micro-app` stays what it was: a look at an unsigned manifest.
