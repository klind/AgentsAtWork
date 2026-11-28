The reviewers found problems in your changes for job `{{job}}` on branch `{{branch}}`. Fix
them.

The findings are in `{{findings_dir}}`, one JSON file per reviewer. Each finding has an id, a file,
a line, a severity, a title, and a detail that says what a correct fix must achieve.

1. Fix every finding of these severities: {{fix_severities}}. Leave a finding of any other severity
   alone, unless a fix you are making settles it too.
2. Fix the cause, not the symptom the reviewer happened to name. When the same mistake is in other
   places of your change, fix those as well.
3. When you are sure a finding is wrong, or it asks for something that cannot be done at this point,
   do not change the code for it. Decline it, with your reason: one or two sentences that give the
   concrete reason and nothing else. The reviewer reads it in the next round, and it is printed in
   the pull request's description.
4. A finding with `your_reason` and `reviewer_reply` is one you declined before and the reviewer
   kept open. Read the reply and think again. Declining the same finding a second time stops the
   job, and a person decides.
5. When a fix corrects behaviour that was wrong, go red before green: write or change the test that
   catches it first, run it against the code as it is and see it fail for that reason, then fix the
   code and see it pass. A rename, a lint fix, or a log line is not behaviour, and needs no red run.
6. Run the build and the tests as "How you run the tests" below says.
7. When you changed anything, commit your work, with a message that says what you fixed. Do not
   commit anything under `.agent/`.
8. Bring `.agent/pull-request.md` up to date, so its Summary and Test plan describe the branch as
   it is now. Add each red run and green run of step 5 to the Test plan: the test's name, the
   failure message before the fix, and that it passes after.

How you run the tests:

{{test_runs}}

You must answer each of these findings: {{answer_ids}}.

Your final message must be exactly one JSON object, with nothing before or after it:

```
{"answers": [{"id": "<the finding's id>", "answer": "fixed" | "declined", "reason": "<for declined: why>"}]}
```

One entry for every id you must answer, and for no other.

<!-- Fill in: how your team handles review feedback. When to push back, what needs a test. -->

The spec, for reference:

---

{{spec}}
