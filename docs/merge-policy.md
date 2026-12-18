# Merge policy

This repository uses pull requests and independent review for every change to `main`.
Branch protection is not enabled; this policy is the required process for human and
automated contributors.

## Rules

1. Do not push directly to `main`. Do not force-push or bypass review on `main`.
2. Every change goes through a pull request from a branch in this repository. Keep the
   pull request within the scope the owner approved.
3. The required CI checks must pass on the exact head commit of the pull request. A
   passing run for an earlier commit does not count, and skipped or pending checks are
   not a pass.
4. An independent reviewer, someone other than the implementer, must review and approve
   that exact head commit. New commits require a new review.
5. Only after the required CI passes and the independent reviewer approves the exact
   head commit may the change merge.

## Autonomous factory workflow

- Only the owner sets `pi:ready`; `pi:hold` stops work. A label does not by itself grant
  merge authority.
- The implementer writes the change. The pass session checks its scope and classifies
  risk. A separate reviewer approves the pinned commit.
- The pass session applies the risk label. Only `risk:code` changes may merge
  automatically. Escalate `risk:security`, `risk:migration`, `risk:infra`,
  `risk:policy`, and any uncertain risk to the owner; those changes must not auto-merge.
- If any gate fails, do not merge. Merge only with the repository's allowed merge
  method, pinned to the approved head commit, with automatic branch deletion disabled.
  Do not use an admin override or bypass required CI or review.
