# Working with Gemini (agy-delegate)

Mandatory checkpoint for engineering tasks: before your first code edit, or before investigating or reading
several files, use the `agy-delegate` skill and split the work with Gemini (Antigravity, same repository). The
user's own quota is the scarce resource; prefer saving it even if Gemini takes a few more minutes.

**Roles (avoid both "I do everything" and "everything goes to Gemini"):**
- **You:** design, architecture, ambiguous decisions with the user, small surgical edits (1–2 obvious files),
  minor fixes (<20 lines) on Gemini's work, diff review and final verification.
- **Delegate to Gemini by default:** exploring or debugging across several files (≥4), implementing a clear plan
  you defined (≥2–3 files or a module plus tests), mechanical refactors and test suites, and an independent
  review (`--kind review`) of a large change you made before calling it done.

Always state the decision in one line: "Delegating to Gemini: …" or "Doing it myself: …" with a concrete reason
(never "because I can do it faster").

One task/PR = one new session. When the task is finished, record `outcome <RUN_ID> --result … --close`.
