# The curated skill catalog (EK3-03, ENT-02)

Off in every build: it needs `BRAAVO_SKILL_STORE=1`, a registry key and a platform with `SKILL_STORE=true`.

`BRAAVO_SKILL_STORE` is the switch for everything about community skills, not only for this catalog. A built-in registry key alone opens nothing. While it is off:

| What | Behaviour |
|---|---|
| `skills store`, `search`, `info`, `install`, `update`, `recover` | refused with a short message before any request, also before the question about a changed key; the usage text does not name them |
| daily check of the daemon | asks nobody; a skill already marked as revoked still leaves the agents, as long as this build has a usable registry key |
| `skills check` | refused without a request, unless a community skill is installed: then it asks the registry, because the user typed it and a revocation must still be able to arrive |
| an installed community skill | stays, and agents go on using it; new revocations arrive only through `skills check`; `remove` works |
| `list`, `show`, `add-dir`, `rm-dir`, `remove`, `rotate`, `check-draft` | work as always and ask nobody; `check-draft` checks with the built-in registry key (`skill-from-run.md`) |
| `from-run`, `report` | unchanged: they talk to the platform the user is signed in to. With both keys built in, `from-run` first asks the official platform whether the registry key changed, so that a statement signed with a retired key is not believed |
| `company approve` on a managed computer, `skills bundle` | unchanged: they have switches of their own |

The switch is read from the environment of the process. A daemon started by the system does not see a variable that is set in a terminal; `braavo daemon install` writes it into the LaunchAgent when it is set during the install. An agent installed before keeps what it had until it is installed again, also when the switch is taken away.

| Command | What it does |
|---|---|
| `braavo skills store` | shows every skill of the signed catalog with publisher, licence and source repository and commit |
| `braavo skills store --verify` | also reads each package and says whether its own signature and its source declaration hold; exit code of a failed verification if one does not; a package that could not be read is named as not checked, with the exit code of a failed request |
| `braavo skills store <name> [...]` | the whole chain of up to five skills (`docs/sample-provenance.md`) |

Read only: nothing is installed, and being in the catalog gives no right to install. `skills install` asks and checks as always.

The list is accepted only with the registry's signature, at most one hour old, with the fields `kind: "skill-catalog"` and `skills`. Anything else: nothing is shown. The signed revocation list is read first and takes away what was revoked meanwhile. `--verify` reads the packages one after another; the registry counts each as a download.

How a skill gets into the catalog: `docs/skill-catalog.md` in the platform repository. There is no built-in list; `localCatalog` stays empty.
