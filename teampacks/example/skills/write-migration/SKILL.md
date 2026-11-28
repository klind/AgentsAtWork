---
name: write-migration
description: Write a database schema migration when a change to the data model needs one.
---

# Write a migration

Use this when the pipeline reports that the data model has changes no migration covers, or when the
command that adds a migration failed.

1. Find how this repository creates migrations: the tool, the folder, the naming of existing files.
   Use the same tool and the same naming. Never write a migration file by hand when the tool
   generates it.
2. Generate the migration, then read what was generated. Check that it does only what the model
   change needs.
3. Look for data loss: a dropped column or table, a narrowed type, a new required column on a table
   that already has rows. If the change loses data and the spec does not ask for that, stop and
   report it.
4. If the tool refuses because the model is inconsistent, fix the model, not the tool's output.
5. Build. A migration that does not compile is not finished.

<!-- Fill in: your team's migration rules. Who applies migrations and how, whether a SQL script
     must be emitted as well, naming, what is forbidden in a single release. -->
