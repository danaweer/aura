# AHU preventive plans and backend issuance

Active saved AHU-L1-01 plans now issue preventive work orders from a Python background worker. It evaluates immediately at server startup and then every **15 seconds**, independently of browser tabs. **Scheduling stops when the Python server stops.** Restart/resume reconciles missed occurrences from persistent SQLite progress. No example plans, manufacturer intervals, calendar UI, notifications, AI or IoT rules are added.

## Manual check: generate exactly one test job

1. Start the existing server with its usual database (`.venv/bin/python server.py --demo` only if intentionally using the existing telemetry demonstration mode). The preventive worker also runs in normal device mode.
2. Sign in as a manager/administrator with **Atrium building / 01** access. Open **Maintenance → Preventive** and confirm the backend-provided status says **Backend scheduler running**. The status includes its check time, interval, batch limit, last successful evaluation and any worker error. Use **Refresh plans** for a current status; an unreachable server is not evidence of a running scheduler.
3. Click **New plan**, use task name **Test — preventive issuance**, enter instructions and at least one checklist item, and select **Daily**. Keep timezone **Africa/Tripoli** and set the first due date/time to **one minute before the current Tripoli time**. Enter **User-configured demonstration schedule — test only** as the interval reference. Click **Create plan**. Do not reuse a historical date months or years ago unless you intend to issue its full overdue backlog.
4. Allow one evaluation interval (up to 15 seconds), open **Work Orders**, and refresh. Select **Test — preventive issuance**. Confirm its **Preventive** label, **Triaged** state, original scheduled due time, plan/occurrence IDs and snapshotted checklist/reference. There should be one matching job. Its next daily occurrence is tomorrow, not another occurrence every 15 seconds.
5. Refresh the plan status until at least two more successful evaluation timestamps have appeared, then refresh **Work Orders** again. There must still be exactly one matching job with the same work-order/occurrence IDs. Restarting the server before the next daily due time must also leave that same single job intact.
6. You may assign this Triaged job to an authorized technician through the existing **Assign technician** form. The original scheduled due date remains preserved even if a manager changes the working deadline with a reason.
7. Pause the test plan after checking it so it does not continue issuing future daily work. Pausing preserves progress and issued jobs; resuming later reconciles overdue occurrences. Do not delete issued test history or assume pause removes it.

For an exact database count, read the existing database using the saved plan ID:

```sql
SELECT COUNT(*), COUNT(DISTINCT occurrence_id)
FROM maintenance_work_orders WHERE plan_id = '<saved plan ID>';
```

Both counts should be one for the above one-minute-overdue daily test before tomorrow's occurrence. No test plans are automatically inserted into the real application database.

## Calendar and edit policy

- Daily and weekly schedules advance by calendar dates in the plan's IANA timezone. Monthly schedules use the **original anchor's day** and calendar month, clamping only that month's occurrence to its last day: January 31 → February 28/29 → March 31. February clamping never permanently changes the anchor to the 28th/29th. Work completion/verification time does not influence recurrence.
- The first instant is preserved exactly. For later DST-ambiguous local times, use the first occurrence; for nonexistent local times, shift forward through the timezone gap. Subsequent occurrences return to the original local clock time. This is an explicit application scheduling policy, not a manufacturer interval recommendation.
- Every configuration edit publishes an immutable schedule revision. The old revision keeps all unissued occurrences due **at or before the edit cutover**; its future occurrences are replaced. The revised schedule begins strictly after that cutover, using its own original calendar anchor. An edited first date in the past does not replay past occurrences under the revised schedule.
- Already-issued jobs retain the plan version, task, instructions, checklist and interval reference they were issued with. Editing a plan never rewrites issued work. Old overdue, unissued work retains its old revision's snapshot; this remains true when editing a paused plan.
- Pause/resume does not reset or re-anchor schedules. All revisions are skipped while the plan is paused. On resume, overdue old/new revision occurrences are reconciled in chronological order, in batches of **at most 100 jobs per evaluation**. Repeated ticks continue the backlog without silently dropping it. Large backlogs may require several intervals.
- The edit cutover cannot precede the most recently issued scheduled time, protecting issued history if the clock moves backward. Calendar values beyond Python's supported year range have no further representable occurrence and are marked exhausted.

## Persistence and runtime

Maintenance migration **5** adds schedule revisions, unique occurrence records and nullable preventive-reference/snapshot fields on work orders. It preserves existing corrective work, plan records, accounts and telemetry. Existing v4 plans are initialized once from their saved original anchor. New plans are initialized transactionally at creation. No data is seeded.

Each issue transaction creates the Triaged job with `action_type=preventive`, a plan ID, deterministic occurrence ID, plan-version snapshot and `original_due_at`/`due_at`. The occurrence identity is unique by project/plan/revision/calendar index; work-order occurrence references are also unique in SQLite. Job, audit, occurrence and next-index/next-due progress commit together. A failed write rolls them back together. Independent connections/processes serialize generation with SQLite write transactions; repeated/concurrent ticks and restart cannot duplicate an occurrence.

The worker starts/stops with `server.py`, uses the existing database connection/lock, and reports errors without advancing failed occurrence progress. It retries on the next interval. Shutdown stops and joins it before closing storage. No browser polling, public generation endpoint, scheduler dependency or external service is required.

The existing plan list/detail and mutation APIs return an additional `scheduler` object. Status is runtime state supplied by the server, not a persistent “running” flag that survives a stopped process. API-only test fixtures that do not start the application worker report `not_started`. The UI records when status was checked and reminds users it requires a running Python server.

Plan management still requires a manager/admin, project grant, current authenticated session and CSRF for writes. Plan creation uses per-user/project submission keys; edits/status actions use expected versions and persistent plan audits. First due input is interpreted in the named schedule timezone (default Africa/Tripoli), independently of the browser timezone. Automatic generation acts as the explicit `preventive-scheduler` system actor.

## Focused validation

```sh
.venv/bin/python -m unittest tests.test_preventive_scheduler tests.test_preventive_plans tests.test_maintenance tests.test_maintenance_reports tests.test_technician
node tests/preventive-browser.js
```

All **43** focused Python tests passed. New tests use a frozen/injected clock, without waiting for due dates, covering not-yet-due/due, repeated/concurrent ticks, restart, paused/resumed backlog, prospective edits and immutable evidence, missed occurrences/batch limits, timezone/DST/month-end rules, successful assignment, rollback and worker start/stop. The focused browser check passed for plan management/status and injected-clock generation, job snapshot/Preventive labels and assignment. Syntax/format/diff checks passed. Test databases/accounts/jobs are temporary.
