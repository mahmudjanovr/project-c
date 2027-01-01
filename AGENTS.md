# EduCore

Multi-branch education center system: groups, attendance, coin ledger, audit.
UI language: Uzbek (Latin). Timezone: Asia/Tashkent.

## Stack
Node.js LTS, TypeScript (strict), Fastify, Zod, Drizzle ORM, PostgreSQL 16 (Docker Compose), React + Vite.
Modular monolith. Server-side sessions, HttpOnly cookies, Argon2id, CSRF/Origin checks.

## How to work
- One vertical slice at a time. Show a plan and wait for approval before writing code.
- A step is done only when its tests pass against a real PostgreSQL. Never report a test as passed without running it.
- Do not invent business rules. If a rule is missing, ask.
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

## Coin Ledger
- Staff permissions (all roles have READ within their own authorization scope):
  - `SYSTEM_ADMIN`: READ only (all branches).
  - `TOP_MANAGER`: READ only (all branches).
  - `BRANCH_ADMIN`: READ only (own branch).
  - `TEACHER`: READ + EARN (own branch, assigned groups only).
- `SPEND` and `REFUND` do not exist (no endpoint, permission, or UI).
- `TEACHER` may issue `EARN` for any attendance status (`PRESENT`, `LATE`, `ABSENT`, `EXCUSED`) when an attendance record exists for that student in that lesson.
- `EARN` is not permitted for `CANCELLED` or `RESCHEDULED` lessons.
- The teacher chooses the `EARN` amount: an integer `>= 0` (zero is allowed; no maximum).
- Each `(lesson, student)` has one effective `EARN` amount. Pre-deadline edits by `TEACHER` are stored as new append-only correction entries; existing ledger entries are never updated, overwritten, or deleted, and corrections cannot make the resulting balance negative.
- `TEACHER` may issue or edit `EARN` strictly before `scheduled_end_at + 24 hours` (Asia/Tashkent). Starting at the deadline, coin operations are permanently locked.
- Balance is kept per student per group (`group_id` on every ledger row) and derived from `SUM(amount_delta)` over append-only ledger entries; there is no mutable cached balance.
- `EARN` idempotency keys are unique within `TEACHER` scope: repeating the same key with the same payload returns the previous result; reusing the same key with a different payload returns HTTP `409`.
- Historical branch/group provenance (`branch_id`, `group_id`) is preserved in ledger entries; student transfers must not cause historical coins to be counted twice. Student transfers remain outside the scope of this Coin Ledger implementation.

## Attendance
- Statuses: PRESENT, ABSENT, LATE, EXCUSED.
- Only TEACHER and the relevant branch's BRANCH_ADMIN may mark and edit attendance. SYSTEM_ADMIN and TOP_MANAGER do not mark or edit ordinary attendance.
- Attendance is editable from `scheduled_start_at` until strictly before `scheduled_end_at + 24 hours` (Asia/Tashkent); starting at the deadline, attendance and related coin operations are permanently locked.
- There is no automatic attendance finalization job and no automatic attendance-based coin issuance.
- Missing attendance stays unmarked (never auto-converted to ABSENT). Attendance records are never silently overwritten or deleted; every pre-deadline edit is audited.
- Percentage = (PRESENT + LATE) / (PRESENT + LATE + ABSENT). Zero denominator = N/A.

## Database invariants (enforce in PostgreSQL, not only in code)
- Cross-branch teacher, student, and subject assignments are blocked in PostgreSQL.
- Lock applies at the 24-hour deadline (`scheduled_end_at + 24 hours`); post-deadline attendance edits and coin adjustments are blocked, and ledger entries are permanently immutable.
- Lesson date and group are immutable. No DELETE on subjects, groups, students, memberships, teacher assignments, lessons, attendance, ledger, or audit.
- `audit_logs` blocks UPDATE, DELETE, and TRUNCATE.
- The app connects with a role that cannot UPDATE, DELETE, or TRUNCATE the ledger or audit tables.

## Not decided yet: ask before implementing
- Any non-attendance EARN mechanisms.
- Student transfer lifecycle rules (activation date, cancellation, cross-subject transfers) — outside the scope of the Coin Ledger implementation; historical coin ledger provenance is always preserved.
- Coins of a student removed without transfer.
- Policy for referencing inactive branches/subjects/teachers/students/groups.

## Design
- A working tool, not a generic dashboard. The attendance screen looks like a class register.
- Locked lessons visibly locked; only lessons within the 24-hour post-end window (Asia/Tashkent) stay open. Keyboard: J/K move, P/A/L/E mark.
- No gradient washes, emoji, identical card grids or decorative labels.
- Gold color is used for coins only.

## Skills (in .agents/skills/)
If a skill conflicts with this file, this file wins.
- `hallmark`: UI screens, only when building frontend. No marketing hero, no stock photos, no theme that overrides the rules above.
- `emil-design-eng`, `remove-animations`: motion review. No animation on keyboard actions.
- `break-ui`: before closing a UI step, test long names, empty lists and 30+ students.
- `logo-design`: only when asked for a logo. Use its reference logos for study, never copy.
- `dimensional-drawing`: only when asked to document a component.
