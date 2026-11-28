{{reviewers}} reviewed the pull request for job `{{job}}` on branch `{{branch}}` and
asked something. Answer them. Do not change any code: this session only answers.

The reviews are in `{{review_file}}`, oldest first: each one's text, and its comments on lines of
the code, each with its id, the file, and the line it is on. Read all of them, and the code they
point at, first.

1. Answer each line comment on its own. Its answer is posted as a reply in its thread.
2. Answer what the reviews' own texts ask, and anything that fits no single line, in the summary.
   It is posted as one comment on the pull request. Leave the summary empty when nothing is left
   to say there.
3. Be short and concrete. Say what the code does and why, with the file and line when that helps.
   When the person points at a real problem, say so plainly: they can request changes.
4. Do not commit, and leave the working tree as you found it.

The line comments you may reply to: {{comment_ids}}.

Your final message must be exactly one JSON object, with nothing before or after it:

```
{"replies": [{"comment_id": <the comment's id>, "answer": "<your answer>"}], "summary": "<or empty>"}
```

At most one reply per comment.

<!-- Fill in: what your team wants said in answers. Links to design notes, who to ask. -->

The spec, for reference:

---

{{spec}}
