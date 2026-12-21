# EduCore

Multi-branch education center system: groups, attendance, coin ledger, audit.
UI language: Uzbek (Latin). Timezone: Asia/Tashkent.

## Stack
Node.js LTS, TypeScript (strict), Fastify, Zod, Drizzle ORM, PostgreSQL 16 (Docker Compose), React + Vite.
Modular monolith. Server-side sessions, HttpOnly cookies, Argon2id, CSRF/Origin checks.

## How to work
- One vertical slice at a time. Show a plan and wait for approval before writing code.
- A step is done only when its tests pass against a real PostgreSQL. Never report a test as passed without running it.
- Do not invent business rules or coin amounts. If a rule is missing, ask.
- No fake data in the UI. Demo data comes from a seed script.
- No hardcoded passwords or secrets. Keep `.env.example` only.
- Commit after every meaningful change (one migration, module or fix), not once per slice. Use Conventional Commits, in English.
- Run typecheck and tests before each commit; never commit failing code.
- Never commit `.env`, secrets, database files or `node_modules`. Check `git status` first.
- Push after each commit. Never force push or rewrite pushed history.
- Work on a branch per slice and merge into `main` when its tests pass.

## Roles
| Role | Scope | Coin EARN | Coin SPEND |
| --- | --- | --- | --- |
| SYSTEM_ADMIN | all branches | yes | yes |
| TOP_MANAGER | all branches | yes | yes |
| MANAGER | all branches | yes | yes |
| BRANCH_ADMIN | own branch | no | all groups of own branch |
| TEACHER | assigned groups | yes | assigned groups |

- Only SYSTEM_ADMIN manages accounts and roles.
- SYSTEM_ADMIN and TOP_MANAGER manage branches.
- MANAGER is operational.
- BRANCH_ADMIN must have a `branch_id` (enforced via PostgreSQL CHECK).
- TEACHER does not require `branch_id`; scope comes from group assignments.
- Every route checks role and scope on the server.

## Authentication & Security
- Server-side sessions with HttpOnly cookies, Argon2id password hashing, and CSRF/Origin checks.
- Login is rate limited by IP and by email.
- First SYSTEM_ADMIN is created via a one-time CLI command with no default password.

## Groups and students
- A group has a schedule: `ODD` (Mon/Wed/Fri) or `EVEN` (Tue/Thu/Sat), with start and end time. Lessons are generated from the group schedule.
- A group has exactly one active teacher. A teacher may have many groups.
- Actual lesson times of a teacher or a student must not overlap. Back-to-back is allowed.
- A student may join several groups of different subjects, only one group per subject.
- TEACHER cannot add, remove or transfer students.
- Teacher assignment and membership history is never deleted.

## Coins
- Balance is kept per student per group: every ledger row has `group_id`.
- Append-only ledger. Balance = SUM(amount). Fix mistakes with a reversing row.
- Idempotency key on every write, plus a unique business key so one event cannot pay twice.
- SPEND locks the balance row and never goes below zero.
- Transfer: coins in the old group are blocked (no SPEND by anyone) until the transfer activates, then move atomically as a TRANSFER_OUT / TRANSFER_IN pair. History stays. Never count coins twice.

## Attendance
- Statuses: PRESENT, ABSENT, LATE, EXCUSED.
- Any lesson dated today or yesterday (Asia/Tashkent) stays editable. Locked after that.
- No marking before the lesson starts.
- Percentage = (PRESENT + LATE) / (PRESENT + LATE + ABSENT). Zero denominator = N/A.
- Every edit is audited.

## Database invariants (enforce in PostgreSQL, not only in code)
- Lock applies to INSERT and UPDATE of attendance and to lesson EARN.
- EARN requires `lesson_id` and an effective status of PRESENT or LATE.
- Changing a status to ABSENT or EXCUSED reverses the attendance coins in the same transaction.
- Lesson date and group are immutable. No DELETE on lessons, attendance, ledger or audit.
- `audit_logs` blocks UPDATE, DELETE, and TRUNCATE.
- The app connects with a role that cannot UPDATE, DELETE, or TRUNCATE the ledger or audit tables.

## Not decided yet: ask before implementing
- Control over SPEND made by TEACHER.
- Transfer activation date, cancellation, and transfer across subjects.
- Moving a student to another branch (out of scope for Slice 2; decide before transfer slice).
- Coins of a student removed without transfer.
- Coin amounts, and whether a correction may make a balance negative.
- Who may correct attendance after the lock.

## Design
- A working tool, not a generic dashboard. The attendance screen looks like a class register.
- Past days visibly locked; only lessons dated today or yesterday (Asia/Tashkent) stay open. Keyboard: J/K move, P/A/L/E mark.
- No gradient washes, emoji, identical card grids or decorative labels.
- Gold color is used for coins only.

## Skills (in .agents/skills/)
If a skill conflicts with this file, this file wins.
- `hallmark`: UI screens, only when building frontend. No marketing hero, no stock photos, no theme that overrides the rules above.
- `emil-design-eng`, `remove-animations`: motion review. No animation on keyboard actions.
- `break-ui`: before closing a UI step, test long names, empty lists and 30+ students.
- `logo-design`: only when asked for a logo. Use its reference logos for study, never copy.
- `dimensional-drawing`: only when asked to document a component.
