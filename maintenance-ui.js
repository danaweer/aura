/* Maintenance forms only; no scheduler, viewer state changes or telemetry. */
import { authState, authFetch, can } from "./auth-ui.js";
import {
  WorkOrderPanel,
  MyTasksView,
  taskStatus,
} from "./maintenance-tasks-ui.js";
const PROJECT = "atrium-building";
const $ = (id) => document.getElementById(id);
class PreventivePanel {
  constructor(api) {
    this.api = api;
    this.form = $("preventivePlanForm");
    this.generation = 0;
    this.current = null;
    $("planNew").onclick = () => {
      if (!this.busy) this.edit(null);
    };
    $("planSelect").onchange = () => {
      if (!this.busy) this.load($("planSelect").value);
    };
    $("planStatusAction").onclick = () => this.saveStatus();
    this.form.onsubmit = (event) => {
      event.preventDefault();
      this.save();
    };
  }
  open() {
    this.active = true;
    this.refresh();
  }
  close() {
    this.active = false;
    this.generation++;
  }
  message(text) {
    $("planMessage").textContent = text;
  }
  schedulerStatus(status) {
    const at = new Date().toLocaleString();
    $("planSchedulerStatus").textContent = status?.running
      ? status.last_error
        ? `Backend scheduler error (checked ${at}): ${status.last_error}. It will retry while the Python server runs.`
        : `Backend scheduler running (checked ${at}). Evaluates every ${status.interval_seconds}s, up to ${status.batch_size} occurrences per batch. Scheduling runs only while the Python server is running.${status.last_success_at ? ` Last successful tick: ${new Date(status.last_success_at).toLocaleString()}.` : " First evaluation pending."}`
      : `Backend scheduler ${status?.state || "status unavailable"} (checked ${at}). Scheduling requires a running Python server.`;
  }
  async refresh(selected = this.current?.plan_id) {
    if (this.busy) return;
    const generation = ++this.generation;
    this.message("Loading plans…");
    try {
      const data = await this.api(`plans?project_id=${PROJECT}`);
      if (!this.active || generation !== this.generation) return;
      $("planSelect").replaceChildren(
        new Option(
          data.plans.length ? "Select a saved plan…" : "No saved plans",
          "",
        ),
        ...data.plans.map(
          (plan) =>
            new Option(
              `${plan.task_name} · ${plan.status} · ${plan.recurrence}`,
              plan.plan_id,
            ),
        ),
      );
      this.schedulerStatus(data.scheduler);
      const chosen =
        data.plans.find((plan) => plan.plan_id === selected) || data.plans[0];
      if (chosen) await this.load(chosen.plan_id);
      else {
        this.edit(null);
        this.message("No saved plans.");
      }
    } catch (error) {
      if (this.active && generation === this.generation) {
        this.schedulerStatus(null);
        this.message(error.message);
      }
    }
  }
  async load(id) {
    if (!id) {
      this.edit(null);
      return;
    }
    const generation = ++this.generation;
    try {
      const data = await this.api(`plans/${id}?project_id=${PROJECT}`);
      if (!this.active || generation !== this.generation) return;
      this.schedulerStatus(data.scheduler);
      this.edit(data.plan);
      const history = $("planHistory");
      history.replaceChildren();
      for (const event of data.events) {
        const details = document.createElement("details"),
          summary = document.createElement("summary"),
          record = document.createElement("pre");
        summary.textContent = `${new Date(event.at).toLocaleString()} · ${event.actor} · ${event.action}`;
        record.textContent = JSON.stringify(
          { before: event.before, after: event.after },
          null,
          2,
        );
        record.style.whiteSpace = "pre-wrap";
        record.style.overflowWrap = "anywhere";
        details.append(summary, record);
        history.append(details);
      }
      this.message(
        `Plan ${data.plan.plan_id} loaded · version ${data.plan.version}.`,
      );
    } catch (error) {
      if (this.active && generation === this.generation) {
        this.schedulerStatus(null);
        this.message(error.message);
      }
    }
  }
  edit(plan) {
    this.current = plan;
    this.requestKey = null;
    this.form.reset();
    $("planSelect").value = plan?.plan_id || "";
    $("planFormTitle").textContent = plan ? "Edit plan" : "Create plan";
    $("planSave").textContent = plan ? "Save plan changes" : "Create plan";
    $("planHistory").replaceChildren();
    if (plan) {
      for (const name of [
        "task_name",
        "instructions",
        "recurrence",
        "schedule_timezone",
        "interval_source",
      ])
        this.form.elements[name].value = plan[name];
      this.form.elements.checklist.value = plan.checklist.join("\n");
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-CA", {
          timeZone: plan.schedule_timezone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        })
          .formatToParts(new Date(plan.first_due_at))
          .map((part) => [part.type, part.value]),
      );
      this.form.elements.first_due_local.value = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
    }
    $("planDetails").textContent = plan
      ? `${plan.plan_id} · ${plan.asset_id} · ${plan.status} · ${plan.recurrence}\nFirst due: ${new Date(plan.first_due_at).toLocaleString(undefined, { timeZone: plan.schedule_timezone })} (${plan.schedule_timezone})\nCreated ${new Date(plan.created_at).toLocaleString()} by ${plan.created_by}\nUpdated ${new Date(plan.updated_at).toLocaleString()} by ${plan.updated_by} · version ${plan.version}`
      : "No plan selected. All fields must be supplied by an authorized user.";
    $("planDetails").style.whiteSpace = "pre-wrap";
    $("planDetails").style.overflowWrap = "anywhere";
    $("planStatusAction").hidden = !plan;
    $("planStatusAction").textContent =
      plan?.status === "active" ? "Pause plan" : "Resume plan";
  }
  async mutation(path, body, success) {
    if (this.busy) return;
    this.busy = true;
    $("maintenancePreventivePanel")
      .querySelectorAll("button,select")
      .forEach((control) => (control.disabled = true));
    try {
      const result = await this.api(path, body);
      this.busy = false;
      if (!this.active) return;
      await this.refresh(result.plan.plan_id);
      this.message(success);
    } catch (error) {
      if (this.active)
        this.message(
          `${error.message}. Draft retained; refresh before retrying a stale edit.`,
        );
    } finally {
      this.busy = false;
      $("maintenancePreventivePanel")
        .querySelectorAll("button,select")
        .forEach((control) => (control.disabled = false));
    }
  }
  async save() {
    if (this.busy || !this.form.reportValidity()) return;
    const data = Object.fromEntries(new FormData(this.form));
    data.checklist = data.checklist
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    data.project_id = PROJECT;
    if (this.current) data.expected_version = this.current.version;
    else {
      this.requestKey ||= crypto.randomUUID();
      data.request_key = this.requestKey;
      data.asset_id = "AHU-L1-01";
    }
    await this.mutation(
      this.current ? `plans/${this.current.plan_id}` : "plans",
      data,
      "Plan saved.",
    );
  }
  async saveStatus() {
    if (!this.current || this.busy) return;
    const action = this.current.status === "active" ? "pause" : "resume";
    await this.mutation(
      `plans/${this.current.plan_id}/actions`,
      { project_id: PROJECT, expected_version: this.current.version, action },
      `Plan ${action === "pause" ? "paused" : "resumed"}.`,
    );
  }
}
export class MaintenancePanel {
  constructor() {
    this.root = $("maintenancePanel");
    this.reportForm = $("problemReportForm");
    this.triageForm = $("managerTriageForm");
    this.active = false;
    this.context = null;
    this.current = null;
    this.workOrders = [];
    this.requestKey = null;
    this.busy = false;
    this.generation = 0;
    this.taskPanel = new WorkOrderPanel(
      (asset) => this.locateAsset?.(asset),
      (order) => {
        this.workOrders = this.workOrders.map((w) =>
          w.work_order_id === order.work_order_id ? order : w,
        );
        this.tasks.updated(order);
        const option = [...$("maintenanceWorkOrderSelect").options].find(
          (option) => option.value === order.work_order_id,
        );
        if (option)
          option.textContent = `${order.work_order_id.slice(0, 8)} · ${order.asset_id} · ${order.action_type === "preventive" ? "Preventive" : "Corrective"} · ${taskStatus(order)} · ${order.priority} · ${order.title}`;
      },
    );
    this.tasks = new MyTasksView(this.taskPanel);
    this.plans = new PreventivePanel((path, body) => this.api(path, body));
    this.canManagePlans =
      can("triage_reports") && authState.user.projects.includes(PROJECT);
    $("preventiveTab").hidden = !this.canManagePlans;
    $("myTasksTab").hidden = authState.user.role !== "technician";
    $("maintenanceReportAction").onclick = () => {
      this.setTab("reports");
      this.reportForm.scrollIntoView({ block: "nearest" });
      this.reportForm.elements.symptom.focus({ preventScroll: true });
    };
    this.routeAssetId = null;
    this.reports = [];
    for (const button of this.root.querySelectorAll("[data-maintenance-tab]"))
      button.onclick = () => this.setTab(button.dataset.maintenanceTab);
    $("maintenanceWorkOrderSelect").onchange = () => {
      if (this.taskPanel.busy) {
        $("maintenanceWorkOrderSelect").value =
          this.taskPanel.order.work_order_id;
        return;
      }
      this.renderOrder();
    };
    $("maintenanceRefresh").onclick = () =>
      this.root.dataset.section === "preventive"
        ? this.plans.refresh()
        : this.root.dataset.section === "my-tasks"
          ? this.tasks.refresh()
          : this.refresh();
    this.draftKey = `aura-maintenance-report-draft:${authState.user.user_id}`;
    $("maintenanceCurrentIdentity").textContent =
      `${authState.user.name} · ${authState.user.role}`;
    this.reportForm.elements.reporter.value = authState.user.name;
    this.reportForm.elements.reporter.readOnly = true;
    $("maintenanceReportCard").hidden = !can("submit_reports");
    $("maintenanceReportSelect").onchange = () =>
      this.loadReport($("maintenanceReportSelect").value);
    $("maintenanceUseSelection").onclick = () => this.useSelection();
    $("maintenanceNewDraft").onclick = () => {
      if (this.busy) return;
      this.reportForm.reset();
      this.reportForm.elements.reporter.value = authState.user.name;
      this.requestKey = null;
      this.setObservedNow();
      try {
        sessionStorage.removeItem(this.draftKey);
      } catch {
        /* optional storage */
      }
      this.emergencyVisibility();
      this.message("New report draft ready.");
    };
    this.reportForm.onsubmit = (event) => {
      event.preventDefault();
      this.submit();
    };
    this.triageForm.onsubmit = (event) => {
      event.preventDefault();
      this.triage();
    };
    this.triageForm.elements.link_mode.onchange = () => this.reviewVisibility();
    this.reportForm.elements.potential_hazard.onchange = () =>
      this.emergencyVisibility();
    this.triageForm.elements.priority.onchange = () =>
      this.emergencyVisibility();
    // Retain a submission key and its exact draft after a lost response/reload.
    try {
      const saved = JSON.parse(sessionStorage.getItem(this.draftKey));
      if (saved?.request_key) {
        this.requestKey = saved.request_key;
        for (const [key, value] of Object.entries(saved)) {
          const input = this.reportForm.elements.namedItem(key);
          if (input && !["room_id", "reporter"].includes(key))
            input.type === "checkbox"
              ? (input.checked = value)
              : (input.value = value);
        }
        this.savedRoom = saved.room_id;
      }
    } catch {
      /* Storage can be unavailable; in-memory retry remains available. */
    }
    if (!this.reportForm.elements.observed_at.value) this.setObservedNow();
    window.addEventListener("online", () => {
      if (this.active) this.refresh();
    });
  }
  setObservedNow() {
    const now = new Date();
    this.reportForm.elements.observed_at.value = new Date(
      now.getTime() - now.getTimezoneOffset() * 60000,
    )
      .toISOString()
      .slice(0, 16);
  }
  setActive(active) {
    this.active = active;
    if (!active) {
      this.generation++;
      this.tasks.close();
      this.taskPanel.close();
      this.plans.close();
    }
    if (
      active &&
      !["my-tasks", "preventive"].includes(this.root.dataset.section)
    )
      this.refresh();
  }
  setContext(part) {
    this.context = part;
    const id = part?.equipmentId || part?.anchorAssetId || part?.assetId;
    $("maintenanceSelectionContext").textContent =
      id || part?.roomId || "Reports and corrective work";
    $("openAssetMaintenance").textContent = id
      ? `Open maintenance · ${id}`
      : "Open maintenance";
  }
  open(params = {}) {
    const project = params.project_id || PROJECT;
    const technician = authState.user.role === "technician";
    const supported = project === PROJECT || technician;
    this.root.hidden = !supported;
    $("maintenanceOverview").hidden = !supported;
    $("maintenanceReportAction").disabled = !supported;
    $("maintenanceReportAction").hidden = !can("submit_reports");
    $("maintenanceUsePilot").hidden = supported;
    this.routeAssetId = params.asset_id || null;
    this.pendingContext = params;
    $("maintenanceContext").textContent = technician
      ? "My Tasks · Only assigned work in your permitted projects. Completed repairs await independent verification."
      : !supported
        ? `Project ${project}: maintenance reporting is currently available in the Atrium building pilot.`
        : this.routeAssetId
          ? `Asset ${this.routeAssetId}${params.room_id ? ` · Room ${params.room_id}` : ""}. ${this.routeAssetId === "AHU-L1-01" ? "AHU corrective maintenance pilot." : "Corrective equipment reporting currently supports AHU-L1-01; you can submit an observation against this room with equipment unknown."}`
          : "Atrium building / 01 · Reports and corrective work orders. Equipment can be unknown when reporting by room.";
    this.setTab(
      params.section ||
        (authState.user.role === "technician" ? "my-tasks" : "reports"),
    );
    this.setActive(supported);
  }
  setTab(tab) {
    const future = {
      predictive: "Predictive maintenance",
      "asset-history": "Asset maintenance history",
    };
    if (tab === "preventive" && !this.canManagePlans) tab = "reports";
    if (tab === "my-tasks" && authState.user.role !== "technician")
      tab = "reports";
    if (
      ![
        "reports",
        "work-orders",
        "my-tasks",
        "preventive",
        ...Object.keys(future),
      ].includes(tab)
    )
      tab = "reports";
    this.tasks.close();
    this.taskPanel.close();
    this.plans.close();
    this.root.dataset.section = tab;
    for (const button of this.root.querySelectorAll("[data-maintenance-tab]"))
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.maintenanceTab === tab),
      );
    $("maintenanceReportsPanel").hidden = tab !== "reports";
    $("maintenanceWorkOrdersPanel").hidden = tab !== "work-orders";
    $("maintenanceMyTasksPanel").hidden = tab !== "my-tasks";
    $("maintenanceRefresh").textContent =
      tab === "my-tasks"
        ? "Refresh tasks"
        : tab === "work-orders"
          ? "Refresh work orders"
          : "Refresh reports";
    $("maintenanceOverview").hidden = ["my-tasks", "preventive"].includes(tab);
    $("maintenancePreventivePanel").hidden = tab !== "preventive";
    if (tab === "preventive") {
      $("maintenanceRefresh").textContent = "Refresh plans";
      this.plans.open();
    }
    $("maintenanceFuturePanel").hidden = !future[tab];
    $("maintenanceFutureTitle").textContent = future[tab] || "";
    if (tab === "my-tasks") this.tasks.refresh();
    if (tab === "work-orders") this.renderOrder();
    if (this.active && ["reports", "work-orders"].includes(tab)) this.refresh();
  }
  renderOrders() {
    const select = $("maintenanceWorkOrderSelect"),
      previous = select.value;
    const orders = this.workOrders.filter(
      (w) => !this.routeAssetId || w.asset_id === this.routeAssetId,
    );
    select.replaceChildren(
      new Option(
        orders.length
          ? "Select a work order…"
          : "No work orders returned for this asset / pilot",
        "",
      ),
      ...orders.map(
        (w) =>
          new Option(
            `${w.work_order_id.slice(0, 8)} · ${w.asset_id} · ${w.action_type === "preventive" ? "Preventive" : "Corrective"} · ${w.state} · ${w.priority} · ${w.title}`,
            w.work_order_id,
          ),
      ),
    );
    select.value = orders.some((w) => w.work_order_id === previous)
      ? previous
      : "";
    this.renderOrder();
  }
  renderOrder() {
    if (this.taskPanel.busy) return;
    if (this.root.dataset.section !== "work-orders") return;
    this.taskPanel.close();
    const order = this.workOrders.find(
      (w) => w.work_order_id === $("maintenanceWorkOrderSelect").value,
    );
    const detail = $("maintenanceWorkOrderDetail");
    detail.replaceChildren();
    if (!order) return;
    if (
      ["technician", "manager", "administrator"].includes(authState.user.role)
    ) {
      this.taskPanel.open(order, detail);
      return;
    }
    const reports = this.reports.filter(
      (r) => r.work_order_id === order.work_order_id,
    );
    for (const text of [
      `${order.work_order_id} · ${order.asset_id}`,
      order.title,
      `${order.state} · ${order.priority} · ${order.action_type} · ${order.origin}`,
      `Created ${new Date(order.created_at).toLocaleString()} · ${order.created_by}`,
      order.description,
      `Linked reports in the current report list: ${reports.length}`,
    ]) {
      const p = document.createElement("p");
      p.textContent = text;
      detail.append(p);
    }
    for (const report of reports) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `Open report ${report.report_id.slice(0, 8)} · ${report.symptom}`;
      button.onclick = () => {
        this.setTab("reports");
        $("maintenanceReportSelect").value = report.report_id;
        this.loadReport(report.report_id);
      };
      detail.append(button);
    }
  }
  message(text) {
    $("maintenanceMessage").textContent = text;
  }
  renderOverview(data) {
    const available = Boolean(data);
    $("maintenanceOverview").dataset.state = available
      ? "available"
      : "unavailable";
    const values = available
      ? {
          maintenanceMetricReports: data.reports.length,
          maintenanceMetricReview: data.reports.filter(
            (r) => r.status === "Submitted",
          ).length,
          maintenanceMetricOrders: data.work_orders.filter(
            (w) =>
              !["Completed", "Verified/Closed", "Cancelled"].includes(w.state),
          ).length,
          maintenanceMetricLinked: data.reports.filter((r) => r.work_order_id)
            .length,
        }
      : {};
    for (const id of [
      "maintenanceMetricReports",
      "maintenanceMetricReview",
      "maintenanceMetricOrders",
      "maintenanceMetricLinked",
    ])
      $(id).textContent = available ? String(values[id]) : "—";
    $("maintenanceReportCount").textContent = available
      ? String(data.reports.length)
      : "—";
  }
  renderRecentReports() {
    const list = $("maintenanceRecentReports");
    list.replaceChildren();
    if (!this.reports.length) {
      const empty = document.createElement("div");
      empty.className = "maintenance-empty-state";
      const title = document.createElement("strong"),
        description = document.createElement("p");
      title.textContent = "No reports yet";
      description.textContent =
        "Submitted observations will appear here for review.";
      empty.append(title, description);
      list.append(empty);
      return;
    }
    for (const report of this.reports.slice(0, 3)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "maintenance-report-preview";
      button.dataset.reportId = report.report_id;
      const top = document.createElement("span"),
        id = document.createElement("span"),
        status = document.createElement("span");
      top.className = "maintenance-preview-meta";
      id.textContent = report.report_id.slice(0, 8);
      status.textContent = report.status;
      status.className = "maintenance-preview-status";
      top.append(id, status);
      const symptom = document.createElement("strong"),
        context = document.createElement("span");
      symptom.textContent = report.symptom;
      context.className = "maintenance-preview-context";
      context.textContent = `${report.room_id} · ${report.priority || "Awaiting review"}`;
      button.append(top, symptom, context);
      button.onclick = () => {
        $("maintenanceReportSelect").value = report.report_id;
        this.loadReport(report.report_id);
      };
      list.append(button);
    }
    this.markRecentSelection($("maintenanceReportSelect").value);
  }
  markRecentSelection(id) {
    for (const button of $("maintenanceRecentReports").querySelectorAll(
      "[data-report-id]",
    ))
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.reportId === id),
      );
  }
  async api(path, body) {
    const response = await authFetch(`/api/maintenance/${path}`, {
      cache: "no-store",
      ...(body
        ? {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.error || "Maintenance request failed");
      error.status = response.status;
      throw error;
    }
    return result;
  }
  async refresh() {
    if (!this.active || this.busy) return;
    const generation = ++this.generation;
    this.message("Loading reports…");
    try {
      const data = await this.api(`overview?project_id=${PROJECT}`);
      if (generation !== this.generation || !this.active) return;
      const roomSelect = this.reportForm.elements.room_id,
        room = this.savedRoom || roomSelect.value;
      roomSelect.replaceChildren(
        new Option("Select a room…", ""),
        ...data.rooms.map(
          (r) => new Option(`${r.room_id} · ${r.name}`, r.room_id),
        ),
      );
      roomSelect.value = room;
      this.savedRoom = null;
      if (this.pendingContext) {
        const context = this.pendingContext;
        if (!this.requestKey) {
          if (context.room_id) roomSelect.value = context.room_id;
          else if (context.asset_id === "AHU-L1-01")
            roomSelect.value =
              data.assets.find((a) => a.asset_id === context.asset_id)
                ?.room_id || "";
          if (context.asset_id)
            this.reportForm.elements.asset_id.value =
              context.asset_id === "AHU-L1-01" ? context.asset_id : "";
        }
        this.pendingContext = null;
      }
      $("maintenanceEmergency").textContent = data.emergency_instruction;
      this.workOrders = data.work_orders;
      this.reports = data.reports;
      this.renderOverview(data);
      this.renderRecentReports();
      this.renderOrders();
      const select = $("maintenanceReportSelect"),
        selected = select.value;
      select.replaceChildren(
        new Option(
          data.reports.length ? "Select a report…" : "No reports yet",
          "",
        ),
        ...data.reports.map(
          (r) =>
            new Option(
              `${r.report_id.slice(0, 8)} · ${r.room_id} · ${r.status} · ${r.priority || "Untriaged"} · ${r.symptom}`,
              r.report_id,
            ),
        ),
      );
      select.value = data.reports.some((r) => r.report_id === selected)
        ? selected
        : "";
      this.message(`${data.reports.length} recent reports loaded.`);
      if (select.value) await this.loadReport(select.value);
      else {
        this.current = null;
        $("maintenanceReportDetail").replaceChildren();
        this.reviewVisibility();
      }
      this.emergencyVisibility();
    } catch (error) {
      if (generation === this.generation) {
        this.renderOverview(null);
        this.message(`Could not load maintenance: ${error.message}`);
      }
    }
  }
  async loadReport(id) {
    const generation = ++this.generation;
    this.current = null;
    this.reviewVisibility();
    if (!id) {
      $("maintenanceReportDetail").replaceChildren();
      return;
    }
    try {
      const data = await this.api(
        `reports/${encodeURIComponent(id)}?project_id=${PROJECT}`,
      );
      if (generation !== this.generation || !this.active) return;
      this.current = data.report;
      this.markRecentSelection(data.report.report_id);
      const r = data.report,
        detail = $("maintenanceReportDetail");
      detail.replaceChildren();
      for (const text of [
        `Report ${r.report_id} · ${r.status} · version ${r.version}`,
        `${r.reporter} · ${r.room_id} · observed ${new Date(r.observed_at).toLocaleString()}`,
        `Originally reported equipment: ${r.reported_asset_id || "Equipment unknown"}. Current mapping: ${r.asset_id || "Unmapped"}.`,
        `Symptom: ${r.symptom}`,
        `Impact: ${r.impact}`,
        r.description,
        r.potential_hazard
          ? "Reporter flagged a possible immediate hazard."
          : "",
        r.priority
          ? `Manager priority: ${r.priority}. Review: ${r.triage_reason}`
          : "Awaiting manager review.",
        data.work_order
          ? `Work order ${data.work_order.work_order_id} · ${data.work_order.asset_id} · ${data.work_order.state} · ${data.work_order.priority}`
          : "No work order linked.",
      ].filter(Boolean)) {
        const p = document.createElement("p");
        p.textContent = text;
        detail.append(p);
      }
      const history = document.createElement("details"),
        summary = document.createElement("summary"),
        list = document.createElement("ol");
      summary.textContent = "Report history";
      for (const event of data.events) {
        const li = document.createElement("li");
        li.textContent = `${new Date(event.at).toLocaleString()} · ${event.actor} · ${event.action} · ${event.reason}`;
        list.append(li);
      }
      history.append(summary, list);
      detail.append(history);
      this.triageForm.elements.asset_id.value = r.asset_id || "";
      this.triageForm.elements.priority.value = r.priority || "Normal";
      this.triageForm.elements.reason.value = "";
      this.triageForm.elements.link_mode.value = "review";
      this.triageForm.elements.work_order_id.replaceChildren(
        new Option("Select related work order…", ""),
        ...this.workOrders
          .filter(
            (w) =>
              !["Completed", "Verified/Closed", "Cancelled"].includes(w.state),
          )
          .map(
            (w) =>
              new Option(
                `${w.work_order_id.slice(0, 8)} · ${w.title} · ${w.priority}`,
                w.work_order_id,
              ),
          ),
      );
      this.reviewVisibility();
    } catch (error) {
      if (generation === this.generation) this.message(error.message);
    }
  }
  reviewVisibility() {
    this.triageForm.hidden =
      !this.current ||
      this.current.status === "Linked" ||
      !can("triage_reports");
    $("maintenanceExistingLabel").hidden =
      this.triageForm.elements.link_mode.value !== "existing";
    this.triageForm.elements.work_order_id.required =
      !this.triageForm.hidden && !$("maintenanceExistingLabel").hidden;
    this.emergencyVisibility();
  }
  emergencyVisibility() {
    $("maintenanceEmergency").hidden = !(
      this.reportForm.elements.potential_hazard.checked ||
      this.current?.potential_hazard ||
      this.current?.priority === "Emergency" ||
      (!this.triageForm.hidden &&
        this.triageForm.elements.priority.value === "Emergency")
    );
  }
  useSelection() {
    const part = this.context;
    if (!part?.roomId) {
      this.message("Select a room or the AHU in the building first.");
      return;
    }
    const select = this.reportForm.elements.room_id;
    if (![...select.options].some((o) => o.value === part.roomId)) {
      this.message("Selected object has no reportable room location.");
      return;
    }
    select.value = part.roomId;
    this.reportForm.elements.asset_id.value = [
      part.assetId,
      part.equipmentId,
    ].includes("AHU-L1-01")
      ? "AHU-L1-01"
      : "";
    this.message("Report location copied from the model selection.");
  }
  async submit() {
    if (this.busy || !this.reportForm.reportValidity()) return;
    const draft = Object.fromEntries(new FormData(this.reportForm));
    draft.potential_hazard = this.reportForm.elements.potential_hazard.checked;
    draft.asset_id = draft.asset_id || null;
    this.requestKey ||= crypto.randomUUID();
    draft.request_key = this.requestKey;
    try {
      sessionStorage.setItem(this.draftKey, JSON.stringify(draft));
    } catch {
      /* Retry key stays in memory. */
    }
    delete draft.reporter;
    const payload = {
      ...draft,
      project_id: PROJECT,
      observed_at: new Date(draft.observed_at).toISOString(),
    };
    this.busy = true;
    this.reportForm.querySelector('button[type="submit"]').disabled = true;
    try {
      const data = await this.api("reports", payload);
      this.requestKey = null;
      try {
        sessionStorage.removeItem(this.draftKey);
      } catch {
        /* optional storage */
      }
      this.reportForm.reset();
      this.reportForm.elements.reporter.value = authState.user.name;
      this.setObservedNow();
      this.busy = false;
      await this.refresh();
      $("maintenanceReportSelect").value = data.report.report_id;
      await this.loadReport(data.report.report_id);
      this.message(
        `Report ${data.report.report_id.slice(0, 8)} saved. Awaiting manager review.`,
      );
    } catch (error) {
      this.message(
        `${error.message}. Your report has not been cleared; retry retains its submission key.`,
      );
    } finally {
      this.busy = false;
      this.reportForm.querySelector('button[type="submit"]').disabled = false;
    }
  }
  async triage() {
    if (this.busy || !this.current || !this.triageForm.reportValidity()) return;
    const values = Object.fromEntries(new FormData(this.triageForm)),
      order = this.workOrders.find(
        (w) => w.work_order_id === values.work_order_id,
      );
    const payload = {
      project_id: PROJECT,
      expected_version: this.current.version,
      priority: values.priority,
      reason: values.reason,
      asset_id: values.asset_id || null,
      link_mode: values.link_mode,
    };
    if (values.link_mode === "existing") {
      payload.work_order_id = values.work_order_id;
      payload.expected_work_order_version = order?.version;
    }
    const id = this.current.report_id;
    this.busy = true;
    this.triageForm.querySelector('button[type="submit"]').disabled = true;
    try {
      await this.api(`reports/${encodeURIComponent(id)}/triage`, payload);
      this.busy = false;
      await this.refresh();
      this.message("Manager triage saved.");
    } catch (error) {
      this.message(
        error.status === 409
          ? `${error.message}. Refresh reports to review the latest version.`
          : error.message,
      );
    } finally {
      this.busy = false;
      this.triageForm.querySelector('button[type="submit"]').disabled = false;
    }
  }
}
