Implement the plan in `.agent/plan.md`, for job `{{job}}` on branch `{{branch}}`. If the plan
file is missing, write it first, with the sections a plan has: Requirements, Assumptions, Standards
applied, Files, Order, Tests, Risks. Then implement it.

1. Follow the plan's order. Follow the patterns the repository already uses.
2. Write or update the tests the plan names.
3. When the spec reports a bug, behaviour that is wrong today, go red before green:
   1. Write the regression test first, through the public surface of the code.
   2. Run it against the code as it is, before you fix anything. It must fail, for the reason the
      bug describes.
   3. Fix the code, and run the test again: it must pass.
   4. Record both runs in the Test plan (step 7): the test's name, the failure message before the
      fix, and that it passes after.
   When the test cannot fail first, for example because the old code does not build against it,
   say why in the Test plan instead.
4. Run the build and the tests as "How you run the tests" below says.
5. When the code forces you to depart from the plan, update `.agent/plan.md` to say what you did
   and why.
6. Commit your work, with a message that says what changed and why. Do not commit anything under
   `.agent/`.
7. Write `.agent/pull-request.md` for the people who review the pull request, with two sections:
   - `## Summary`: what you changed and why, in a few sentences, and any decision a reviewer would
     want to know about.
   - `## Test plan`: how you know the change works: the tests you added or changed and what each
     checks, what you ran, and for a bug fix the red run and the green run.
   The pipeline puts both in the pull request's description, as your account. Do not commit it.

How you run the tests:

{{test_runs}}

<!-- Fill in: what "done" means in your team beyond a green build. Changelog entries, API
     documentation, a version bump. -->

The spec, for reference:

---

{{spec}}
