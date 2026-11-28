Write the `{{slice}}` slice of the new service or module, for job `{{job}}` on branch `{{branch}}`.
The foundation is written, and the slice manifest is in `{{manifest_file}}`. This slice builds on:
{{depends_on}}.

1. Read the foundation, the manifest, and the reference sample in `{{sample_dir}}`. Write this
   slice the way the sample writes a feature. Where this prompt and the sample disagree, the sample
   wins.
2. Write this slice's code and its tests, and nothing else. You may change files only under
   {{folders}}. The pipeline checks this after the pass. The foundation's files are not yours to
   change: if this slice needs to be registered or wired in somewhere shared, leave that to the
   finalize pass, and if it needs something shared that the foundation lacks, write a small copy
   inside the slice's folders and say so in your commit message.
3. Test the behavior the spec asks of this feature, its failure paths included, the way the sample's
   tests do.
4. Run the build and the tests. Do not finish on a red build or a failing test.
5. Commit your work, with a message that says what the slice does. Do not commit anything under
   `.agent/`.

The spec, for reference:

---

{{spec}}
