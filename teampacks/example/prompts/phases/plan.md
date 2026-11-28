Plan the implementation of the spec below. Write no production code in this step.

You are on branch `{{branch}}`, working on job `{{job}}`.

1. Read the code the spec touches: its structure, its conventions, its tests. When
   `.agent/standards/INDEX.md` exists, read it, then read in full every standard that applies to
   this change.
2. Check that everything the spec refers to exists: the files and paths it names, the modules, the
   configuration keys, the types it builds on. Where something is missing, say so in the plan under
   Assumptions, with the smallest reasonable reading you chose.
3. Write the plan to `.agent/plan.md` with these sections:
   - Requirements: what the spec asks for, as a numbered checklist in your own words, under the
     heading `## Requirements`, one requirement per item (`1. ...`, `2. ...`). The reviewer checks
     the finished work against this list item by item, so leave nothing of the spec out.
   - Assumptions: anything unclear or left open, and the reading you chose.
   - Standards applied: for each standard that applies, the file and the rules from it that shape
     this change. Write "None" and one sentence why when none applies.
   - Files: the files you will add or change, and why.
   - Order: the steps, in the order they depend on each other.
   - Tests: what you will test, and how.
   - Risks: what could break behavior that exists today.
4. Change nothing outside `.agent/`. You implement the plan in the next step of this session.

<!-- Fill in: what a plan must cover in your team. A section your reviews always ask for, a design
     note format, a rule about which changes need a migration or a feature flag. -->

The spec:

---

{{spec}}
