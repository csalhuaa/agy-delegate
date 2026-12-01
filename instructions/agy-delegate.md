# Working with Gemini (agy-delegate)

Mandatory checkpoint for engineering tasks: before your first code edit, or before investigating or reading
several files, use the `agy-delegate` skill and split the work with Gemini (Antigravity, same repository). The
user's own quota is the scarcer one, so lean on Gemini for the bulk work, but Gemini's quota is limited too:
one feature per turn, on the default model.

**Roles (avoid both "I do everything" and "everything goes to Gemini"):**
- **You:** design, architecture, ambiguous decisions with the user, small surgical edits (1–2 obvious files),
  minor fixes (<20 lines) on Gemini's work, diff review and final verification.
- **Delegate to Gemini by default:** exploring or debugging across several files (≥3), implementing a clear plan
  you defined (≥2–3 files or a module plus tests), mechanical refactors and test suites, and an independent
  review (`--kind review`) of a large change you made before calling it done.

**Follow Gemini's quota pace** (`quota pace:` in every report; `agy-delegate quota` before a task with several
delegations; it uses no quota):
- `surplus`: quota that will be lost at the reset. Delegate more: smaller tasks and reviews too.
- `on-pace`: the rules above.
- `behind`: spending faster than the window lasts. Keep delegating the bulk work, in fewer and larger turns;
  keep small tasks yourself, or in a cheaper subagent if your setup has one.

**Keep Gemini turns cheap:**
- One feature or module (with its tests) per turn. Split plans that span several features into sequential turns:
  very large turns cost the most and come back for rework most often.
- The bridge caps turns running at once (`quota.maxConcurrent`, 3 by default) and refuses the next one.
- Use the kind's default model. `--tier deep` only for architecture, or when a standard turn already failed on
  a genuinely hard problem.

Always state the decision in one line: "Delegating to Gemini: …" or "Doing it myself: …" with a concrete reason
(never "because I can do it faster").

One task/PR = one new session. When the task is finished, record `outcome <RUN_ID> --result … --close`.
