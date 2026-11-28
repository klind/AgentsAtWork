Find the rules this team keeps asking for in its reviews, and propose them for its standards.

## The comments

These are the review comments people wrote on the pipeline's pull requests since the last run. Each
starts with its id, the pull request it was written on, and its author.

{{comments}}

## The standards as they are

Every file under `standards/`, with its heading:

{{standards}}

## Not wanted

People turned these rules down. Never propose any of them again, nor the same rule in other words:

{{turned_down}}

## Already proposed

These rules are in the pull request that is still open. Do not propose them again:

{{open_rules}}

## What to do

1. Read every comment. Leave out what only fixes one thing in one place, and anything already said
   by the standards above.
2. Group the comments that ask for the same thing. A rule needs comments from at least two
   different pull requests; drop any rule that has fewer.
3. Propose at most five rules, the best backed first. Proposing none is a good answer when nothing
   is backed well enough.
4. For each rule, choose where it goes: at the end of the existing standards file whose subject it
   fits, or in a new file under `standards/` named for its subject. A new file starts with a
   heading line, `# ` and its subject.

## Your answer

Answer with one JSON object and nothing else:

```json
{
  "rules": [
    {
      "rule": "The rule, in one or two plain sentences.",
      "file": "standards/testing.md",
      "text": "The lines to add at the end of that file, or the whole new file, Markdown.",
      "comments": ["the ids of the comments it rests on"]
    }
  ]
}
```

`file` is a path under `standards/` ending in `.md`. `comments` names the comments the rule rests
on, from at least two different pull requests. With no rule to propose, answer `{ "rules": [] }`.
