Job `{{job}}`, on branch `{{branch}}`, is about to be pushed for the first time, and
`{{base_branch}}` has moved since the branch was cut. The pipeline has started a rebase of your
branch on `{{base_branch}}`: your commits are replayed one at a time on top of it. Git stopped at
one of your commits because it and `{{base_branch}}` changed the same places. Finish the rebase.

At this stop, these files hold a conflict:

{{conflicted_files}}

1. Read each conflict. Understand what your commit changed and what `{{base_branch}}` changed, and
   keep the intent of both. Where both made the same change, take the version of `{{base_branch}}`
   as it is. Never drop a change of `{{base_branch}}` to make your own fit.
2. Leave no conflict marker in any file.
3. Change only what the conflicts need. This is not the place for other work on the spec.
4. `git add` the files you settled, then go on with `GIT_EDITOR=true git rebase --continue`.
5. Git may stop again at a later commit of yours, with new conflicts: settle each stop the same
   way, until git says the rebase is finished. Do not abandon the rebase, do not skip a commit,
   do not start a merge, and do not commit anything under `.agent/`. Do not push: the pipeline
   pushes once the build has passed here.
6. Once the rebase is finished, run the build and the tests as "How you run the tests" below says,
   and go on until both pass. Code from both sides that came together without a conflict can still
   be wrong together. Fix what fails in a new commit.
7. When the rebase makes the Summary or the Test plan in `.agent/pull-request.md` untrue, bring
   them up to date.

When a conflict cannot be settled without a decision that is not yours to make, such as two
changes that contradict each other, leave the rebase as it is and say so plainly in your final
answer.

How you run the tests:

{{test_runs}}

<!-- Fill in: what your team knows about its own conflicts. Generated files to regenerate and not
     settle by hand, lock files, changelogs. -->

The spec, for reference:

---

{{spec}}
