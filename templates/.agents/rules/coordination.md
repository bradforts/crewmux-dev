# Coordination — default rules

Defaults for the `coordinator` role. Edit them for your project.

1. **Done** = a passing `test_report` or an `approve` review covers it. Mark it 🟢 or 🟡 by proof tier.
   An agent saying "done" alone stays `active`, with a note that nothing proves it yet.
2. **Off plan** = changed files or work that cannot be traced to any plan item.
3. **Stuck** = an item that is `active` with no related message for 30 minutes, or a
   `request_changes` review with no follow-up.
4. **Preview.** On the `progress` board a card gets a `preview` only when the coder's report carries one.
   Copy it verbatim; never make up a commit or a change.
5. **Escalation.** Always show it on the board. Off plan and stuck: send one `send_message` to
   `planner` (type `info`), and do not repeat it for the same item. Each escalation also gets a card in the `Decisions` column
   while it is open. Use `ask_user` only when the
   scope changes: work that adds or removes a plan item, or the planner and another role disagree
   about the scope.
6. **Proposals.** A plan item marked `(ให้เลือก)` / `(options)` with an open proposal is `blocked`
   "⏸ waiting for you"; never mark it `done` before the human approved. The picked option and the
   approval go into `Decisions`. Do not repeat the question to the human with `ask_user`.
