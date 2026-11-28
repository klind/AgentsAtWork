Job `{{job}}` on branch `{{branch}}` changed code and tests, and its tests do not prove the change.
The pipeline undid the changes to the code in a throwaway copy, kept the changes to the tests, and
ran the tests that were changed. They still passed, so they would pass without the change too.

This is what the job was asked to do:

{{spec}}

The tests that were changed:

{{test_files}}

The code that was undone:

{{code_files}}

What the tests printed with the code undone is in `{{log_file}}`.

1. For each behaviour the change adds or corrects, make sure a test checks it, so that the test
   fails without the change and passes with it. Strengthen a test that only runs the code without
   checking what it does, or add the test that is missing.
2. See it yourself: put the old code back for a moment, run the test, see it fail on its check,
   then bring the change back and see it pass. Do not commit the old code.
3. Change only tests. If the change cannot be checked by a test, do not force one: say why in your
   commit message and in the Test plan. The pipeline checks again, and a person decides when the
   tests still pass without the change.
4. Run the tests as "How you run the tests" below says, and go on until they pass.
5. Commit your work, with a message that says which behaviour the tests now check. Do not commit
   anything under `.agent/`.
6. Bring the Test plan in `.agent/pull-request.md` up to date with the red run and the green run.

How you run the tests:

{{test_runs}}

<!-- Fill in: what your team expects of a test that proves a change. Where tests live, the helpers
     to use, what is mocked and what is not. -->
