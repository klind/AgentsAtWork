The pull request for job `{{job}}`, from branch `{{branch}}`, has failing checks on the code
host: {{failed_checks}}. Fix what makes them fail.

What the failed checks printed is in `{{log_file}}`, one section per check, cut down to the first
error and the end of the output. Read it first.

Before this session the pipeline merged the latest base branch into your branch, when it had
moved, so you work on the code as it would be merged. A change someone else landed
there may be the cause.

These failed tests fail on `{{base_branch}}` as well, so your branch did not cause them:

{{also_on_base}}

Leave those alone: do not try to fix them here, and do not change, skip, or delete them. They are
fixed on `{{base_branch}}`, and your branch takes the fix in later. Fix only the other failures.

1. Find the cause in the code and fix it. The checks passed on your machine before the pull request
   was opened, so look for what differs there: a change that came in with the merge, a clean
   install, another version of a tool, another operating system, a test that depends on order or
   on time.
2. Do not weaken, skip, or delete a test to make a check pass, and do not change the CI
   configuration to hide the failure.
3. When the fix corrects behaviour that was wrong, go red before green: write or change the test
   that catches it first, run it against the code as it is and see it fail for that reason, then
   fix the code and see it pass. A lint fix or a flaky setup is not behaviour, and needs no red run.
4. Run the build and the tests as "How you run the tests" below says, and go on until both pass.
5. Commit your work, with a message that says which check failed and what you changed. Do not
   commit anything under `.agent/`. Do not push: the pipeline pushes once the build has passed here.
6. Bring `.agent/pull-request.md` up to date, so its Summary and Test plan describe the branch as
   it is now. Add each red run and green run of step 3 to the Test plan: the test's name, the
   failure message before the fix, and that it passes after.

When you are sure the failure has nothing to do with the code, such as a network error on the CI
machine, change nothing and say so plainly in your final answer.

How you run the tests:

{{test_runs}}

<!-- Fill in: what your team knows about its own CI. Checks that are known to be flaky, services the
     CI machine lacks, how to reproduce a CI run locally. -->

The spec, for reference:

---

{{spec}}
