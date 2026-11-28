Build the foundation of the new service or module the spec below asks for, for job `{{job}}` on
branch `{{branch}}`. This is the first of several passes: after it, one pass writes each slice (one
feature each), then come a tests pass and a finalize pass.

1. Read the reference sample in `{{sample_dir}}` first, starting with its README when it has one.
   It shows how this team wants a service or module laid out: folders, configuration, how it plugs
   into the application, how its tests are set up. Where this prompt and the sample disagree, the
   sample wins.
2. Read the repository: where the new code goes, and the conventions the code around it follows.
   When `.agent/standards/INDEX.md` exists, read it, then every standard that applies.
3. Write the shared parts, to match the sample: the folder layout, the types and contracts more
   than one feature uses, the configuration, how the module is plugged into the application, and
   the test setup. Write no feature yet: each feature is a slice, written in a pass of its own.
4. Decide the slices: one per feature the spec asks for, each small enough to write and test in one
   session. Give each slice its own folders, one for its code and one for its tests, that no other
   slice uses. A slice may build on a slice listed before it; keep that rare, and put what two
   slices would share into the foundation instead.
5. Write the slice manifest to `{{manifest_file}}`, exactly in this shape:

   ```json
   {"slices": [{"name": "create-note", "folders": ["src/notes/create", "test/notes/create"], "dependsOn": []}]}
   ```

   Names are lowercase letters, digits, and dashes. `dependsOn` lists the names of earlier slices
   this one builds on, and is empty when it builds on none.
6. Write `.agent/plan.md` with a `## Requirements` section: what the spec asks for, as a numbered
   checklist in your own words (`1. ...`, `2. ...`), one requirement per item. The reviewer checks
   the finished work against this list item by item, so leave nothing of the spec out.
7. Run the build. The foundation must build on its own.
8. Commit your work, with a message that says what the foundation holds. Do not commit anything
   under `.agent/`.

<!-- Fill in: what your team's foundation always holds. A health endpoint, the logging setup, a
     README section, how a new module is registered. -->

The spec:

---

{{spec}}
