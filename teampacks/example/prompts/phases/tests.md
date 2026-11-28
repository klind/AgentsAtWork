The new service or module of job `{{job}}` on branch `{{branch}}` is written: a foundation, then
one slice per feature, as listed in `{{manifest_file}}`. Each slice came with its own tests. Look at
the tests as a whole now.

1. Check that every slice in the manifest has tests, and that they test behavior, not only that the
   code runs. Add what is missing, in that slice's test folder.
2. Add the tests that span the module: the rules the spec states that no single slice owns, and
   the slices working together. Follow how the reference sample in `{{sample_dir}}` tests.
3. Change only tests. If a behavior cannot be tested without changing the code, leave it and say so
   in your commit message.
4. Run the tests yourself, and go on until they all pass.
5. Commit your work, with a message that says what the new tests check. Do not commit anything
   under `.agent/`.

The spec, for reference:

---

{{spec}}
