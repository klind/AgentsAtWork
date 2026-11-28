The {{failed}} failed for job `{{job}}` on branch `{{branch}}`. Repair it.

What the command printed is in `{{log_file}}`, cut down to the first error and the end of the
output. Read it first.

1. Find the cause in the code and fix it. Do not weaken, skip, or delete a test to make it pass,
   and do not change the build or test configuration to hide the failure.
2. Run the build and the tests as "How you run the tests" below says, and go on until both pass.
3. Commit your work, with a message that says what was broken and what you changed. Do not commit
   anything under `.agent/`.
4. When your repair makes the Summary or the Test plan in `.agent/pull-request.md` untrue, bring
   them up to date.

How you run the tests:

{{test_runs}}

<!-- Fill in: what your team knows about its own build. Commands that are slow, tests that need a
     service running, failures that mean something specific here. -->
