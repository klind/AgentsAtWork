The pull request for job `{{job}}`, from branch `{{branch}}`, no longer merges into
`{{base_branch}}`: both changed the same places. The pipeline has started a merge of
`{{base_branch}}` into your branch, and git could not finish it. Finish it.

These files hold a conflict:

{{conflicted_files}}

1. Read each conflict. Understand what your branch changed and what `{{base_branch}}` changed, and
   keep the intent of both. Where both made the same change, take the version of `{{base_branch}}`
   as it is. Never drop a change of `{{base_branch}}` to make your own fit.
2. Leave no conflict marker in any file.
3. Change only what the conflicts need. This is not the place for other work on the spec.
4. Run the build and the tests as "How you run the tests" below says, and go on until both pass.
   Code from both sides that merged without a conflict can still be wrong together.
5. Conclude the merge: `git add` the files you resolved, then `git commit --no-edit`. Do not
   abandon the merge, do not rebase, and do not commit anything under `.agent/`. Do not push: the
   pipeline pushes once the build has passed here.
6. When the merge makes the Summary or the Test plan in `.agent/pull-request.md` untrue, bring
   them up to date.

When a conflict cannot be resolved without a decision that is not yours to make, such as two
changes that contradict each other, leave the merge as it is and say so plainly in your final
answer.

How you run the tests:

{{test_runs}}

<!-- Fill in: what your team knows about its own conflicts. Generated files to regenerate and not
     merge by hand, lock files, changelogs. -->

The spec, for reference:

---

{{spec}}
