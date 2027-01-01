# Local data and versions (DGR-02)

What a version of `@braavolabs/cli` changes in the data on your computer. This page covers the
database of the local daemon, `~/.braavo/braavo.db`. Saved settings and sign-in are not covered
by it. Company templates on the platform have their own rules.

## See it before it happens

`braavo doctor` has a `local database` line. It only reads the file and says one of:

| It says | What the next `braavo daemon start` does |
| --- | --- |
| none yet | creates the database |
| matches this version | opens it |
| the next daemon start upgrades it | upgrades it in one transaction; if a step fails, nothing is changed |
| written by a newer version | does not start; the file stays as it is |
| not a database this version knows | does not start; the file stays as it is |

`braavo daemon run --migration-report` prints the applied steps as one JSON line after opening
the database.

## Before an upgrade, and going back

An upgrade changes the file in place. Stop the daemon (`braavo daemon stop`) and copy
`braavo.db` together with `braavo.db-wal` and `braavo.db-shm`, where they exist.

To go back to an older version, restore that copy first. Do not open an upgraded database with
an older version.

## Versions

| Package version | Database schema | Opens a database of schema |
| --- | --- | --- |
| 0.1.0, 0.1.1 | no local database | none |
| 1.1.0 | 11 | 11 or lower |
| Next release | 17 | 17 or lower |

## What each schema step adds

| Step | Adds |
| --- | --- |
| 1 | companies, agents, tasks, routines, conversations with search, costs and activity |
| 2 | conversation effort and source, reason a reply stopped |
| 3 | company facts |
| 4 | task priority, origin, result and times; whether a cost is priced |
| 5 | company memory with search, agent departments |
| 6 | skills of agents and conversations |
| 7 | memory search by meaning |
| 8 | working folder and approval policy of agents, task events, approvals |
| 9 | summaries of long conversations |
| 10 | goals |
| 11 | triggers |
| 12 | what exactly an approval is for |
| 13 | state of the daemon, such as a Stop that stays after a restart |
| 14 | where a memory entry came from |
| 15 | summary on an approval |
| 16 | content check of a memory entry's origin |
| 17 | record of handing a task out |

## Release channel

The stable channel is the npm tag `latest`: `npm install -g @braavolabs/cli`. There is no
second channel.

## Before a release

1. Every new schema step has a line above; published steps are never edited (both are tested).
2. Replace "Next release" with the version number and start a new "Next release" row when the
   next step is added.
3. Open a database made by the last published package with the new build.
