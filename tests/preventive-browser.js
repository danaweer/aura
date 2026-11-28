/* Real plan forms against isolated accounts and SQLite; no automatic example plans. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
const root = fileURLToPath(new URL("..", import.meta.url)),
  python = path.join(root, ".venv/bin/python");
const tmp = await mkdtemp(path.join(os.tmpdir(), "aura-plans-")),
  db = path.join(tmp, "aura.sqlite3"),
  password = randomBytes(24).toString("base64url");
execFileSync(
  python,
  [
    "-c",
    `import json,sys
from history import HistoryStore
s=HistoryStore(sys.argv[1]);p=json.load(sys.stdin)['password']
a=s.auth.bootstrap_admin('admin','Test administrator',p)
for role in ('manager','employee','technician'):s.auth.create_user(a['user_id'],role,'Test '+role,p,role,['atrium-building'])
s.close()`,
    db,
  ],
  { cwd: root, input: JSON.stringify({ password }) },
);
const probe = net.createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const url = `http://127.0.0.1:${port}`;
let server,
  browser,
  log = "";
try {
  server = spawn(
    python,
    [
      "-u",
      "server.py",
      "--demo",
      "--web-port",
      String(port),
      "--history-db",
      db,
    ],
    { cwd: root },
  );
  server.stdout.on("data", (v) => {
    log += v;
  });
  server.stderr.on("data", (v) => {
    log += v;
  });
  let ready = false;
  for (let n = 0; n < 60; n++) {
    if (server.exitCode !== null) throw new Error(log);
    try {
      if ((await fetch(`${url}/api/auth/session`)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert.ok(ready);
  browser = await chromium.launch({
    headless: true,
    channel: process.platform === "darwin" ? "chrome" : undefined,
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    colorScheme: "light",
    timezoneId: "America/Los_Angeles",
  });
  const page = await context.newPage(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  async function login(p, role) {
    await p.locator('#loginForm [name="username"]').fill(role);
    await p.locator('#loginForm [name="password"]').fill(password);
    await p.locator('#loginForm button[type="submit"]').click();
  }
  await page.goto(
    `${url}/#maintenance?project_id=atrium-building&section=preventive`,
  );
  await login(page, "manager");
  await expect(page.locator("#maintenancePreventivePanel")).toBeVisible();
  await expect(page.locator("#planMessage")).toContainText("No saved plans");
  await expect(page.locator("#maintenancePreventivePanel")).toContainText(
    "Backend scheduler running",
  );
  const form = page.locator("#preventivePlanForm");
  await expect(form.locator('[name="schedule_timezone"]')).toHaveValue(
    "Africa/Tripoli",
  );
  await form
    .locator('[name="task_name"]')
    .fill("Browser — user-configured inspection");
  await form
    .locator('[name="instructions"]')
    .fill("Use the user-supplied site instructions");
  await form
    .locator('[name="checklist"]')
    .fill("Record condition\nRecord concerns");
  await form.locator('[name="recurrence"]').selectOption("weekly");
  await form.locator('[name="first_due_local"]').fill("2027-01-01T09:30");
  await form
    .locator('[name="interval_source"]')
    .fill(
      "User-configured demonstration schedule, not a manufacturer interval",
    );
  await form.evaluate((form) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect(page.locator("#planMessage")).toHaveText("Plan saved.");
  const id = await page.locator("#planSelect").inputValue();
  assert.ok(id);
  const saved = (
    await (
      await page.request.get(
        `${url}/api/maintenance/plans?project_id=atrium-building`,
      )
    ).json()
  ).plans;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].first_due_at, "2027-01-01T07:30:00Z");
  await page.reload();
  await expect(page.locator("#planSelect")).toHaveValue(id);
  await expect(form.locator('[name="first_due_local"]')).toHaveValue(
    "2027-01-01T09:30",
  );
  const stale = await context.newPage();
  stale.on("pageerror", (e) => errors.push(e.message));
  await stale.goto(
    `${url}/#maintenance?project_id=atrium-building&section=preventive`,
  );
  await expect(stale.locator("#planSelect")).toHaveValue(id);
  await form.locator('[name="task_name"]').fill("Edited user inspection");
  await form.locator('[name="recurrence"]').selectOption("monthly");
  await page.locator("#planSave").click();
  await expect(page.locator("#planMessage")).toHaveText("Plan saved.");
  await stale
    .locator('#preventivePlanForm [name="instructions"]')
    .fill("Stale edit retained");
  await stale.locator("#planSave").click();
  await expect(stale.locator("#planMessage")).toContainText("Plan changed");
  await expect(
    stale.locator('#preventivePlanForm [name="instructions"]'),
  ).toHaveValue("Stale edit retained");
  await page.locator("#planStatusAction").click();
  await expect(page.locator("#planMessage")).toContainText("Plan paused");
  await page.reload();
  await expect(page.locator("#planDetails")).toContainText("paused");
  await expect(page.locator("#planStatusAction")).toHaveText("Resume plan");
  await expect(form.locator('[name="task_name"]')).toHaveValue(
    "Edited user inspection",
  );
  await page.locator("#planStatusAction").click();
  await expect(page.locator("#planMessage")).toContainText("Plan resumed");
  await page
    .locator("#planHistory")
    .locator("..")
    .locator("summary")
    .first()
    .click();
  for (const action of ["created", "edited", "pause", "resume"])
    await expect(page.locator("#planHistory")).toContainText(action);
  await mkdir(path.join(root, "test-results"), { recursive: true });
  await page.screenshot({
    path: path.join(root, "test-results/preventive-plans-light.png"),
  });
  await page.locator("#themeToggle").click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
  await page.screenshot({
    path: path.join(root, "test-results/preventive-plans-phone-dark.png"),
  });
  assert.equal(
    (
      await (
        await page.request.get(
          `${url}/api/maintenance/overview?project_id=atrium-building`,
        )
      ).json()
    ).work_orders.length,
    0,
  );
  // Inject a frozen clock into a temporary DB evaluator; do not wait for a real-time tick.
  const generated = JSON.parse(
    execFileSync(
      python,
      [
        "-c",
        `
import json,sys
from datetime import datetime,timedelta,timezone
from history import HistoryStore
from maintenance_scheduler import PreventiveScheduler
s=HistoryStore(sys.argv[1]); now=datetime.now(timezone.utc)
scheduler=PreventiveScheduler(s.maintenance,clock=lambda:now)
actor=s.connection.execute("SELECT user_id FROM auth_users WHERE username='manager'").fetchone()[0]
p=s.maintenance.plans.create(actor,'atrium-building','AHU-L1-01','issued-ui-test',dict(task_name='Test preventive issuance',instructions='Use the snapshotted instructions',checklist=['Snapshot check'],recurrence='daily',first_due_at=(now-timedelta(minutes=1)).isoformat(),schedule_timezone='Africa/Tripoli',interval_source='User-configured demonstration schedule'))
scheduler.tick(); assert scheduler.tick()==0
jobs=s.connection.execute("SELECT work_order_id FROM maintenance_work_orders WHERE plan_id=?",(p['plan_id'],)).fetchall(); assert len(jobs)==1
print(json.dumps(dict(plan_id=p['plan_id'],work_order_id=jobs[0][0])));s.close()
`,
        db,
      ],
      { cwd: root, encoding: "utf8" },
    ),
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('[data-maintenance-tab="work-orders"]').click();
  await expect(
    page.locator(
      `#maintenanceWorkOrderSelect option[value="${generated.work_order_id}"]`,
    ),
  ).toContainText("Preventive");
  await page
    .locator("#maintenanceWorkOrderSelect")
    .selectOption(generated.work_order_id);
  await expect(page.locator(".task-plan")).toContainText("Snapshot check");
  await expect(page.locator(".task-plan")).toContainText(generated.plan_id);
  await expect(page.locator(".task-detail")).toHaveAttribute(
    "data-state",
    "Triaged",
  );
  await page
    .locator('.task-assignment [name="assignee_id"]')
    .selectOption({ label: "Test technician · technician" });
  await page
    .locator('.task-assignment [name="note"]')
    .fill("Assign generated preventive job");
  await page.locator('.task-assignment button[type="submit"]').click();
  await expect(page.locator(".task-detail")).toHaveAttribute(
    "data-state",
    "Assigned",
  );
  const employee = await (await browser.newContext()).newPage();
  employee.on("pageerror", (e) => errors.push(e.message));
  await employee.goto(
    `${url}/#maintenance?project_id=atrium-building&section=preventive`,
  );
  await login(employee, "employee");
  await expect(employee.locator("#maintenanceReportsPanel")).toBeVisible();
  await expect(employee.locator("#preventiveTab")).toBeHidden();
  assert.equal(
    (
      await employee.request.get(
        `${url}/api/maintenance/plans?project_id=atrium-building`,
      )
    ).status(),
    403,
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: plan create/double-submit protection, timezone independent of browser, edit, stale edit, pause/resume, reload/history, responsive light/dark UI, role restriction, scheduler status, injected-clock preventive issuance, snapshots and assignment.",
  );
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = once(server, "exit");
    server.kill("SIGINT");
    const timer = setTimeout(() => server.kill("SIGKILL"), 5000);
    await stopped;
    clearTimeout(timer);
  }
  await rm(tmp, { recursive: true, force: true });
}
