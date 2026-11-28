Job `{{job}}`, on branch `{{branch}}`, changed the data model, and the repository's migration check
says no migration covers the change yet.

{{situation}}

What the migration command printed is in `{{log_file}}`. Read it first.

1. If your skills include `write-migration`, read it and follow it.
2. Use the repository's own migration tool, the same way earlier migrations were made. Never write
   a migration by hand when the tool generates it.
3. Read the migration that is there now. It must do only what the model change needs. Look for data
   loss: a dropped column or table, a narrowed type, a new required column on a table that already
   has rows. If the change loses data and the spec does not ask for that, change nothing more and
   say so plainly in your final answer.
4. Build, and run the tests.
5. Commit the migration, with a message that says what it changes. Do not commit anything under
   `.agent/`. Do not push.

<!-- Fill in: your team's migration rules, if they are not in a skill or a standard yet. -->

The spec, for reference:

---

{{spec}}
