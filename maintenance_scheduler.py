"""Durable calendar-anchored preventive issuance; no browser or completion dependency."""
import calendar
import json
import logging
import threading
import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

LOG=logging.getLogger("aura.scheduler")


def utc(value):
    if not isinstance(value,datetime) or value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("Scheduler clock must return an aware datetime")
    return value.astimezone(timezone.utc)


def stamp(value): return utc(value).isoformat(timespec="microseconds").replace("+00:00","Z")
def parse(value): return datetime.fromisoformat(value.replace("Z","+00:00"))


def occurrence_due(snapshot, index):
    """Clamp month ends from the original day. Gaps shift forward; folds use first occurrence."""
    anchor=parse(snapshot["first_due_at"])
    if index==0: return utc(anchor)
    zone=ZoneInfo(snapshot["schedule_timezone"]);local=anchor.astimezone(zone).replace(tzinfo=None)
    recurrence=snapshot["recurrence"]
    if recurrence=="monthly":
        month=local.year*12+local.month-1+index;year,month=divmod(month,12);month+=1
        target=local.replace(year=year,month=month,day=min(local.day,calendar.monthrange(year,month)[1]))
    else: target=local+timedelta(days=index*(7 if recurrence=="weekly" else 1))
    candidates=[target.replace(tzinfo=zone,fold=fold).astimezone(timezone.utc) for fold in (0,1)]
    valid=[candidate for candidate in candidates if candidate.astimezone(zone).replace(tzinfo=None)==target]
    return min(valid) if valid else max(candidates)


def first_after(snapshot, cutover):
    zone=ZoneInfo(snapshot["schedule_timezone"])
    start=parse(snapshot["first_due_at"]).astimezone(zone);end=cutover.astimezone(zone)
    if snapshot["recurrence"]=="monthly": index=max(0,(end.year-start.year)*12+end.month-start.month)
    else: index=max(0,(end.date()-start.date()).days//(7 if snapshot["recurrence"]=="weekly" else 1))
    while occurrence_due(snapshot,index)<=cutover: index+=1
    return index


def open_revision(store, plan, cutover=None):
    """Caller holds the write transaction. Keep overdue old-revision work eligible."""
    previous=store._one("SELECT * FROM maintenance_schedule_revisions WHERE project_id=? AND plan_id=? ORDER BY revision DESC LIMIT 1",(plan["project_id"],plan["plan_id"]))
    if previous and cutover is None: return
    revision=1
    if previous:
        issued=store._one("SELECT MAX(scheduled_due_at) AS due FROM maintenance_occurrences WHERE project_id=? AND plan_id=?",(plan["project_id"],plan["plan_id"]))
        if issued["due"]: cutover=max(cutover,parse(issued["due"]))
        if previous["starts_after"]: cutover=max(cutover,parse(previous["starts_after"]))
        store.connection.execute("UPDATE maintenance_schedule_revisions SET ends_at=? WHERE project_id=? AND plan_id=? AND revision=?",(stamp(cutover),plan["project_id"],plan["plan_id"],previous["revision"]))
        revision=previous["revision"]+1
    # A first revision retains all original occurrences, including a past first due date.
    after=cutover if previous else None
    exhausted=0
    try:
        index=first_after(plan,after) if after is not None else 0
        due=stamp(occurrence_due(plan,index))
    except (ValueError,OverflowError): index=0;due=stamp(parse(plan["first_due_at"]));exhausted=1
    store.connection.execute("INSERT INTO maintenance_schedule_revisions VALUES (?,?,?,?,?,?,?,?,?)",(plan["project_id"],plan["plan_id"],revision,json.dumps(plan),stamp(after) if after else None,None,index,due,exhausted))


class PreventiveScheduler:
    def __init__(self, store, clock=None, interval=15, batch_size=100):
        if interval<=0 or type(batch_size) is not int or not 1<=batch_size<=1000: raise ValueError("Invalid scheduler limits")
        self.store=store;self.clock=clock or (lambda:datetime.now(timezone.utc))
        self.interval=interval;self.batch_size=batch_size;self.stop_event=threading.Event();self.thread=None
        self.state_lock=threading.Lock();self.last_success=None;self.last_error=None;self.last_issued=0
        store.scheduler=self;store.plans.clock=self.clock

    def status(self):
        with self.state_lock:
            running=bool(self.thread and self.thread.is_alive() and not self.stop_event.is_set())
            return dict(running=running,state="error" if running and self.last_error else "running" if running else "stopped",
                        interval_seconds=self.interval,batch_size=self.batch_size,last_success_at=self.last_success,last_error=self.last_error,last_issued=self.last_issued)

    def tick(self):
        now=utc(self.clock());issued=0;s=self.store
        try:
            with s._write():
                legacy=s._many("""SELECT p.project_id,p.plan_id FROM maintenance_plans p WHERE NOT EXISTS
                    (SELECT 1 FROM maintenance_schedule_revisions r WHERE r.project_id=p.project_id AND r.plan_id=p.plan_id)""",())
                for row in legacy: open_revision(s,s.plans._get(row["project_id"],row["plan_id"]))
            for _ in range(self.batch_size):
                if self.stop_event.is_set(): break
                with s._write():
                    row=s._one("""SELECT r.* FROM maintenance_schedule_revisions r JOIN maintenance_plans p
                        ON p.project_id=r.project_id AND p.plan_id=r.plan_id
                        WHERE p.status='active' AND r.exhausted=0 AND r.next_due_at<=?
                        AND (r.ends_at IS NULL OR r.next_due_at<=r.ends_at)
                        ORDER BY r.next_due_at,r.project_id,r.plan_id,r.revision LIMIT 1""",(stamp(now),))
                    if not row: break
                    plan=json.loads(row["snapshot_json"])
                    occurrence=str(uuid.uuid5(uuid.NAMESPACE_URL,f'aura/{row["project_id"]}/{row["plan_id"]}/{row["revision"]}/{row["next_index"]}'))
                    job=s._insert_work_order(row["project_id"],plan["asset_id"],plan["task_name"],plan["instructions"],"Normal","preventive-scheduler",None,None,
                        origin="preventive-plan",state="Triaged",at=stamp(now),preventive={"plan_id":row["plan_id"],"occurrence_id":occurrence,"snapshot":plan,"due_at":row["next_due_at"]})
                    s.connection.execute("INSERT INTO maintenance_occurrences VALUES (?,?,?,?,?,?,?,?)",(row["project_id"],occurrence,row["plan_id"],row["revision"],row["next_index"],row["next_due_at"],job["work_order_id"],stamp(now)))
                    index=row["next_index"]+1;exhausted=0
                    try: due=stamp(occurrence_due(plan,index))
                    except (ValueError,OverflowError): due=row["next_due_at"];exhausted=1
                    s.connection.execute("UPDATE maintenance_schedule_revisions SET next_index=?,next_due_at=?,exhausted=? WHERE project_id=? AND plan_id=? AND revision=?",(index,due,exhausted,row["project_id"],row["plan_id"],row["revision"]))
                issued+=1
            with self.state_lock: self.last_success=stamp(now);self.last_error=None;self.last_issued=issued
            return issued
        except Exception as exc:
            with self.state_lock: self.last_error=str(exc)
            raise

    def start(self):
        if self.thread and self.thread.is_alive(): return
        self.stop_event.clear()
        self.thread=threading.Thread(target=self._run,name="preventive-scheduler",daemon=True);self.thread.start()

    def _run(self):
        while not self.stop_event.is_set():
            try: self.tick()
            except Exception: LOG.exception("Preventive generation failed; unissued schedule progress retained")
            self.stop_event.wait(self.interval)

    def stop(self):
        self.stop_event.set()
        if self.thread: self.thread.join()
