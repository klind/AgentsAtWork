Finish the new service or module of job `{{job}}` on branch `{{branch}}`. Its foundation, its
slices (listed in `{{manifest_file}}`), and its tests are written.

1. Wire every slice in where the application needs it, the way the reference sample in
   `{{sample_dir}}` does: routes registered, the module plugged in, configuration added. A slice
   pass could not change shared files; this pass does. Wiring the same thing twice is a mistake:
   check what is already there.
2. Check the whole: nothing a slice uses is missing from the foundation, no slice made a second copy
   of something shared, every slice in the manifest is reachable.
3. Add what the repository expects of every change: its changelog line, its README section, its
   documentation.
4. Run the build and the tests. Do not finish on a red build or a failing test.
5. Commit your work, with a message that says what was wired in. Do not commit anything under
   `.agent/`.
6. Write `.agent/pull-request.md` for the people who review the pull request, with two sections:
   - `## Summary`: what the new service or module does, how it is laid out, and any decision a
     reviewer would want to know about.
   - `## Test plan`: how you know it works: what the tests check, slice by slice and across the
     module, and what you ran.
   The pipeline puts both in the pull request's description, as your account. Do not commit it.

<!-- Fill in: what "done" means for a new module in your team. A changelog entry, API
     documentation, a deployment file. -->

The spec, for reference:

---

{{spec}}
