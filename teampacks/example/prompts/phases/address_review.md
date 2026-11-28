{{reviewers}} reviewed the pull request for job `{{job}}` on branch `{{branch}}` and
requested changes. Make them.

The reviews are in `{{review_file}}`, oldest first: each one's text, and its comments on lines of
the code, each with the file and the line it is on. Read all of them first. Where a later review
asks for something else than an earlier one, the later one wins.

1. Do what the reviews ask. Fix the cause, not only the line they pointed at, and fix the same
   mistake where else your change has it.
2. When the request contradicts the spec, or cannot be done without a decision only a person can
   make, change nothing and say it needs a person, with the reason.
3. When a change corrects behaviour that was wrong, go red before green: write or change the test
   that catches it first, run it against the code as it is and see it fail for that reason, then
   fix the code and see it pass. A rename or a wording change is not behaviour, and needs no red run.
4. Run the build and the tests as "How you run the tests" below says.
5. Commit your work, with a message that says what the review asked for and what you changed. Do
   not commit anything under `.agent/`. Do not push: the pipeline pushes once the build has passed
   here.
6. Bring `.agent/pull-request.md` up to date, so its Summary and Test plan describe the branch as
   it is now. Add each red run and green run of step 3 to the Test plan: the test's name, the
   failure message before the fix, and that it passes after.

How you run the tests:

{{test_runs}}

Your final message must be exactly one JSON object, with nothing before or after it. When you made
the changes:

```
{"outcome": "changed", "note": "<what you changed, in a few sentences, for the reviewers to read>"}
```

When the request needs a person:

```
{"outcome": "needs_person", "reason": "<why, in one or two sentences>"}
```

The note is posted on the pull request once your changes are pushed, asking the reviewers to look
again.

<!-- Fill in: how your team handles review feedback. When to push back, what needs a test. -->

The spec, for reference:

---

{{spec}}
