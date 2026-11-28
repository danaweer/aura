"""Deterministic preventive issuance; no real-time sleeps or example production data."""
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from history import HistoryStore
from maintenance_scheduler import PreventiveScheduler, occurrence_due, parse
from tests.test_auth import PASSWORD, PROJECT


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.folder=tempfile.TemporaryDirectory();self.addCleanup(self.folder.cleanup)
        self.path=Path(self.folder.name)/"aura.sqlite3"
        self.history=HistoryStore(self.path);self.addCleanup(self.history.close)
        self.s=self.history.maintenance
        self.admin=self.history.auth.bootstrap_admin("admin","Test administrator",PASSWORD)
        self.tech=self.history.auth.create_user(self.admin["user_id"],"technician","Test technician",PASSWORD,"technician",[PROJECT])
        self.now=parse("2024-01-31T07:30:00Z")
        self.scheduler=PreventiveScheduler(self.s,clock=lambda:self.now,batch_size=2)

    def plan(self,**changes):
        data=dict(task_name="Inspect AHU",instructions="User test inspection instructions",checklist=["Check condition","Record observations"],
                  recurrence="monthly",first_due_at="2024-01-31T07:30:00Z",schedule_timezone="Africa/Tripoli",interval_source="User-configured test schedule")
        data.update(changes)
        return self.s.plans.create(self.admin["user_id"],PROJECT,"AHU-L1-01","plan",data)

    def edit(self,plan,**changes):
        data={name:plan[name] for name in ("task_name","instructions","checklist","recurrence","first_due_at","schedule_timezone","interval_source")}
        data.update(changes)
        return self.s.plans.update(self.admin["user_id"],PROJECT,plan["plan_id"],plan["version"],data=data)

    def jobs(self): return sorted(self.s.list_work_orders(PROJECT),key=lambda job:job["original_due_at"])

    def test_not_due_due_repeated_and_assignment(self):
        plan=self.plan();self.now-=timedelta(seconds=1)
        self.assertEqual(self.scheduler.tick(),0)
        self.now+=timedelta(seconds=1);self.assertEqual(self.scheduler.tick(),1)
        self.assertEqual(self.scheduler.tick(),0)
        job=self.jobs()[0]
        self.assertEqual((job["action_type"],job["state"],job["plan_id"]),("preventive","Triaged",plan["plan_id"]))
        self.assertEqual(parse(job["original_due_at"]),self.now)
        self.assertEqual(job["due_at"],job["original_due_at"])
        self.assertEqual(json.loads(job["plan_snapshot_json"])["checklist"],plan["checklist"])
        assigned=self.s.workflow.action(self.admin["user_id"],PROJECT,job["work_order_id"],job["version"],"assign",note="Assign issued preventive work",assignee_id=self.tech["user_id"])
        self.assertEqual(assigned["state"],"Assigned")
        self.assertEqual(assigned["original_due_at"],job["original_due_at"])
        self.assertEqual(self.s.workflow.tasks(self.tech["user_id"])[0]["work_order_id"],job["work_order_id"])

    def test_missed_occurrences_bounded_and_restart(self):
        self.plan();self.now=parse("2024-05-31T07:30:00Z")
        self.assertEqual(self.scheduler.tick(),2)
        reopened=HistoryStore(self.path);self.addCleanup(reopened.close)
        restarted=PreventiveScheduler(reopened.maintenance,clock=lambda:self.now,batch_size=2)
        self.assertEqual(restarted.tick(),2);self.assertEqual(restarted.tick(),1);self.assertEqual(restarted.tick(),0)
        self.assertEqual([parse(job["original_due_at"]).date().isoformat() for job in self.jobs()],
                         ["2024-01-31","2024-02-29","2024-03-31","2024-04-30","2024-05-31"])
        self.assertFalse(restarted.status()["running"])

    def test_concurrent_ticks_use_sqlite_unique_occurrences(self):
        self.plan();self.now=parse("2024-03-31T07:30:00Z")
        histories=[HistoryStore(self.path) for _ in range(4)]
        for history in histories:self.addCleanup(history.close)
        workers=[PreventiveScheduler(history.maintenance,clock=lambda:self.now,batch_size=1) for history in histories]
        with ThreadPoolExecutor(max_workers=4) as pool:
            counts=list(pool.map(lambda worker:worker.tick(),workers*2))
        self.assertEqual(sum(counts),3);self.assertEqual(len(self.jobs()),3)
        self.assertEqual(self.s.connection.execute("SELECT COUNT(DISTINCT occurrence_id),COUNT(*) FROM maintenance_occurrences").fetchone(),(3,3))
        with self.assertRaises(sqlite3.IntegrityError),self.s.connection:
            self.s.connection.execute("INSERT INTO maintenance_occurrences SELECT * FROM maintenance_occurrences LIMIT 1")

    def test_pause_resume_keeps_progress_and_catches_up(self):
        plan=self.plan();self.scheduler.tick()
        paused=self.s.plans.update(self.admin["user_id"],PROJECT,plan["plan_id"],1,action="pause")
        before=self.s.connection.execute("SELECT * FROM maintenance_schedule_revisions").fetchall()
        self.now=parse("2024-05-31T07:30:00Z")
        self.assertEqual(self.scheduler.tick(),0)
        self.assertEqual(self.s.connection.execute("SELECT * FROM maintenance_schedule_revisions").fetchall(),before)
        self.s.plans.update(self.admin["user_id"],PROJECT,plan["plan_id"],paused["version"],action="resume")
        self.assertEqual(self.scheduler.tick(),2);self.assertEqual(self.scheduler.tick(),2)
        self.assertEqual(len(self.jobs()),5)

    def test_edit_is_prospective_and_does_not_rewrite_or_replay_issued_work(self):
        plan=self.plan();self.scheduler.tick();original=self.jobs()[0]
        self.now=parse("2024-02-10T12:00:00Z")
        edited=self.edit(plan,task_name="Revised task",instructions="Revised instructions",checklist=["New check"],recurrence="daily",first_due_at="2024-01-01T07:30:00Z")
        self.assertEqual(self.scheduler.tick(),0)
        self.now=parse("2024-02-11T07:30:00Z");self.assertEqual(self.scheduler.tick(),1)
        jobs=self.jobs();self.assertEqual(jobs[0],original)
        self.assertEqual(jobs[1]["title"],"Revised task")
        self.assertEqual(jobs[1]["description"],"Revised instructions")
        self.assertEqual(json.loads(jobs[1]["plan_snapshot_json"])["checklist"],["New check"])
        self.assertEqual(jobs[1]["plan_version"],edited["version"])
        self.assertEqual(self.scheduler.tick(),0)

    def test_edit_retains_unissued_old_backlog_even_while_paused(self):
        plan=self.plan()
        paused=self.s.plans.update(self.admin["user_id"],PROJECT,plan["plan_id"],1,action="pause")
        self.now=parse("2024-03-15T12:00:00Z")
        edited=self.edit(paused,task_name="New revision",recurrence="daily",first_due_at="2024-03-01T07:30:00Z")
        self.assertEqual(self.scheduler.tick(),0)
        self.s.plans.update(self.admin["user_id"],PROJECT,plan["plan_id"],edited["version"],action="resume")
        self.assertEqual(self.scheduler.tick(),2)
        self.assertEqual([job["title"] for job in self.jobs()],["Inspect AHU","Inspect AHU"])
        self.now=parse("2024-03-16T07:30:00Z");self.assertEqual(self.scheduler.tick(),1)
        self.assertEqual(self.jobs()[-1]["title"],"New revision")

    def test_calendar_timezone_month_end_and_dst_rules(self):
        base=dict(first_due_at="2024-01-31T07:30:00Z",recurrence="monthly",schedule_timezone="Africa/Tripoli")
        self.assertEqual([occurrence_due(base,n).date().isoformat() for n in (0,1,2,3)], ["2024-01-31","2024-02-29","2024-03-31","2024-04-30"])
        base["first_due_at"]="2023-01-31T07:30:00Z"
        self.assertEqual(occurrence_due(base,1).day,28);self.assertEqual(occurrence_due(base,2).day,31)
        base.update(first_due_at="2024-03-09T14:00:00Z",recurrence="daily",schedule_timezone="America/New_York")
        self.assertEqual(occurrence_due(base,1),parse("2024-03-10T13:00:00Z"))
        base["recurrence"]="weekly";self.assertEqual(occurrence_due(base,1),parse("2024-03-16T13:00:00Z"))
        base.update(first_due_at="2024-03-09T07:30:00Z",recurrence="daily")
        self.assertEqual(occurrence_due(base,1),parse("2024-03-10T07:30:00Z"))
        self.assertEqual(occurrence_due(base,2),parse("2024-03-11T06:30:00Z"))
        base["first_due_at"]="2024-11-02T05:30:00Z"
        self.assertEqual(occurrence_due(base,1),parse("2024-11-03T05:30:00Z"))

    def test_failed_generation_cannot_advance_cursor_without_job(self):
        self.plan()
        before=self.s.connection.execute("SELECT * FROM maintenance_schedule_revisions").fetchall()
        self.s.connection.execute("""CREATE TEMP TRIGGER fail_occurrence BEFORE INSERT ON maintenance_occurrences
            BEGIN SELECT RAISE(ABORT,'test occurrence write failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError):self.scheduler.tick()
        self.assertEqual(self.jobs(),[])
        self.assertEqual(self.s.connection.execute("SELECT * FROM maintenance_schedule_revisions").fetchall(),before)
        self.assertEqual(self.s.connection.execute("SELECT COUNT(*) FROM maintenance_audit_events").fetchone()[0],0)
        self.s.connection.execute("DROP TRIGGER fail_occurrence")
        self.assertEqual(self.scheduler.tick(),1);self.assertEqual(self.scheduler.tick(),0)

    def test_worker_starts_and_stops_without_browser_or_real_time_wait(self):
        self.plan();finished=threading.Event();original=self.scheduler.tick
        def tick():
            try:return original()
            finally:finished.set()
        with patch.object(self.scheduler,"tick",side_effect=tick):
            self.scheduler.start()
            try:
                self.assertTrue(finished.wait(5));self.assertTrue(self.scheduler.status()["running"])
            finally:self.scheduler.stop()
        self.assertFalse(self.scheduler.thread.is_alive());self.assertFalse(self.scheduler.status()["running"])
        self.assertEqual(len(self.jobs()),1)

    def test_existing_v4_plan_is_initialized_once(self):
        self.plan()
        with self.s.connection:self.s.connection.execute("DELETE FROM maintenance_schedule_revisions")
        self.assertEqual(self.scheduler.tick(),1);self.assertEqual(self.scheduler.tick(),0)
        self.assertEqual(self.s.connection.execute("SELECT COUNT(*) FROM maintenance_schedule_revisions").fetchone()[0],1)


if __name__=="__main__":unittest.main()
