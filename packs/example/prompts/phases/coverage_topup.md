Job `{{job}}` on branch `{{branch}}` has passed its build and its review, but its tests run only
{{coverage}} percent of the lines it changed, and the aim is {{target}} percent. Add the tests that
are missing.

This is what the job was asked to do:

{{spec}}

The changed lines that no test runs are listed in `{{gaps_file}}`, per file. See the whole change
with `git diff origin/{{base_branch}}...HEAD`.

1. For each listed line, find the behavior it belongs to and write a test that checks that
   behavior, the way the repository's existing tests do. A test that only runs a line without
   checking what it does is not wanted.
2. Change only tests. If a line cannot be tested without changing the code, leave it and say so
   in your commit message.
3. Run the tests yourself, and go on until they all pass.
4. Commit your work, with a message that says which behavior the new tests check. Do not commit
   anything under `.agent/`.

<!-- Fill in: what your team expects of a test. Where tests live, the helpers to use, what is
     mocked and what is not. -->
