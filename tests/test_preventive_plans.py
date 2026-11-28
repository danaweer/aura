"""Pilot plan setup only: persistence, inputs, permissions and versioned changes."""
import secrets
import sqlite3
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from history import HistoryStore
from server import TelemetryHub, make_handler
from tests.test_auth import Client, PASSWORD, PROJECT


def payload(**changes):
    data=dict(project_id=PROJECT,asset_id="AHU-L1-01",request_key=secrets.token_hex(12),
              task_name="User inspection",instructions="Follow the supplied site procedure",
              checklist=["Record condition","Record any concerns"],recurrence="weekly",
              first_due_local="2027-01-01T09:30",schedule_timezone="Africa/Tripoli",
              interval_source="User-configured demonstration schedule; not a manufacturer interval")
    data.update(changes);return data


class PreventivePlanTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder=tempfile.TemporaryDirectory();cls.path=Path(cls.folder.name)/"aura.sqlite3"
        cls.history=HistoryStore(cls.path);cls.store=cls.history.maintenance
        cls.hub=TelemetryHub("fixture",502,1,1,1,True,cls.history)
        admin=cls.history.auth.bootstrap_admin("admin","Administrator",PASSWORD)
        for name,role,projects in [("manager","manager",[PROJECT]),("employee","employee",[PROJECT]),("technician","technician",[PROJECT]),("viewer","viewer",[PROJECT]),("foreign","manager",["meeting-room"])]:
            cls.history.auth.create_user(admin["user_id"],name,name,PASSWORD,role,projects)
        cls.server=ThreadingHTTPServer(("127.0.0.1",0),make_handler(cls.hub));cls.server.daemon_threads=True
        cls.thread=threading.Thread(target=cls.server.serve_forever,daemon=True);cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.hub.stop.set();cls.server.shutdown();cls.server.server_close();cls.thread.join(2);cls.history.close();cls.folder.cleanup()

    def client(self,name="manager"):
        client=Client(self.server);self.assertEqual(client.login(name)[0],200);return client

    def create(self,client=None,body=None):
        client=client or self.client();status,data=client.call("/api/maintenance/plans",body or payload())
        self.assertEqual(status,200,data);return data["plan"]

    def test_create_duplicate_and_persistence_without_generated_work(self):
        client=self.client();body=payload();plan=self.create(client,body)
        self.assertEqual(plan["first_due_at"],"2027-01-01T07:30:00Z")
        self.assertEqual(plan["schedule_timezone"],"Africa/Tripoli")
        self.assertEqual(plan["status"],"active");self.assertEqual(plan["version"],1)
        actor=client.call("/api/auth/me")[1]["user"]["user_id"]
        self.assertEqual(plan["created_by"],actor);self.assertEqual(plan["updated_by"],actor)
        self.assertEqual(self.create(client,body),plan)
        self.assertEqual(client.call("/api/maintenance/plans",{**body,"task_name":"Different"})[0],409)
        self.assertEqual(self.store.list_work_orders(PROJECT),[])
        reopened=HistoryStore(self.path)
        try:
            detail=reopened.maintenance.plans.detail(actor,PROJECT,plan["plan_id"])
            self.assertEqual(detail["plan"],plan)
            self.assertEqual(len(detail["events"]),1)
            self.assertEqual(detail["events"][0]["actor"],actor)
        finally: reopened.close()

    def test_edit_pause_resume_versions_and_audit(self):
        client=self.client();plan=self.create(client);path="/api/maintenance/plans/"+plan["plan_id"]
        def status(action,version): return client.call(path+"/actions",dict(project_id=PROJECT,expected_version=version,action=action))
        code,result=status("pause",1);self.assertEqual(code,200);paused=result["plan"]
        self.assertEqual(paused["status"],"paused")
        self.assertEqual(status("pause",2)[0],409)
        body=payload(task_name="Updated inspection",recurrence="monthly")
        body.pop("asset_id");body.pop("request_key");body["expected_version"]=2
        code,result=client.call(path,body);self.assertEqual(code,200);edited=result["plan"]
        self.assertEqual(edited["status"],"paused");self.assertEqual(edited["version"],3)
        self.assertEqual(client.call(path,body)[0],409)
        self.assertEqual(status("resume",2)[0],409)
        code,result=status("resume",3);self.assertEqual(code,200);self.assertEqual(result["plan"]["status"],"active")
        self.assertEqual(status("resume",4)[0],409)
        self.assertEqual(status("delete",4)[0],400)
        code,detail=client.call(path+"?project_id="+PROJECT);self.assertEqual(code,200)
        self.assertEqual([e["action"] for e in detail["events"]],["created","pause","edited","resume"])
        self.assertEqual(detail["events"][2]["before"]["task_name"],plan["task_name"])
        self.assertEqual(detail["events"][2]["after"]["task_name"],"Updated inspection")
        self.assertTrue(all(e["at"] and e["actor"]==plan["created_by"] for e in detail["events"]))
        self.assertEqual(self.store.list_work_orders(PROJECT),[])

    def test_invalid_fields_assets_dates_and_timezone(self):
        client=self.client()
        for changes in ({"task_name":" "},{"instructions":""},{"interval_source":""},{"checklist":[]},{"checklist":[""]},{"checklist":"text"},{"checklist":["x"]*101},{"recurrence":"yearly"},{"schedule_timezone":"No/SuchZone"},{"first_due_local":"2027-02-30T10:00"},{"first_due_local":"2027-01-01"},{"asset_id":"BS-G-01"},{"asset_id":"missing"},{"created_by":"forged"},{"status":"paused"},{"request_key":None}):
            self.assertEqual(client.call("/api/maintenance/plans",payload(**changes))[0],400,changes)
        for local in ("2024-03-10T02:30","2024-11-03T01:30"):
            self.assertEqual(client.call("/api/maintenance/plans",payload(schedule_timezone="America/New_York",first_due_local=local))[0],400)
        body=payload();body.pop("first_due_local");body["first_due_at"]="2027-01-01T09:30"
        self.assertEqual(client.call("/api/maintenance/plans",body)[0],400)
        body["first_due_at"]="2027-01-01T09:30:00+02:00";body.pop("schedule_timezone")
        plan=self.create(client,body);self.assertEqual(plan["schedule_timezone"],"Africa/Tripoli")
        self.assertEqual(plan["first_due_at"],"2027-01-01T07:30:00Z")
        plan=self.create(client,payload(recurrence="daily"));self.assertEqual(plan["recurrence"],"daily")

    def test_permissions_project_scope_csrf_and_administrator(self):
        manager=self.client();plan=self.create(manager);path="/api/maintenance/plans/"+plan["plan_id"]
        edit=payload();edit.pop("asset_id");edit.pop("request_key");edit["expected_version"]=1
        action=dict(project_id=PROJECT,expected_version=1,action="pause")
        for role in ("employee","technician","viewer","foreign"):
            client=self.client(role)
            for route,body in (("/api/maintenance/plans?project_id="+PROJECT,None),(path+"?project_id="+PROJECT,None),("/api/maintenance/plans",payload()),(path,edit),(path+"/actions",action)):
                self.assertEqual(client.call(route,body)[0],403,(role,route))
        self.assertEqual(Client(self.server).call("/api/maintenance/plans?project_id="+PROJECT)[0],401)
        self.assertEqual(manager.call(path+"?project_id=meeting-room")[0],403)
        self.assertEqual(self.client("foreign").call("/api/maintenance/plans",payload(project_id="meeting-room"))[0],403)
        self.assertEqual(manager.call(path,{**edit,"project_id":"meeting-room"})[0],403)
        for route,body in (("/api/maintenance/plans",payload()),(path,edit),(path+"/actions",action)):
            self.assertEqual(manager.call(route,body,headers={"X-CSRF-Token":"bad"})[0],403)
        self.assertEqual(self.create(self.client("admin"))["asset_id"],"AHU-L1-01")
        self.assertEqual(manager.call(path,{**edit,"expected_version":True})[0],400)
        self.assertEqual(manager.call(path,{**edit,"asset_id":"FP-01"})[0],400)

    def test_plan_audit_failure_is_atomic(self):
        client=self.client();plan=self.create(client);path="/api/maintenance/plans/"+plan["plan_id"]
        with patch.object(self.store.plans,"_event",side_effect=sqlite3.OperationalError("disk full")):
            self.assertEqual(client.call(path+"/actions",dict(project_id=PROJECT,expected_version=1,action="pause"))[0],503)
        detail=client.call(path+"?project_id="+PROJECT)[1]
        self.assertEqual(detail["plan"],plan);self.assertEqual(len(detail["events"]),1)

    def test_v4_additive_migration_preserves_existing_records_and_seeds_nothing(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/"v3.sqlite3";old=HistoryStore(path)
            user=old.auth.bootstrap_admin("legacy","Legacy administrator",PASSWORD)
            order=old.maintenance.create_work_order(PROJECT,"AHU-L1-01","Preserved corrective work")
            old.add_sample("source",{"id":"original-sample"});old.add_alarm("source",{"id":"original-alarm"})
            with old.connection:
                old.connection.execute("DROP TABLE maintenance_occurrences")
                old.connection.execute("DROP TABLE maintenance_schedule_revisions")
                old.connection.execute("DROP INDEX maintenance_job_occurrence")
                for column in ("plan_id","occurrence_id","plan_version","plan_snapshot_json"):
                    old.connection.execute(f"ALTER TABLE maintenance_work_orders DROP COLUMN {column}")
                old.connection.execute("DROP TABLE maintenance_plan_events");old.connection.execute("DROP TABLE maintenance_plans")
                old.connection.execute("DELETE FROM maintenance_schema_migrations WHERE version>=4")
            user_row=old.connection.execute("SELECT * FROM auth_users").fetchall()
            grants=old.connection.execute("SELECT * FROM auth_user_projects").fetchall();old.close()
            upgraded=HistoryStore(path)
            try:
                self.assertEqual(upgraded.connection.execute("SELECT * FROM auth_users").fetchall(),user_row)
                self.assertEqual(upgraded.connection.execute("SELECT * FROM auth_user_projects").fetchall(),grants)
                self.assertEqual(upgraded.maintenance.get_work_order(PROJECT,order["work_order_id"]),order)
                self.assertEqual(upgraded.maintenance.plans.list(user["user_id"],PROJECT),[])
                self.assertEqual(len(upgraded.samples("source")),1);self.assertEqual(len(upgraded.alarms("source")),1)
                self.assertEqual(upgraded.connection.execute("SELECT version FROM maintenance_schema_migrations ORDER BY version").fetchall(),[(1,),(2,),(3,),(4,),(5,)])
            finally: upgraded.close()


if __name__=="__main__": unittest.main()
