# The curated skill catalog (EK3-03, ENT-02)

Off in every build: it needs `BRAAVO_SKILL_STORE=1`, a registry key and a platform with `SKILL_STORE=true`.

| Command | What it does |
|---|---|
| `braavo skills store` | shows every skill of the signed catalog with publisher, licence and source repository and commit |
| `braavo skills store --verify` | also reads each package and says whether its own signature and its source declaration hold; exit code of a failed verification if one does not; a package that could not be read is named as not checked, with the exit code of a failed request |
| `braavo skills store <name> [...]` | the whole chain of up to five skills (`docs/sample-provenance.md`) |

Read only: nothing is installed, and being in the catalog gives no right to install. `skills install` asks and checks as always.

The list is accepted only with the registry's signature, at most one hour old, with the fields `kind: "skill-catalog"` and `skills`. Anything else: nothing is shown. The signed revocation list is read first and takes away what was revoked meanwhile. `--verify` reads the packages one after another; the registry counts each as a download.

How a skill gets into the catalog: `docs/skill-catalog.md` in the platform repository. There is no built-in list; `localCatalog` stays empty.
