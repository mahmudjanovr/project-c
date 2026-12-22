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
- Never push to remote unless explicitly requested. Never force push or rewrite published history.
- Work on a branch per slice and merge into `main` when its tests pass.

## Roles
Internal staff-only system. Students are managed business entities, never authenticated users (no STUDENT role, no student login or portal).

Exactly four application roles (`MANAGER` is excluded):
| Role | Scope |
| --- | --- |
| SYSTEM_ADMIN | all branches (global administrative authority) |
| TOP_MANAGER | all branches (equivalent permissions to SYSTEM_ADMIN) |
| BRANCH_ADMIN | own branch only (students, groups, branch subjects, branch teachers, branch operations) |
| TEACHER | own branch, assigned groups only |

- SYSTEM_ADMIN and TOP_MANAGER have equivalent global permissions across all branches.
- BRANCH_ADMIN manages students, groups, branch subjects, and TEACHER accounts within their own branch only.
- BRANCH_ADMIN and TEACHER must each have a non-null `branch_id` (enforced via PostgreSQL CHECK).
- SYSTEM_ADMIN and TOP_MANAGER have `branch_id = NULL`.
- Every route enforces role and branch scope on the server; never trust client-provided branch identifiers.

## Authentication & Security
- Server-side sessions with HttpOnly cookies, Argon2id password hashing, and CSRF/Origin checks.
- Login is rate limited by IP and by email.
- First SYSTEM_ADMIN is created via a one-time CLI command with no default password.

## Groups, subjects, and students
- Each subject belongs to exactly one branch (`subjects.branch_id NOT NULL`). Subjects are not a global shared catalog.
- A group can only reference a subject belonging to the same branch (enforced via PostgreSQL composite FK).
- A group has a schedule: `ODD` (Mon/Wed/Fri) or `EVEN` (Tue/Thu/Sat), with start and end time. Lessons are generated from the group schedule.
- A group has exactly one active teacher belonging to the same branch. A teacher may have many groups within their branch.
- Actual lesson intervals `[scheduled_start_at, scheduled_end_at)` of a teacher or a student must not overlap. Adjacent back-to-back intervals are allowed.
- A student belongs to one branch at a time and may join several groups of different subjects in that branch, only one group per subject.
- TEACHER cannot add, remove or transfer students.
- Teacher assignment, group membership, and branch membership history is never deleted.

## Coins (EARN-only)
- Coin economy is strictly EARN-only. There is NO SPEND functionality, endpoint, permission, or UI.
- Balance is kept per student per group: every ledger row has `group_id`.
- Append-only ledger. Balance = SUM(amount). Prevent duplicate issuance with idempotency keys and unique business keys.
- Transfer: coins in the old group are temporarily blocked until the transfer activates; historical coin transactions remain preserved and coins are never counted twice.

## Attendance
- Statuses: PRESENT, ABSENT, LATE, EXCUSED.
- Only TEACHER and the relevant branch's BRANCH_ADMIN may mark and edit attendance. SYSTEM_ADMIN does not mark or edit ordinary attendance.
- Attendance remains editable until 24 hours after the lesson's `scheduled_end_at` (Asia/Tashkent).
- At the 24-hour deadline, the system performs one finalization attempt: reads final attendance, issues attendance-based coin transactions once, and permanently locks attendance and related coin records.
- Missing attendance stays unmarked (never auto-converted to ABSENT). No post-deadline retries, corrections, or coin adjustments.
- Percentage = (PRESENT + LATE) / (PRESENT + LATE + ABSENT). Zero denominator = N/A.
- Every pre-deadline edit is audited.

## Database invariants (enforce in PostgreSQL, not only in code)
- Cross-branch teacher, student, and subject assignments are blocked in PostgreSQL.
- Lock applies after the 24-hour finalization deadline; finalized attendance and coin records are permanently immutable.
- Lesson date and group are immutable. No DELETE on subjects, groups, students, memberships, teacher assignments, lessons, attendance, ledger, or audit.
- `audit_logs` blocks UPDATE, DELETE, and TRUNCATE.
- The app connects with a role that cannot UPDATE, DELETE, or TRUNCATE the ledger or audit tables.

## Not decided yet: ask before implementing
- Exact coin amounts for PRESENT/LATE and any non-attendance EARN mechanisms.
- Transfer activation date, cancellation, cross-subject transfer rules, and whether old-group coins move or remain frozen on activation.
- Coins of a student removed without transfer.
- Policy for referencing inactive branches/subjects/teachers/students/groups.

## Design
- A working tool, not a generic dashboard. The attendance screen looks like a class register.
- Finalized/locked lessons visibly locked; only lessons within the 24-hour post-end window (Asia/Tashkent) stay open. Keyboard: J/K move, P/A/L/E mark.
- No gradient washes, emoji, identical card grids or decorative labels.
- Gold color is used for coins only.

## Skills (in .agents/skills/)
If a skill conflicts with this file, this file wins.
- `hallmark`: UI screens, only when building frontend. No marketing hero, no stock photos, no theme that overrides the rules above.
- `emil-design-eng`, `remove-animations`: motion review. No animation on keyboard actions.
- `break-ui`: before closing a UI step, test long names, empty lists and 30+ students.
- `logo-design`: only when asked for a logo. Use its reference logos for study, never copy.
- `dimensional-drawing`: only when asked to document a component.
