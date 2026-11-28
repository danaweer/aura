"""AHU plans and immutable scheduling revisions; generation runs in the server worker."""
import hashlib
import json
import uuid
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from auth import AuthError
from maintenance import ConflictError, _now, _text
from maintenance_scheduler import open_revision, stamp, utc

PLAN_FIELDS={"task_name","instructions","checklist","recurrence","interval_source","schedule_timezone"}


class PlanStore:
    def __init__(self, store):
        self.s=store
        self.clock=lambda:datetime.now(timezone.utc)

    def _authorize(self, actor, project, token):
        _text(project,"project_id")
        self.s.workflow._actor(actor,project,("manager","administrator"),token)
        if project!="atrium-building": raise AuthError(403,"Preventive setup is limited to the Atrium pilot")

    def _asset(self, project, asset):
        if asset!="AHU-L1-01" or not self.s._one("SELECT asset_id FROM maintenance_assets WHERE project_id=? AND asset_id=?",(project,asset)):
            raise ValueError("Select the registered AHU-L1-01 pilot asset")

    @staticmethod
    def _data(data):
        data=dict(data)
        if set(data)-PLAN_FIELDS-{"first_due_at","first_due_local"} or not PLAN_FIELDS-{"schedule_timezone"}<=set(data):
            raise ValueError("Invalid plan fields")
        if ("first_due_at" in data)==("first_due_local" in data): raise ValueError("Provide exactly one first due date/time")
        for field,limit in (("task_name",500),("instructions",10000),("interval_source",2000)):
            data[field]=_text(data[field],field,limit).strip()
        if data["recurrence"] not in ("daily","weekly","monthly"): raise ValueError("Recurrence must be daily, weekly or monthly")
        items=data["checklist"]
        if not isinstance(items,list) or not 1<=len(items)<=100: raise ValueError("Provide 1–100 inspection checklist items")
        data["checklist"]=[_text(item,"checklist item",1000).strip() for item in items]
        zone_name=_text(data.get("schedule_timezone","Africa/Tripoli"),"schedule timezone",128)
        try: zone=ZoneInfo(zone_name)
        except (ZoneInfoNotFoundError,ValueError): raise ValueError("Provide a valid IANA schedule timezone") from None
        data["schedule_timezone"]=zone_name
        field="first_due_at" if "first_due_at" in data else "first_due_local"
        value=_text(data.pop(field),"first due date/time",64)
        try:
            if "T" not in value: raise ValueError("Provide both date and time")
            due=datetime.fromisoformat(value.replace("Z","+00:00"))
            if field=="first_due_at":
                if due.tzinfo is None or due.utcoffset() is None: raise ValueError("First due date/time must include a UTC offset")
            else:
                if due.tzinfo is not None: raise ValueError("Local due time must not include an offset")
                candidates=set()
                for fold in (0,1):
                    candidate=due.replace(tzinfo=zone,fold=fold).astimezone(timezone.utc)
                    if candidate.astimezone(zone).replace(tzinfo=None)==due: candidates.add(candidate)
                if len(candidates)!=1: raise ValueError("Choose an unambiguous, existing local time in this timezone")
                due=candidates.pop()
            data["first_due_at"]=due.astimezone(timezone.utc).isoformat().replace("+00:00","Z")
        except (ValueError,OverflowError) as exc: raise ValueError(f"Invalid first due date/time: {exc}") from None
        return data

    def _get(self, project, plan_id):
        row=self.s._one("SELECT * FROM maintenance_plans WHERE project_id=? AND plan_id=?",(project,plan_id))
        if row:
            row["checklist"]=json.loads(row.pop("checklist_json"))
            row.pop("request_key");row.pop("request_hash")
        return row

    def _event(self, plan, actor, action, before):
        self.s.connection.execute("INSERT INTO maintenance_plan_events VALUES (?,?,?,?,?,?,?,?)",
            (plan["project_id"],str(uuid.uuid4()),plan["plan_id"],actor,plan["updated_at"],action,
             json.dumps(before) if before else None,json.dumps(plan)))

    def list(self, actor, project, token=None):
        with self.s.lock:
            self._authorize(actor,project,token)
            ids=self.s.connection.execute("SELECT plan_id FROM maintenance_plans WHERE project_id=? ORDER BY created_at DESC,plan_id",(project,)).fetchall()
            return [self._get(project,row[0]) for row in ids]

    def detail(self, actor, project, plan_id, token=None):
        with self.s.lock:
            self._authorize(actor,project,token)
            plan=self._get(project,plan_id)
            if not plan: raise LookupError("Plan not found")
            events=self.s._many("SELECT * FROM maintenance_plan_events WHERE project_id=? AND plan_id=? ORDER BY at,event_id",(project,plan_id))
            for event in events:
                raw=event.pop("before_json");event["before"]=json.loads(raw) if raw else None
                event["after"]=json.loads(event.pop("after_json"))
            return {"plan":plan,"events":events}

    def create(self, actor, project, asset_id, request_key, data, token=None):
        _text(request_key,"submission key",200)
        data=self._data(data)
        fingerprint=hashlib.sha256(json.dumps([asset_id,data],sort_keys=True).encode()).hexdigest()
        with self.s._write():
            self._authorize(actor,project,token);self._asset(project,asset_id)
            old=self.s._one("SELECT plan_id,request_hash FROM maintenance_plans WHERE project_id=? AND created_by=? AND request_key=?",(project,actor,request_key))
            if old:
                if old["request_hash"]!=fingerprint: raise ConflictError("Submission key already used for a different plan")
                return self._get(project,old["plan_id"])
            plan_id,at=str(uuid.uuid4()),stamp(self.clock())
            self.s.connection.execute("""INSERT INTO maintenance_plans
                (project_id,plan_id,asset_id,task_name,instructions,checklist_json,recurrence,first_due_at,schedule_timezone,interval_source,status,created_by,updated_by,created_at,updated_at,request_key,request_hash)
                VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?,?)""",
                (project,plan_id,asset_id,data["task_name"],data["instructions"],json.dumps(data["checklist"]),data["recurrence"],data["first_due_at"],data["schedule_timezone"],data["interval_source"],actor,actor,at,at,request_key,fingerprint))
            plan=self._get(project,plan_id);open_revision(self.s,plan);self._event(plan,actor,"created",None);return plan

    def update(self, actor, project, plan_id, expected_version, data=None, action=None, token=None):
        if type(expected_version) is not int or expected_version<1: raise ValueError("A positive expected_version is required")
        if action not in (None,"pause","resume"): raise ValueError("Invalid plan action")
        if (data is None)==(action is None): raise ValueError("Provide a plan edit or status action")
        values=self._data(data) if data is not None else None
        with self.s._write():
            self._authorize(actor,project,token)
            before=self._get(project,plan_id)
            if not before: raise LookupError("Plan not found")
            self._asset(project,before["asset_id"])
            if before["version"]!=expected_version: raise ConflictError("Plan changed; reload before editing")
            open_revision(self.s,before)
            changes={"updated_by":actor,"updated_at":stamp(self.clock())}
            if values is not None:
                changes.update(values);changes["checklist_json"]=json.dumps(changes.pop("checklist"))
            else:
                desired="paused" if action=="pause" else "active"
                if before["status"]==desired: raise ConflictError("Plan already has this status; reload")
                changes["status"]=desired
            self.s.connection.execute("UPDATE maintenance_plans SET "+",".join(f"{key}=?" for key in changes)+",version=version+1 WHERE project_id=? AND plan_id=? AND version=?",tuple(changes.values())+(project,plan_id,expected_version))
            plan=self._get(project,plan_id)
            if values is not None: open_revision(self.s,plan,utc(self.clock()))
            self._event(plan,actor,action or "edited",before);return plan
