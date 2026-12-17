/**
 * Cora Tasks panel UI (#/tasks): Kanban board with drag & drop, filterable list,
 * multi-owner project management (configurable states, sharing, agentPicker),
 * full task detail sheet, and live bidirectional integration with Thread Plans.
 */

export const TASK_PRIORITY_META = [
  { value: 0, key: "none", label: "Nessuna", cls: "" },
  { value: 1, key: "urgent", label: "Urgente", cls: "p-urgent" },
  { value: 2, key: "high", label: "Alta", cls: "p-high" },
  { value: 3, key: "medium", label: "Media", cls: "p-medium" },
  { value: 4, key: "low", label: "Bassa", cls: "p-low" },
];

export const STATE_CATEGORY_LABELS = {
  backlog: "Backlog",
  unstarted: "Da fare",
  started: "In corso",
  review: "In revisione",
  completed: "Completato",
  canceled: "Annullato",
};

const RELATION_LABELS = {
  blocks: "Blocca",
  blocked_by: "Bloccato da",
  related: "Collegato a",
  duplicate_of: "Duplicato di",
  duplicated_by: "Duplicato da",
};

const PROJECT_COLORS = ["#264cd6", "#2e9d5a", "#c97a16", "#c8402c", "#7c3aed", "#0d9488", "#db2777", "#4a5270"];

export const TASK_DETAIL_SECTIONS = ["descrizione", "piani", "subtask", "relazioni", "commenti", "commit"];

export function resolveTaskDetailSection(rawSection) {
  const clean = String(rawSection || "").trim().toLowerCase();
  return TASK_DETAIL_SECTIONS.includes(clean) ? clean : TASK_DETAIL_SECTIONS[0];
}

/** Multilingual dictionary for Tasks strings in ES and DE (IT is source, EN lives in web/i18n.js). */
export const TASKS_EXTRA_I18N = {
  es: {
    "Tasks": "Tareas",
    "Bacheca": "Tablero",
    "Lista": "Lista",
    "Progetti": "Proyectos",
    "Kanban e drag & drop": "Kanban y arrastrar",
    "Tutti i task con filtri": "Todas las tareas con filtros",
    "Chiavi, stati, team e agenti": "Claves, estados, equipo y agentes",
    "Nuovo task": "Nueva tarea",
    "Nuovo progetto": "Nuevo proyecto",
    "Crea progetto": "Crear proyecto",
    "Crea task": "Crear tarea",
    "Salva": "Guardar",
    "Annulla": "Cancelar",
    "Modifica": "Editar",
    "Elimina": "Eliminar",
    "Mostra chiusi": "Mostrar cerrados",
    "Scorri la bacheca orizzontalmente": "Desplazar el tablero horizontalmente",
    "Tutti i progetti": "Todos los proyectos",
    "Tutti gli stati": "Todos los estados",
    "Tutte le priorità": "Todas las prioridades",
    "Tutti gli assegnatari": "Todos los asignados",
    "Non assegnato": "Sin asignar",
    "Cerca per chiave, titolo o label…": "Buscar por clave, título o etiqueta…",
    "Nessuna": "Ninguna",
    "Urgente": "Urgente",
    "Alta": "Alta",
    "Media": "Media",
    "Bassa": "Baja",
    "Descrizione": "Descripción",
    "Testo e specifiche": "Texto y detalles",
    "Nessuna descrizione": "Sin descripción",
    "Nessuno": "Ninguno",
    "Piani collegati": "Planes vinculados",
    "1 piano": "1 plan",
    "{count} piani": "{count} planes",
    "Sub-task": "Subtareas",
    "Relazioni": "Relaciones",
    "1 relazione": "1 relación",
    "{count} relazioni": "{count} relaciones",
    "Commenti": "Comentarios",
    "1 commento": "1 comentario",
    "{count} commenti": "{count} comentarios",
    "{count} commit": "{count} commits",
    "Thread collegato": "Hilo vinculado",
    "Cartelle Artefatti": "Carpetas de Artefactos",
    "Apri thread Cora": "Abrir hilo Cora",
    "Apri nel thread": "Abrir en el hilo",
    "Collega": "Vincular",
    "Scollega": "Desvincular",
    "Commenta": "Comentar",
    "Stati Kanban": "Estados Kanban",
    "Accesso team": "Acceso del equipo",
    "Agenti abilitati": "Agentes habilitados",
    "Cronologia commit": "Historial de commits",
    "Commit": "Commits",
    "Commit del progetto": "Commits del proyecto",
    "Nessun commit registrato.": "Aún no hay commits registrados.",
    "Carica tutti": "Cargar todos",
    "Filtra per chiave task (es. CORA-1)…": "Filtrar por clave de tarea (p. ej. CORA-1)…",
    "ID commit copiato": "ID de commit copiado",
    "Chiudi": "Cerrar",
    "Agente": "Agente",
    "Crea il tuo primo progetto": "Crea tu primer proyecto",
    "Bacheca Kanban, issue, Piani collegati e cronologia commit partono da qui.": "Tablero Kanban, tareas, Planes vinculados e historial de commits empiezan aquí.",
    "Imposta nome, chiave e colore; stati Kanban e permessi hanno già valori pronti.": "Define nombre, clave y color; los estados Kanban y permisos ya vienen listos.",
    "Modifica dettagli, stati Kanban, accesso team e agenti.": "Edita detalles, estados Kanban, acceso del equipo y agentes.",
    "Prefisso issue (es. CORA-1).": "Prefijo de tareas (p. ej. CORA-1).",
    "Obiettivo e ambito del progetto (opzionale)": "Objetivo y alcance del proyecto (opcional)",
    "Personalizza": "Personalizar",
    "Configura": "Configurar",
    "Accesso team e agenti": "Acceso de equipo y agentes",
    "Solo io": "Solo yo",
    "Team in sola lettura": "Equipo solo lectura",
    "Team in lettura e scrittura": "Equipo lectura y escritura",
    "Tutti gli agenti": "Todos los agentes",
    "Nessun agente": "Ningún agente",
    "{count} agenti": "{count} agentes",
    "1 agente": "1 agente",
    "Aggiungi un task alla bacheca con stato, priorità e assegnatario.": "Añade una tarea al tablero con estado, prioridad y asignado.",
    "Nessun progetto ancora creato. Creane uno per iniziare con bacheca Kanban, issue e Piani collegati.": "Aún no hay proyectos. Crea uno para empezar con tablero Kanban, tareas y Planes vinculados.",
    "Crea il primo progetto per vedere e filtrare qui tutti i tuoi task.": "Crea tu primer proyecto para ver y filtrar aquí todas tus tareas.",
  },
  de: {
    "Tasks": "Aufgaben",
    "Bacheca": "Board",
    "Lista": "Liste",
    "Progetti": "Projekte",
    "Kanban e drag & drop": "Kanban & Drag & Drop",
    "Tutti i task con filtri": "Alle Aufgaben mit Filtern",
    "Chiavi, stati, team e agenti": "Kürzel, Status, Team & Agenten",
    "Nuovo task": "Neue Aufgabe",
    "Nuovo progetto": "Neues Projekt",
    "Crea progetto": "Projekt erstellen",
    "Crea task": "Aufgabe erstellen",
    "Salva": "Speichern",
    "Annulla": "Abbrechen",
    "Modifica": "Bearbeiten",
    "Elimina": "Löschen",
    "Mostra chiusi": "Geschlossene anzeigen",
    "Scorri la bacheca orizzontalmente": "Board horizontal scrollen",
    "Tutti i progetti": "Alle Projekte",
    "Tutti gli stati": "Alle Status",
    "Tutte le priorità": "Alle Prioritäten",
    "Tutti gli assegnatari": "Alle Zuständigen",
    "Non assegnato": "Nicht zugewiesen",
    "Cerca per chiave, titolo o label…": "Nach Schlüssel, Titel oder Label suchen…",
    "Nessuna": "Keine",
    "Urgente": "Dringend",
    "Alta": "Hoch",
    "Media": "Mittel",
    "Bassa": "Niedrig",
    "Descrizione": "Beschreibung",
    "Testo e specifiche": "Text und Details",
    "Nessuna descrizione": "Keine Beschreibung",
    "Nessuno": "Keine",
    "Piani collegati": "Verknüpfte Pläne",
    "1 piano": "1 Plan",
    "{count} piani": "{count} Pläne",
    "Sub-task": "Unteraufgaben",
    "Relazioni": "Beziehungen",
    "1 relazione": "1 Beziehung",
    "{count} relazioni": "{count} Beziehungen",
    "Commenti": "Kommentare",
    "1 commento": "1 Kommentar",
    "{count} commenti": "{count} Kommentare",
    "{count} commit": "{count} Commits",
    "Thread collegato": "Verknüpfter Thread",
    "Cartelle Artefatti": "Artefakt-Ordner",
    "Apri thread Cora": "Cora-Thread öffnen",
    "Apri nel thread": "Im Thread öffnen",
    "Collega": "Verknüpfen",
    "Scollega": "Trennen",
    "Commenta": "Kommentieren",
    "Stati Kanban": "Kanban-Status",
    "Accesso team": "Team-Zugriff",
    "Agenti abilitati": "Freigegebene Agenten",
    "Cronologia commit": "Commit-Verlauf",
    "Commit": "Commits",
    "Commit del progetto": "Projekt-Commits",
    "Nessun commit registrato.": "Noch keine Commits aufgezeichnet.",
    "Carica tutti": "Alle laden",
    "Filtra per chiave task (es. CORA-1)…": "Nach Aufgabenschlüssel filtern (z. B. CORA-1)…",
    "ID commit copiato": "Commit-ID kopiert",
    "Chiudi": "Schließen",
    "Agente": "Agent",
    "Crea il tuo primo progetto": "Erstes Projekt erstellen",
    "Bacheca Kanban, issue, Piani collegati e cronologia commit partono da qui.": "Kanban-Board, Aufgaben, verknüpfte Pläne und Commit-Verlauf starten hier.",
    "Imposta nome, chiave e colore; stati Kanban e permessi hanno già valori pronti.": "Name, Schlüssel und Farbe festlegen; Kanban-Status und Rechte sind bereits vorkonfiguriert.",
    "Modifica dettagli, stati Kanban, accesso team e agenti.": "Details, Kanban-Status, Team-Zugriff und Agenten bearbeiten.",
    "Prefisso issue (es. CORA-1).": "Aufgaben-Präfix (z. B. CORA-1).",
    "Obiettivo e ambito del progetto (opzionale)": "Projektziel und Umfang (optional)",
    "Personalizza": "Anpassen",
    "Configura": "Konfigurieren",
    "Accesso team e agenti": "Team- & Agentenzugriff",
    "Solo io": "Nur ich",
    "Team in sola lettura": "Team nur Lesen",
    "Team in lettura e scrittura": "Team Lesen & Schreiben",
    "Tutti gli agenti": "Alle Agenten",
    "Nessun agente": "Keine Agenten",
    "{count} agenti": "{count} Agenten",
    "1 agente": "1 Agent",
    "Aggiungi un task alla bacheca con stato, priorità e assegnatario.": "Aufgabe mit Status, Priorität und Zuständigem zum Board hinzufügen.",
    "Nessun progetto ancora creato. Creane uno per iniziare con bacheca Kanban, issue e Piani collegati.": "Noch keine Projekte. Erstelle eines für Kanban-Board, Aufgaben und verknüpfte Pläne.",
    "Crea il primo progetto per vedere e filtrare qui tutti i tuoi task.": "Erstelle dein erstes Projekt, um hier alle Aufgaben zu sehen und zu filtern.",
  },
};

const COMMIT_FIELD_LABELS = {
  state: "Stato",
  priority: "Priorità",
  assignee: "Assegnatario",
  title: "Titolo",
  description: "Descrizione",
  labels: "Label",
  dueDate: "Scadenza",
  parent: "Padre",
  thread: "Thread",
  artifactFolders: "Artefatti",
  comment: "Commento",
  relation: "Relazione",
  plan: "Piano",
  position: "Ordine",
  name: "Nome",
  color: "Colore",
  defaultAccess: "Accesso",
  agents: "Agenti",
  archived: "Archiviato",
  states: "Stati",
  members: "Membri",
  key: "Chiave",
  tasksDeleted: "Task eliminati",
};

function commitTone(action) {
  if (!action) return "";
  if (action.endsWith(".deleted") || action === "plan.blocked") return "danger";
  if (action === "task.moved" || action === "plan.started" || action === "plan.completed") return "ok";
  if (action.endsWith(".created")) return "accent";
  return "";
}

function fmtCommitVal(value) {
  if (value === null || value === undefined || value === "") return "—";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "—";
  if (typeof value === "boolean") return value ? "sì" : "no";
  return String(value);
}

function commitLogEl(ui, commits, { showTaskKey = false } = {}) {
  const { h, raw, tr, fmtTime, toast, empty } = ui;
  if (!commits?.length) return empty("commit", "Nessun commit registrato.");
  return h("ol", { class: "task-commit-log" },
    commits.map((c) => {
      const sha = String(c.id || "").slice(0, 11);
      const tone = commitTone(c.action);
      const diffs = (Array.isArray(c.changes) ? c.changes : []).filter((ch) => ch && ch.field);
      return h("li", { class: "task-commit-row" },
        h("span", { class: `task-commit-dot ${tone}`, "aria-hidden": "true" }),
        h("div", { class: "task-commit-body" },
          h("div", { class: "task-commit-head" },
            h("button", {
              type: "button",
              class: "task-commit-sha mono",
              title: c.id,
              onclick: () => navigator.clipboard?.writeText(c.id).then(() => toast(tr("ID commit copiato"))).catch(() => {}),
            }, raw(sha)),
            showTaskKey && c.taskKey ? (c.action === "task.deleted"
              ? h("span", { class: "task-commit-key deleted mono" }, raw(c.taskKey))
              : h("a", { class: "task-commit-key mono", href: `#/tasks/t/${encodeURIComponent(c.taskKey)}` }, raw(c.taskKey))) : null,
            h("strong", { class: "task-commit-actor" }, raw(c.actor?.name || c.actor?.kind || "Cora")),
            c.actor?.kind === "agent" ? h("span", { class: "task-commit-kind" }, tr("Agente")) : null,
            h("span", { class: "task-commit-time mono muted" }, raw(fmtTime(c.createdAt, true)))),
          h("div", { class: "task-commit-msg" }, raw(c.message || c.action)),
          diffs.length ? h("div", { class: "task-commit-diffs" },
            diffs.slice(0, 6).map((ch) => {
              const label = tr(COMMIT_FIELD_LABELS[ch.field] || ch.field);
              const fromText = fmtCommitVal(ch.from);
              const toText = fmtCommitVal(ch.to);
              return h("span", { class: "task-commit-diff" },
                h("span", { class: "task-commit-field" }, raw(`${label}:`)),
                fromText !== "—" ? h("span", { class: "task-commit-from" }, raw(fromText)) : null,
                fromText !== "—" && toText !== "—" ? h("span", { class: "task-commit-arrow", "aria-hidden": "true" }, raw("→")) : null,
                h("span", { class: "task-commit-to" }, raw(toText)));
            })) : null));
    }));
}

function priorityInfo(value) {
  return TASK_PRIORITY_META[Number(value) || 0] || TASK_PRIORITY_META[0];
}

function isOverdue(task) {
  if (!task?.dueDate) return false;
  if (["completed", "canceled"].includes(task.state?.category)) return false;
  const today = new Date().toISOString().slice(0, 10);
  return task.dueDate < today;
}

function assigneeAvatar(ui, assignee) {
  const { h, avatar, userMark, agents } = ui;
  if (!assignee) return null;
  if (assignee.kind === "agent") {
    const full = (agents() || []).find((a) => a.id === assignee.id) || assignee;
    return avatar(full, "xs");
  }
  return userMark(assignee, "xs");
}

function planStatusMeta(plan) {
  if (plan.waitingOn?.length) return ["In attesa", "warn"];
  if (plan.status === "active") return ["In corso", "live"];
  if (plan.status === "blocked") return ["Bloccato", "warn"];
  if (plan.status === "completed") return ["Completato", "ok"];
  return ["Chiuso", "muted"];
}

function planStripEl(ui, plan, { compact = true } = {}) {
  const { h, avatar, agents, threadPlanLink, tr, raw } = ui;
  const [label, tone] = planStatusMeta(plan);
  const pct = plan.total > 0 ? Math.round((plan.done / plan.total) * 100) : 0;
  const agent = (agents() || []).find((a) => a.id === plan.agentId) || { id: plan.agentId, name: plan.agentName, color: plan.color };
  const href = threadPlanLink(plan.channelId, "piani", plan.id);
  return h("a", {
    class: `task-plan-strip tone-${tone}${compact ? " compact" : ""}`,
    href,
    title: `${plan.name} · ${plan.agentName} (${plan.done}/${plan.total} · ${tr(label)})`,
    onclick: (e) => e.stopPropagation(),
  },
    h("span", { class: `task-plan-led tone-${tone}`, "aria-hidden": "true" }),
    avatar(agent, "xs"),
    h("span", { class: "task-plan-name" }, raw(plan.name)),
    h("span", { class: "task-plan-count mono" }, raw(`${plan.done}/${plan.total}`)),
    h("span", { class: "task-plan-bar", "aria-hidden": "true" },
      h("i", { vars: { "--pct": `${pct}%` } })));
}

function taskCardEl(ui, task, { canWrite, onMove }) {
  const { h, icon, raw, tr } = ui;
  const prio = priorityInfo(task.priority);
  const overdue = isOverdue(task);
  const metaItems = [];
  if (task.labels?.length) {
    for (const label of task.labels.slice(0, 3)) {
      metaItems.push(h("span", { class: "task-label-chip" }, raw(label)));
    }
    if (task.labels.length > 3) metaItems.push(h("span", { class: "task-label-chip more" }, raw(`+${task.labels.length - 3}`)));
  }
  if (task.dueDate) {
    metaItems.push(h("span", { class: `task-meta-pill mono${overdue ? " overdue" : ""}`, title: tr("Scadenza") }, raw(task.dueDate)));
  }
  if (task.subtaskCount > 0) {
    metaItems.push(h("span", { class: "task-meta-pill mono", title: tr("Sub-task") }, icon("check"), raw(`${task.subtaskDoneCount}/${task.subtaskCount}`)));
  }
  if (task.commentCount > 0) {
    metaItems.push(h("span", { class: "task-meta-pill mono", title: tr("Commenti") }, icon("chat"), raw(String(task.commentCount))));
  }
  if (task.threadId) {
    metaItems.push(h("span", { class: "task-meta-pill", title: tr("Thread collegato") }, icon("hash")));
  }

  const card = h("article", {
    class: "task-card",
    "data-task-id": task.id,
    "data-task-key": task.key,
    "data-state-id": task.stateId,
    draggable: canWrite ? "true" : "false",
    tabindex: "0",
    role: "button",
    "aria-label": `${task.key} ${task.title}`,
    onclick: (event) => {
      if (event.target.closest("a, button, select, input")) return;
      location.hash = `#/tasks/t/${encodeURIComponent(task.key)}`;
    },
    onkeydown: (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        location.hash = `#/tasks/t/${encodeURIComponent(task.key)}`;
      }
    },
  },
    h("div", { class: "task-card-top" },
      h("span", { class: "task-key mono" }, raw(task.key)),
      prio.value > 0 ? h("span", { class: `task-prio ${prio.cls}` }, tr(prio.label)) : null,
      task.assignee ? h("span", { class: "task-card-assignee", title: task.assignee.name }, assigneeAvatar(ui, task.assignee)) : null),
    h("div", { class: "task-card-title" }, raw(task.title)),
    metaItems.length ? h("div", { class: "task-card-meta" }, metaItems) : null,
    task.plans?.length ? h("div", { class: "task-card-plans" }, task.plans.slice(0, 2).map((plan) => planStripEl(ui, plan))) : null);

  if (canWrite) {
    card.addEventListener("dragstart", (event) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/cora-task", JSON.stringify({ id: task.id, key: task.key, stateId: task.stateId }));
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => {
      card.classList.remove("dragging");
      document.querySelectorAll(".task-col.drag-over, .task-card.drop-before").forEach((el) => el.classList.remove("drag-over", "drop-before"));
    });
    card.addEventListener("dragover", (event) => {
      if (!event.dataTransfer.types.includes("text/cora-task")) return;
      event.preventDefault();
      event.stopPropagation();
      card.classList.add("drop-before");
    });
    card.addEventListener("dragleave", () => card.classList.remove("drop-before"));
    card.addEventListener("drop", (event) => {
      const payload = event.dataTransfer.getData("text/cora-task");
      if (!payload) return;
      event.preventDefault();
      event.stopPropagation();
      card.classList.remove("drop-before");
      try {
        const dragged = JSON.parse(payload);
        if (dragged.id && dragged.id !== task.id) {
          onMove(dragged.id, task.stateId, { beforeTaskId: task.id });
        }
      } catch {}
    });
  }
  return card;
}

function suggestProjectKey(name) {
  const clean = String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
  const words = clean.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!words.length) return "";
  if (words.length === 1) return words[0].slice(0, words[0].length <= 5 ? words[0].length : 4).toUpperCase();
  if (words[0].length >= 2 && words[0].length <= 4) return words[0].toUpperCase();
  const initials = words.map((w) => w[0]).join("").slice(0, 6).toUpperCase();
  return initials.length >= 2 ? initials : words[0].slice(0, 4).toUpperCase();
}

function quickTaskForm(ui, { projects, people, agents, defaultProjectId = "", defaultStateId = "", onCreated, onCancel }) {
  const { h, btn, icon, field, api, toast, tr, raw } = ui;
  const writable = projects.filter((p) => p.canWrite && !p.archived);
  const projectSel = h("select", { name: "projectId", required: true });
  for (const p of writable) {
    projectSel.append(h("option", { value: p.id, selected: p.id === defaultProjectId ? "selected" : null }, raw(`${p.key} · ${p.name}`)));
  }
  const stateSel = h("select", { name: "stateId" });
  const fillStates = (projId, pickState = "") => {
    const proj = writable.find((p) => p.id === projId) || writable[0];
    stateSel.replaceChildren();
    if (!proj) return;
    const def = pickState || proj.states.find((s) => s.category === "unstarted")?.id || proj.states[0]?.id || "";
    for (const st of proj.states) {
      stateSel.append(h("option", { value: st.id, selected: st.id === def ? "selected" : null }, raw(st.name)));
    }
  };
  fillStates(projectSel.value, defaultStateId);
  projectSel.onchange = () => fillStates(projectSel.value);

  const prioSel = h("select", { name: "priority" },
    TASK_PRIORITY_META.map((p) => h("option", { value: String(p.value) }, tr(p.label))));

  const assigneeSel = h("select", { name: "assignee" },
    h("option", { value: "" }, tr("Non assegnato")),
    people.length ? h("optgroup", { label: tr("Persone") },
      people.map((person) => h("option", { value: `user:${person.id}` }, raw(person.name || person.email)))) : null,
    agents.length ? h("optgroup", { label: tr("Agenti") },
      agents.map((ag) => h("option", { value: `agent:${ag.id}` }, raw(ag.name)))) : null);

  const titleInput = h("input", { type: "text", name: "title", required: true, maxlength: 200, placeholder: tr("Es. Gestione drag & drop Kanban") });
  const descInput = h("textarea", { name: "description", rows: 2, class: "task-compact-textarea", placeholder: tr("Descrizione in Markdown (opzionale)") });
  const labelsInput = h("input", { type: "text", name: "labels", placeholder: tr("bug, ui, backend") });
  const dueInput = h("input", { name: "dueDate", type: "date" });
  const errBox = h("p", { class: "err-text", role: "alert", hidden: true });
  const submitBtn = btn("Crea task", { icon: "check", cls: "primary", type: "submit" });
  let saving = false;

  const form = h("form", {
    class: "panel task-composer",
    onsubmit: async (event) => {
      event.preventDefault();
      if (saving) return;
      errBox.hidden = true;
      saving = submitBtn.disabled = true;
      try {
        const assigneeVal = assigneeSel.value;
        const [assigneeKind = "", assigneeId = ""] = assigneeVal ? assigneeVal.split(":", 2) : [];
        const created = await api("/api/tasks", {
          method: "POST",
          body: {
            projectId: projectSel.value,
            stateId: stateSel.value,
            title: titleInput.value,
            description: descInput.value,
            priority: Number(prioSel.value) || 0,
            assigneeKind,
            assigneeId,
            labels: labelsInput.value.split(",").map((s) => s.trim()).filter(Boolean),
            dueDate: dueInput.value || "",
          },
        });
        toast(tr("Task {key} creato", { key: created.key }));
        onCreated(created);
      } catch (error) {
        errBox.textContent = tr(error.message);
        errBox.hidden = false;
      } finally {
        saving = submitBtn.disabled = false;
      }
    },
  },
    h("header", { class: "panel-head" },
      h("span", { class: "panel-ico" }, icon("plus")),
      h("div", { class: "panel-title" },
        h("h2", {}, "Nuovo task"),
        h("p", {}, "Aggiungi un task alla bacheca con stato, priorità e assegnatario.")),
      h("div", { class: "panel-actions" },
        btn("", { icon: "close", cls: "sm ghost only-icon", title: "Chiudi", onclick: onCancel }))),
    h("div", { class: "panel-body task-editor-body" },
      field("Titolo", titleInput),
      field("Descrizione", descInput),
      h("div", { class: "task-composer-grid" },
        field("Progetto", projectSel),
        field("Stato", stateSel),
        field("Priorità", prioSel),
        field("Assegnatario", assigneeSel),
        field("Label", labelsInput),
        field("Scadenza", dueInput)),
      errBox),
    h("footer", { class: "task-editor-foot" },
      btn("Annulla", { cls: "ghost", onclick: onCancel }),
      submitBtn));

  form.setPreset = (projId, stId) => {
    if (projId && writable.some((p) => p.id === projId)) {
      projectSel.value = projId;
      fillStates(projId, stId);
    } else if (stId) {
      fillStates(projectSel.value, stId);
    }
    titleInput.focus();
  };
  return form;
}

function projectEditorPane(ui, { project = null, onboarding = false, people, agents, onSaved, onDeleted, onCancel }) {
  const { h, btn, icon, field, api, toast, agentPicker, userMark, tr, raw } = ui;
  const isNew = !project;
  let keyTouched = !isNew;
  let selectedColor = project?.color || PROJECT_COLORS[0];

  const nameInput = h("input", {
    type: "text",
    name: "name",
    required: true,
    maxlength: 80,
    value: project?.name || "",
    placeholder: tr("Es. Cora Server"),
  });
  const keyInput = h("input", {
    type: "text",
    name: "key",
    required: true,
    maxlength: 10,
    value: project?.key || "",
    disabled: !isNew,
    placeholder: "CORA",
    class: "mono",
    autocomplete: "off",
    spellcheck: "false",
  });
  const descInput = h("textarea", {
    name: "description",
    rows: 2,
    class: "task-compact-textarea",
    placeholder: tr("Obiettivo e ambito del progetto (opzionale)"),
  }, raw(project?.description || ""));

  const previewDot = h("span", { class: "task-state-dot", vars: { "--dot": selectedColor } });
  const previewKey = h("span", { class: "mono" }, raw((project?.key || "CORA").toUpperCase()));
  const previewChip = h("span", { class: "task-project-preview", title: tr("Prefisso issue (es. CORA-1).") }, previewDot, previewKey);

  const syncPreview = () => {
    const cleanKey = (keyInput.value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || "CORA";
    previewKey.textContent = cleanKey;
    previewDot.style.setProperty("--dot", selectedColor);
  };

  if (isNew) {
    nameInput.addEventListener("input", () => {
      if (!keyTouched) {
        keyInput.value = suggestProjectKey(nameInput.value);
      }
      syncPreview();
    });
    keyInput.addEventListener("input", () => {
      const cleaned = keyInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10);
      if (keyInput.value !== cleaned) keyInput.value = cleaned;
      keyTouched = cleaned.length > 0;
      syncPreview();
    });
  }

  const colorSwatches = h("div", { class: "task-color-swatches", role: "radiogroup", "aria-label": tr("Colore progetto") });
  const drawSwatches = () => {
    colorSwatches.replaceChildren(...PROJECT_COLORS.map((hex) => h("button", {
      type: "button",
      class: `task-color-swatch${hex.toLowerCase() === selectedColor.toLowerCase() ? " on" : ""}`,
      vars: { "--sw": hex },
      title: hex,
      "aria-checked": String(hex.toLowerCase() === selectedColor.toLowerCase()),
      role: "radio",
      onclick: () => { selectedColor = hex; drawSwatches(); syncPreview(); },
    })));
  };
  drawSwatches();

  const defaultAccessSel = h("select", { name: "defaultAccess" },
    h("option", { value: "none", selected: (project?.defaultAccess || "none") === "none" ? "selected" : null }, tr("Solo io e i membri scelti")),
    h("option", { value: "read", selected: project?.defaultAccess === "read" ? "selected" : null }, tr("Tutto il team in sola lettura")),
    h("option", { value: "write", selected: project?.defaultAccess === "write" ? "selected" : null }, tr("Tutto il team in lettura e scrittura")));

  const accessSummaryEl = h("span", { class: "task-disclosure-meta" });
  const updateAccessSummary = () => {
    const teamLabel = defaultAccessSel.value === "write"
      ? tr("Team in lettura e scrittura")
      : defaultAccessSel.value === "read"
        ? tr("Team in sola lettura")
        : tr("Solo io");
    const picked = picker ? picker.value() : (project ? (project.agents || []) : ["*"]);
    const agentLabel = picked.includes("*")
      ? tr("Tutti gli agenti")
      : picked.length === 0
        ? tr("Nessun agente")
        : picked.length === 1
          ? tr("1 agente")
          : tr("{count} agenti", { count: picked.length });
    accessSummaryEl.textContent = `${teamLabel} · ${agentLabel}`;
  };

  const picker = agentPicker({
    agents,
    selected: project ? (project.agents || []) : ["*"],
    multiple: true,
    allowAll: true,
    label: "Agenti abilitati",
    scopeLabel: "Accesso agenti",
    scopeHint: "Gli agenti selezionati possono leggere, creare, aggiornare e collegare Piani a questo progetto.",
    onChange: () => updateAccessSummary(),
  });
  defaultAccessSel.addEventListener("change", updateAccessSummary);
  updateAccessSummary();

  // Member overrides
  const memberRoles = new Map((project?.members || []).map((m) => [m.userId, m.role]));
  const otherPeople = people.filter((p) => p.id !== (project?.ownerId || ui.currentUser?.id));
  const membersList = otherPeople.length
    ? h("div", { class: "artifact-team-access" },
      otherPeople.map((person) => {
        const currentRole = memberRoles.get(person.id) || "inherit";
        const sel = h("select", {
          "aria-label": `${person.name || person.email}`,
          onchange: () => {
            if (sel.value === "inherit") memberRoles.delete(person.id);
            else memberRoles.set(person.id, sel.value);
          },
        },
          h("option", { value: "inherit", selected: currentRole === "inherit" ? "selected" : null }, tr("Eredita predefinito")),
          h("option", { value: "none", selected: currentRole === "none" ? "selected" : null }, tr("Nessun accesso")),
          h("option", { value: "read", selected: currentRole === "read" ? "selected" : null }, tr("Sola lettura")),
          h("option", { value: "write", selected: currentRole === "write" ? "selected" : null }, tr("Lettura e scrittura")),
          h("option", { value: "admin", selected: currentRole === "admin" ? "selected" : null }, tr("Amministratore")));
        return h("div", { class: "artifact-team-row" },
          userMark(person, "sm"),
          h("span", { class: "grow" }, h("b", {}, raw(person.name || person.email)), person.email ? h("small", {}, raw(person.email)) : null),
          sel);
      }))
    : h("p", { class: "muted task-editor-note" }, "Nessun altro membro del pannello da aggiungere.");

  // Configurable Kanban states
  let statesDraft = (project?.states || [
    { name: "Backlog", category: "backlog", color: "#858aa0" },
    { name: "Todo", category: "unstarted", color: "#4a5270" },
    { name: "In Progress", category: "started", color: "#264cd6" },
    { name: "In Review", category: "review", color: "#c97a16" },
    { name: "Done", category: "completed", color: "#2e9d5a" },
    { name: "Canceled", category: "canceled", color: "#c8402c" },
  ]).map((s) => ({ ...s }));

  const statesCountEl = h("span", { class: "task-disclosure-count mono" });
  const statesPreviewStrip = h("div", { class: "task-state-preview-strip" });
  const renderStatesPreview = () => {
    statesCountEl.textContent = String(statesDraft.length);
    statesPreviewStrip.replaceChildren(...statesDraft.map((st) => h("span", { class: "task-state-preview-item" },
      h("span", { class: "task-state-dot", vars: { "--dot": st.color || "#4a5270" } }),
      raw(st.name || "—"))));
  };

  const statesWrap = h("div", { class: "task-states-editor stack-xs" });
  const renderStates = () => {
    renderStatesPreview();
    statesWrap.replaceChildren(
      ...statesDraft.map((st, idx) => {
        const nameEl = h("input", {
          type: "text",
          value: st.name,
          maxlength: 40,
          "aria-label": tr("Nome stato"),
          oninput: () => { st.name = nameEl.value; renderStatesPreview(); },
        });
        const catEl = h("select", { "aria-label": tr("Categoria"), onchange: () => { st.category = catEl.value; } },
          Object.entries(STATE_CATEGORY_LABELS).map(([cat, lbl]) => h("option", { value: cat, selected: st.category === cat ? "selected" : null }, tr(lbl))));
        const colorEl = h("input", {
          type: "color",
          value: st.color || "#4a5270",
          "aria-label": tr("Colore"),
          oninput: () => { st.color = colorEl.value; renderStatesPreview(); },
        });
        return h("div", { class: "task-state-edit-row" },
          colorEl,
          nameEl,
          catEl,
          h("span", { class: "task-state-edit-btns" },
            btn("", { icon: "arrow-up", cls: "sm ghost only-icon", title: "Sposta su", disabled: idx === 0, onclick: () => { [statesDraft[idx - 1], statesDraft[idx]] = [statesDraft[idx], statesDraft[idx - 1]]; renderStates(); } }),
            btn("", { icon: "arrow-down", cls: "sm ghost only-icon", title: "Sposta giù", disabled: idx === statesDraft.length - 1, onclick: () => { [statesDraft[idx + 1], statesDraft[idx]] = [statesDraft[idx], statesDraft[idx + 1]]; renderStates(); } }),
            btn("", { icon: "trash", cls: "sm ghost only-icon", title: "Rimuovi stato", disabled: statesDraft.length <= 1 || (st.count || 0) > 0, onclick: () => { statesDraft.splice(idx, 1); renderStates(); } })));
      }),
      h("div", { class: "task-states-add" },
        btn("Aggiungi stato", { icon: "plus", cls: "sm ghost", onclick: () => { statesDraft.push({ name: "Nuovo stato", category: "unstarted", color: "#4a5270" }); renderStates(); } })));
  };
  renderStates();

  const statesDisclosure = h("details", { class: "task-form-disclosure" },
    h("summary", { class: "task-disclosure-summary" },
      h("div", { class: "task-disclosure-head" },
        h("div", { class: "task-disclosure-title-row" },
          h("strong", {}, "Stati Kanban"),
          statesCountEl),
        statesPreviewStrip),
      h("span", { class: "task-disclosure-toggle" },
        h("span", {}, "Personalizza"),
        icon("next"))),
    h("div", { class: "task-disclosure-body" }, statesWrap));

  const accessDisclosure = h("details", { class: "task-form-disclosure", open: !isNew ? "open" : null },
    h("summary", { class: "task-disclosure-summary" },
      h("div", { class: "task-disclosure-head" },
        h("div", { class: "task-disclosure-title-row" },
          h("strong", {}, "Accesso team e agenti")),
        accessSummaryEl),
      h("span", { class: "task-disclosure-toggle" },
        h("span", {}, "Configura"),
        icon("next"))),
    h("div", { class: "task-disclosure-body stack-sm" },
      field("Accesso predefinito", defaultAccessSel),
      membersList,
      h("div", { class: "task-section-divider" }),
      picker.node));

  const errBox = h("p", { class: "err-text", role: "alert", hidden: true });
  const saveBtn = btn(isNew ? "Crea progetto" : "Salva progetto", { icon: "check", cls: "primary", type: "submit" });
  let saving = false;

  let deleteArmed = false;
  const deleteBtn = !isNew ? btn("Elimina progetto", {
    icon: "trash",
    cls: "ghost",
    onclick: async () => {
      if (!deleteArmed) {
        deleteArmed = true;
        deleteBtn.classList.add("danger");
        deleteBtn.querySelector("span").textContent = tr("Conferma eliminazione");
        return;
      }
      deleteBtn.disabled = true;
      try {
        await api(`/api/tasks/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
        toast(tr("Progetto {key} eliminato", { key: project.key }));
        onDeleted();
      } catch (error) {
        toast(error.message, true);
        deleteBtn.disabled = false;
      }
    },
  }) : null;

  const headingTitle = onboarding
    ? "Crea il tuo primo progetto"
    : isNew
      ? "Nuovo progetto"
      : raw(project.name);
  const headingHint = onboarding
    ? "Bacheca Kanban, issue, Piani collegati e cronologia commit partono da qui."
    : isNew
      ? "Imposta nome, chiave e colore; stati Kanban e permessi hanno già valori pronti."
      : "Modifica dettagli, stati Kanban, accesso team e agenti.";

  const form = h("form", {
    class: "panel task-project-editor",
    onsubmit: async (event) => {
      event.preventDefault();
      if (saving) return;
      errBox.hidden = true;
      saving = saveBtn.disabled = true;
      try {
        const members = [...memberRoles.entries()].map(([userId, role]) => ({ userId, role }));
        const payload = {
          ...(isNew ? { key: keyInput.value.trim().toUpperCase() } : {}),
          name: nameInput.value,
          description: descInput.value,
          color: selectedColor,
          defaultAccess: defaultAccessSel.value,
          agents: picker.value(),
          members,
          states: statesDraft.map(({ id, name, category, color }) => ({ ...(id ? { id } : {}), name, category, color })),
        };
        const saved = isNew
          ? await api("/api/tasks/projects", { method: "POST", body: payload })
          : await api(`/api/tasks/projects/${encodeURIComponent(project.id)}`, { method: "PUT", body: payload });
        toast(isNew ? tr("Progetto {key} creato", { key: saved.key }) : tr("Progetto salvato"));
        onSaved(saved);
      } catch (error) {
        errBox.textContent = tr(error.message);
        errBox.hidden = false;
      } finally {
        saving = submitBtnSafe(saveBtn, false);
      }
    },
  },
    h("header", { class: "panel-head" },
      h("span", { class: "panel-ico" }, icon(isNew ? "kanban" : "sliders")),
      h("div", { class: "panel-title" },
        h("h2", {}, headingTitle),
        h("p", {}, headingHint)),
      h("div", { class: "panel-actions" },
        previewChip,
        onCancel ? btn("", { icon: "close", cls: "sm ghost only-icon", title: "Chiudi", onclick: onCancel }) : null)),
    h("div", { class: "panel-body task-editor-body" },
      h("div", { class: "task-project-fields" },
        field("Nome progetto", nameInput),
        field("Chiave", keyInput, isNew ? "Prefisso issue (es. CORA-1)." : "La chiave progetto non cambia dopo la creazione.")),
      field("Descrizione", descInput),
      field("Colore", colorSwatches),
      h("div", { class: "task-editor-disclosures stack-xs" },
        statesDisclosure,
        accessDisclosure),
      errBox),
    h("footer", { class: "task-editor-foot" },
      deleteBtn,
      h("span", { class: "grow" }),
      onCancel ? btn("Annulla", { cls: "ghost", onclick: onCancel }) : null,
      saveBtn));

  form.focusName = () => nameInput.focus();
  return form;
}

function submitBtnSafe(button, val) {
  button.disabled = val;
  return val;
}

async function renderTaskDetailView(ui, keyOrId, initialSection = "") {
  const { h, btn, panel, empty, tag, icon, field, api, toast, shell, sectionWorkspace, markdown, avatar, userMark, agentPicker, threadHref, threadPlanLink, fmtTime, tr, raw, S } = ui;
  let detail;
  try {
    detail = await api(`/api/tasks/${encodeURIComponent(keyOrId)}`);
  } catch (error) {
    shell([
      btn("Torna ai Tasks", { icon: "back", cls: "sm ghost", href: S.tasksBack || "#/tasks" }),
      empty("alert", error.message || "Task non trovato."),
    ], { title: "Tasks", back: S.tasksBack || "#/tasks" });
    return;
  }

  const backHref = S.tasksBack || "#/tasks";
  const canWrite = Boolean(detail.canWrite);
  let activeSection = resolveTaskDetailSection(initialSection);

  const reload = () => renderTaskDetailView(ui, detail.key, activeSection);
  S.tasksRefresh = () => {
    const active = document.activeElement;
    if (active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return;
    void reload();
  };

  const patchTask = async (body, okMsg = "") => {
    try {
      await api(`/api/tasks/${encodeURIComponent(detail.id)}`, { method: "PUT", body });
      if (okMsg) toast(okMsg);
      await reload();
    } catch (error) {
      toast(error.message, true);
    }
  };

  // Title editing
  const titleHeading = h("h2", { class: "task-detail-title" }, raw(detail.title));
  if (canWrite) {
    titleHeading.classList.add("editable");
    titleHeading.title = tr("Clicca per modificare il titolo");
    titleHeading.onclick = () => {
      const inp = h("input", { type: "text", class: "task-detail-title-input", value: detail.title, maxlength: 200 });
      const saveTitle = () => {
        const next = inp.value.trim();
        if (next && next !== detail.title) void patchTask({ title: next }, tr("Titolo aggiornato"));
        else inp.replaceWith(titleHeading);
      };
      inp.onblur = saveTitle;
      inp.onkeydown = (e) => {
        if (e.key === "Enter") { e.preventDefault(); inp.blur(); }
        if (e.key === "Escape") inp.replaceWith(titleHeading);
      };
      titleHeading.replaceWith(inp);
      inp.focus();
      inp.select();
    };
  }

  // Description card with Markdown preview & edit mode
  const descBody = h("div", { class: "task-desc-body md" });
  const renderDescView = () => {
    descBody.replaceChildren(...(detail.description ? markdown(detail.description) : [h("p", { class: "muted" }, "Nessuna descrizione.")]));
  };
  renderDescView();
  const editDescBtn = canWrite ? btn("Modifica", {
    icon: "edit",
    cls: "sm ghost",
    onclick: () => {
      editDescBtn.hidden = true;
      const ta = h("textarea", { rows: 8, class: "task-desc-editor" }, raw(detail.description || ""));
      const saveB = btn("Salva", { icon: "check", cls: "sm primary", onclick: async () => { saveB.disabled = true; await patchTask({ description: ta.value }, tr("Descrizione salvata")); } });
      const cancelB = btn("Annulla", { cls: "sm ghost", onclick: () => { editDescBtn.hidden = false; renderDescView(); } });
      descBody.replaceChildren(h("div", { class: "stack-sm" }, ta, h("div", { class: "task-composer-actions" }, cancelB, saveB)));
      ta.focus();
    },
  }) : null;
  const descPanel = panel({ icon: "file", title: "Descrizione", actions: editDescBtn }, descBody);

  // Linked Plans panel (core Cora differentiator!)
  const plansContent = h("div", { class: "stack-sm" });
  if (detail.plans?.length) {
    for (const plan of detail.plans) {
      const [statusLbl, tone] = planStatusMeta(plan);
      const pct = plan.total > 0 ? Math.round((plan.done / plan.total) * 100) : 0;
      const agent = (detail.agents || []).find((a) => a.id === plan.agentId) || { id: plan.agentId, name: plan.agentName, color: plan.color };
      const reasoned = new Set((plan.tasksWithReasoning || []).map((item) => item.id));
      const stepsList = h("ol", { class: "task-plan-steps" },
        (plan.items || []).map((item, idx) => {
          const isDone = idx < plan.done;
          const isNext = idx + 1 === plan.next;
          const hasTrace = reasoned.has(item.id);
          return h("li", { class: `task-plan-step${isDone ? " done" : ""}${isNext ? " next" : ""}` },
            h("span", { class: "task-plan-step-num mono" }, isDone ? icon("check") : raw(String(idx + 1))),
            h("span", { class: "task-plan-step-text" }, raw(item.text)),
            hasTrace ? h("a", { class: "task-plan-trace-link", href: threadPlanLink(plan.channelId, "ragionamento", plan.id, item.id) }, icon("bulb"), "Ragionamento") : null);
        }));
      plansContent.append(h("div", { class: `task-plan-card tone-${tone}` },
        h("div", { class: "task-plan-card-head" },
          h("span", { class: `task-plan-led tone-${tone}` }),
          avatar(agent, "xs"),
          h("div", { class: "grow" },
            h("strong", {}, raw(plan.name)),
            h("small", { class: "muted" }, raw(`${plan.agentName} · ${plan.done}/${plan.total}`))),
          tag(statusLbl, tone === "ok" ? "ok" : tone === "live" || tone === "warn" ? "agent" : ""),
          btn("Apri nel thread", { icon: "external", cls: "sm ghost", href: threadPlanLink(plan.channelId, "piani", plan.id) }),
          canWrite ? btn("Scollega", {
            icon: "close",
            cls: "sm ghost",
            onclick: async () => {
              try {
                await api(`/api/tasks/${encodeURIComponent(detail.id)}/plans`, { method: "POST", body: { planId: plan.id, unlink: true } });
                toast(tr("Piano scollegato"));
                await reload();
              } catch (e) { toast(e.message, true); }
            },
          }) : null),
        h("div", { class: "task-plan-bar lg" }, h("i", { vars: { "--pct": `${pct}%` } })),
        plan.blockedReason ? h("p", { class: "banner warn" }, raw(plan.blockedReason)) : null,
        stepsList));
    }
  } else {
    plansContent.append(h("p", { class: "muted" }, "Nessun piano collegato. Avviare un piano collegato sposta automaticamente il task in In Progress."));
  }

  // Link existing plan or create a new plan in linked thread
  const planActionsWrap = h("div", { class: "stack-sm" });
  if (canWrite) {
    const linkedIds = new Set((detail.plans || []).map((p) => p.id));
    const linkable = (detail.openPlans || []).filter((p) => !linkedIds.has(p.id));
    if (linkable.length) {
      const sel = h("select", { "aria-label": tr("Collega piano esistente") },
        h("option", { value: "" }, tr("Collega un piano aperto…")),
        linkable.map((p) => h("option", { value: p.id }, raw(`${p.name} (${p.agentName} · ${p.done}/${p.items.length})`))));
      const linkBtn = btn("Collega", {
        icon: "link",
        cls: "sm ghost",
        onclick: async () => {
          if (!sel.value) return;
          linkBtn.disabled = true;
          try {
            await api(`/api/tasks/${encodeURIComponent(detail.id)}/plans`, { method: "POST", body: { planId: sel.value } });
            toast(tr("Piano collegato"));
            await reload();
          } catch (e) { toast(e.message, true); linkBtn.disabled = false; }
        },
      });
      planActionsWrap.append(h("div", { class: "task-inline-row" }, sel, linkBtn));
    }
    if (detail.threadId && detail.planAgents?.length) {
      const newPlanForm = h("form", { class: "stack-sm task-subform", hidden: true });
      const pName = h("input", { type: "text", required: true, maxlength: 120, value: detail.title.slice(0, 120) });
      const pItems = h("textarea", { rows: 4, required: true, placeholder: tr("Un passo per riga…") });
      const pPicker = agentPicker({ agents: detail.planAgents, selected: detail.planAgents[0].id, multiple: false, name: "taskPlanAgent", label: "Agente" });
      const pSubmit = btn("Crea piano", { icon: "check", cls: "sm primary", type: "submit" });
      newPlanForm.onsubmit = async (e) => {
        e.preventDefault();
        const items = pItems.value.split("\n").map((s) => s.trim()).filter(Boolean);
        if (!items.length) return;
        pSubmit.disabled = true;
        try {
          await api(`/api/tasks/${encodeURIComponent(detail.id)}/plans`, {
            method: "POST",
            body: { create: true, name: pName.value, agentId: pPicker.value(), items },
          });
          toast(tr("Piano creato e collegato"));
          await reload();
        } catch (err) { toast(err.message, true); pSubmit.disabled = false; }
      };
      newPlanForm.append(
        field("Nome del piano", pName),
        field("Agente", pPicker.node),
        field("Passi della checklist", pItems),
        h("div", { class: "task-composer-actions" },
          btn("Annulla", { cls: "sm ghost", onclick: () => { newPlanForm.hidden = true; } }),
          pSubmit));
      planActionsWrap.append(
        btn("Nuovo piano nel thread", { icon: "plus", cls: "sm ghost", onclick: () => { newPlanForm.hidden = !newPlanForm.hidden; if (!newPlanForm.hidden) pItems.focus(); } }),
        newPlanForm);
    }
  }
  const plansPanel = panel({ icon: "list", title: "Piani collegati", hint: detail.plans?.length === 1 ? tr("1 piano") : detail.plans?.length ? tr("{count} piani", { count: detail.plans.length }) : "" }, plansContent, planActionsWrap);

  // Subtasks panel
  const subList = h("div", { class: "task-subtasks" },
    detail.subtasks?.length
      ? detail.subtasks.map((sub) => h("a", { class: "task-sub-row", href: `#/tasks/t/${encodeURIComponent(sub.key)}` },
        h("span", { class: "task-state-dot", vars: { "--dot": sub.state?.color || "#4a5270" } }),
        h("span", { class: "task-key mono" }, raw(sub.key)),
        h("span", { class: "grow" }, raw(sub.title)),
        tag(sub.state?.name || "", sub.state?.category === "completed" ? "ok" : "")))
      : h("p", { class: "muted" }, "Nessun sub-task."));
  let subForm = null;
  if (canWrite) {
    const subInput = h("input", { type: "text", placeholder: tr("Aggiungi un sub-task e premi Invio…"), maxlength: 200 });
    const subBtn = btn("Aggiungi", { icon: "plus", cls: "sm ghost", type: "submit" });
    subForm = h("form", {
      class: "task-inline-row",
      onsubmit: async (e) => {
        e.preventDefault();
        if (!subInput.value.trim()) return;
        subBtn.disabled = true;
        try {
          await api("/api/tasks", { method: "POST", body: { projectId: detail.projectId, parentId: detail.id, title: subInput.value.trim() } });
          toast(tr("Sub-task creato"));
          await reload();
        } catch (err) { toast(err.message, true); subBtn.disabled = false; }
      },
    }, subInput, subBtn);
  }
  const subPanel = panel({ icon: "layers", title: "Sub-task", hint: detail.subtasks?.length ? `${detail.subtaskDoneCount}/${detail.subtaskCount}` : "" }, subList, subForm);

  // Relations panel
  const relList = h("div", { class: "task-subtasks" },
    detail.relations?.length
      ? detail.relations.map((rel) => h("div", { class: "task-sub-row" },
        tag(RELATION_LABELS[rel.type] || rel.type, rel.type === "blocked_by" ? "err" : ""),
        h("a", { class: "grow task-rel-link", href: `#/tasks/t/${encodeURIComponent(rel.task.key)}` },
          h("span", { class: "task-key mono" }, raw(rel.task.key)),
          h("span", {}, raw(rel.task.title))),
        tag(rel.task.stateName || ""),
        canWrite ? btn("", {
          icon: "close",
          cls: "sm ghost only-icon",
          title: "Rimuovi relazione",
          onclick: async () => {
            try {
              await api(`/api/tasks/${encodeURIComponent(detail.id)}/relations/${encodeURIComponent(rel.id)}`, { method: "DELETE" });
              await reload();
            } catch (e) { toast(e.message, true); }
          },
        }) : null))
      : h("p", { class: "muted" }, "Nessuna relazione."));
  let relForm = null;
  if (canWrite) {
    const relTypeSel = h("select", { "aria-label": tr("Tipo relazione") },
      ["blocks", "blocked_by", "related", "duplicate_of"].map((t) => h("option", { value: t }, tr(RELATION_LABELS[t]))));
    const relTargetInp = h("input", { type: "text", placeholder: tr("Chiave task (es. CORA-2)"), class: "mono" });
    const relBtn = btn("Collega", { icon: "link", cls: "sm ghost", type: "submit" });
    relForm = h("form", {
      class: "task-inline-row",
      onsubmit: async (e) => {
        e.preventDefault();
        if (!relTargetInp.value.trim()) return;
        relBtn.disabled = true;
        try {
          await api(`/api/tasks/${encodeURIComponent(detail.id)}/relations`, { method: "POST", body: { type: relTypeSel.value, otherTaskId: relTargetInp.value.trim() } });
          toast(tr("Relazione aggiunta"));
          await reload();
        } catch (err) { toast(err.message, true); relBtn.disabled = false; }
      },
    }, relTypeSel, relTargetInp, relBtn);
  }
  const relPanel = panel({ icon: "link", title: "Relazioni" }, relList, relForm);

  // Comments panel
  const commentsList = h("div", { class: "task-comments stack-sm" },
    detail.comments?.length
      ? detail.comments.map((c) => {
        const canEditComment = canWrite && ((c.authorKind === "user" && c.authorId === ui.currentUser?.id) || detail.canManage);
        return h("div", { class: "task-comment" },
          h("div", { class: "task-comment-head" },
            assigneeAvatar(ui, c.author),
            h("strong", {}, raw(c.author?.name || c.authorName || "Utente")),
            c.authorKind === "agent" ? tag("Agente", "agent") : null,
            h("span", { class: "muted mono task-comment-time" }, raw(fmtTime(c.createdAt, true))),
            canEditComment ? btn("", {
              icon: "trash",
              cls: "sm ghost only-icon",
              title: "Elimina commento",
              onclick: async () => {
                try {
                  await api(`/api/tasks/${encodeURIComponent(detail.id)}/comments/${encodeURIComponent(c.id)}`, { method: "DELETE" });
                  await reload();
                } catch (e) { toast(e.message, true); }
              },
            }) : null),
          h("div", { class: "task-comment-body md" }, markdown(c.body)));
      })
      : h("p", { class: "muted" }, "Nessun commento."));
  let commentForm = null;
  if (canWrite) {
    const cInput = h("textarea", { rows: 3, placeholder: tr("Scrivi un commento in Markdown…") });
    const cBtn = btn("Commenta", { icon: "check", cls: "sm primary", type: "submit" });
    commentForm = h("form", {
      class: "stack-sm",
      onsubmit: async (e) => {
        e.preventDefault();
        if (!cInput.value.trim()) return;
        cBtn.disabled = true;
        try {
          await api(`/api/tasks/${encodeURIComponent(detail.id)}/comments`, { method: "POST", body: { body: cInput.value } });
          toast(tr("Commento aggiunto"));
          await reload();
        } catch (err) { toast(err.message, true); cBtn.disabled = false; }
      },
    }, cInput, h("div", { class: "task-composer-actions" }, cBtn));
  }
  const commentsPanel = panel({ icon: "chat", title: "Commenti", hint: String(detail.comments?.length || 0) }, commentsList, commentForm);

  // Right Metadata Rail
  const stateSel = h("select", { disabled: !canWrite, onchange: () => void patchTask({ stateId: stateSel.value }) },
    (detail.states || []).map((st) => h("option", { value: st.id, selected: st.id === detail.stateId ? "selected" : null }, raw(st.name))));
  const prioSel = h("select", { disabled: !canWrite, onchange: () => void patchTask({ priority: Number(prioSel.value) }) },
    TASK_PRIORITY_META.map((p) => h("option", { value: String(p.value), selected: p.value === detail.priority ? "selected" : null }, tr(p.label))));
  const currentAssigneeVal = detail.assigneeKind && detail.assigneeId ? `${detail.assigneeKind}:${detail.assigneeId}` : "";
  const assigneeSel = h("select", {
    disabled: !canWrite,
    onchange: () => {
      const val = assigneeSel.value;
      const [assigneeKind = "", assigneeId = ""] = val ? val.split(":", 2) : [];
      void patchTask({ assigneeKind, assigneeId });
    },
  },
    h("option", { value: "", selected: !currentAssigneeVal ? "selected" : null }, tr("Non assegnato")),
    detail.people?.length ? h("optgroup", { label: tr("Persone") },
      detail.people.map((p) => h("option", { value: `user:${p.id}`, selected: currentAssigneeVal === `user:${p.id}` ? "selected" : null }, raw(p.name || p.email)))) : null,
    detail.agents?.length ? h("optgroup", { label: tr("Agenti") },
      detail.agents.map((a) => h("option", { value: `agent:${a.id}`, selected: currentAssigneeVal === `agent:${a.id}` ? "selected" : null }, raw(a.name)))) : null);

  const dueInp = h("input", { type: "date", value: detail.dueDate || "", disabled: !canWrite, onchange: () => void patchTask({ dueDate: dueInp.value || "" }) });

  // Labels editor
  const labelsWrap = h("div", { class: "task-labels-edit" },
    ...(detail.labels || []).map((lbl) => h("span", { class: "task-label-chip" },
      raw(lbl),
      canWrite ? h("button", {
        type: "button",
        class: "task-chip-x",
        "aria-label": tr("Rimuovi"),
        onclick: () => void patchTask({ labels: detail.labels.filter((x) => x !== lbl) }),
      }, raw("×")) : null)));
  let labelAdd = null;
  if (canWrite) {
    const lblInp = h("input", { type: "text", placeholder: tr("Nuova label…"), maxlength: 32 });
    labelAdd = h("form", {
      class: "task-inline-row",
      onsubmit: (e) => {
        e.preventDefault();
        const next = lblInp.value.trim();
        if (!next) return;
        void patchTask({ labels: [...(detail.labels || []), next] });
      },
    }, lblInp, btn("", { icon: "plus", cls: "sm ghost only-icon", type: "submit", title: "Aggiungi label" }));
  }

  // Linked thread control
  const threadBox = h("div", { class: "stack-xs" });
  if (detail.threadId) {
    const tHref = detail.thread?.kind === "web" ? `#/chat/${detail.threadId}` : threadHref(detail.threadId);
    threadBox.append(
      h("div", { class: "task-linked-chip" },
        icon("hash"),
        h("a", { class: "grow", href: tHref }, raw(detail.thread?.name || detail.threadId)),
        canWrite ? btn("", {
          icon: "close",
          cls: "sm ghost only-icon",
          title: "Scollega thread",
          onclick: async () => {
            try {
              await api(`/api/tasks/${encodeURIComponent(detail.id)}/thread`, { method: "POST", body: { threadId: "" } });
              toast(tr("Thread scollegato"));
              await reload();
            } catch (e) { toast(e.message, true); }
          },
        }) : null));
  } else if (canWrite) {
    const openThreadForm = h("div", { class: "stack-xs", hidden: true });
    const tPicker = agentPicker({
      agents: detail.agents || [],
      selected: detail.assigneeKind === "agent" ? [detail.assigneeId] : (detail.agents?.[0] ? [detail.agents[0].id] : []),
      multiple: true,
      allowAll: false,
      label: "Agenti del thread",
    });
    const confirmOpen = btn("Crea e apri", {
      icon: "check",
      cls: "sm primary",
      onclick: async () => {
        const picked = tPicker.value();
        if (!picked.length) return toast(tr("Scegli almeno un agente."), true);
        confirmOpen.disabled = true;
        try {
          const out = await api(`/api/tasks/${encodeURIComponent(detail.id)}/thread`, { method: "POST", body: { create: true, agentIds: picked } });
          toast(tr("Thread Cora aperto e collegato"));
          if (out.threadId) location.hash = `#/chat/${out.threadId}`;
          else await reload();
        } catch (e) { toast(e.message, true); confirmOpen.disabled = false; }
      },
    });
    openThreadForm.append(tPicker.node, h("div", { class: "task-composer-actions" }, btn("Annulla", { cls: "sm ghost", onclick: () => { openThreadForm.hidden = true; } }), confirmOpen));

    const existThreadSel = h("select", { "aria-label": tr("Collega thread esistente") },
      h("option", { value: "" }, tr("Collega thread esistente…")),
      (detail.threads || []).map((t) => h("option", { value: t.id }, raw(`${t.name}${t.kind ? ` (${t.kind})` : ""}`))));
    existThreadSel.onchange = async () => {
      if (!existThreadSel.value) return;
      try {
        await api(`/api/tasks/${encodeURIComponent(detail.id)}/thread`, { method: "POST", body: { threadId: existThreadSel.value } });
        toast(tr("Thread collegato"));
        await reload();
      } catch (e) { toast(e.message, true); }
    };
    threadBox.append(
      btn("Apri thread Cora", { icon: "hash", cls: "sm primary", onclick: () => { openThreadForm.hidden = !openThreadForm.hidden; } }),
      openThreadForm,
      detail.threads?.length ? existThreadSel : null);
  } else {
    threadBox.append(h("span", { class: "muted" }, "Nessun thread"));
  }

  // Artifact folders
  const folderBox = h("div", { class: "stack-xs" },
    ...(detail.artifactFolders || []).map((folderPath) => h("div", { class: "task-linked-chip" },
      icon("archive"),
      h("a", { class: "grow mono", href: `#/artefatti/${folderPath}` }, raw(folderPath)),
      canWrite ? btn("", {
        icon: "close",
        cls: "sm ghost only-icon",
        title: "Rimuovi cartella",
        onclick: () => void patchTask({ artifactFolders: detail.artifactFolders.filter((p) => p !== folderPath) }),
      }) : null)));


  let deleteArmed = false;
  const delBtn = canWrite ? btn("Elimina task", {
    icon: "trash",
    cls: "sm ghost",
    onclick: async () => {
      if (!deleteArmed) {
        deleteArmed = true;
        delBtn.classList.add("danger");
        delBtn.querySelector("span").textContent = tr("Conferma eliminazione");
        return;
      }
      delBtn.disabled = true;
      try {
        await api(`/api/tasks/${encodeURIComponent(detail.id)}`, { method: "DELETE" });
        toast(tr("Task {key} eliminato", { key: detail.key }));
        location.hash = backHref;
      } catch (e) { toast(e.message, true); delBtn.disabled = false; }
    },
  }) : null;

  // Artifact folder picker (availableFolders from API)
  const attachedFolders = Array.isArray(detail.linkedFolders) ? detail.linkedFolders : (Array.isArray(detail.artifactFolders) && typeof detail.artifactFolders[0] === "string" ? detail.artifactFolders : []);
  const availableFolders = Array.isArray(detail.availableArtifactFolders) ? detail.availableArtifactFolders : [];
  const folderNodes = [
    ...attachedFolders.map((folderPath) => h("div", { class: "task-linked-chip" },
      icon("archive"),
      h("a", { class: "grow mono", href: `#/artefatti/${folderPath}` }, raw(folderPath)),
      canWrite ? btn("", {
        icon: "close",
        cls: "sm ghost only-icon",
        title: "Rimuovi cartella",
        onclick: () => void patchTask({ artifactFolders: attachedFolders.filter((p) => p !== folderPath) }),
      }) : null)),
    !attachedFolders.length && !availableFolders.length ? h("span", { class: "muted" }, "Nessuna cartella") : null,
  ].filter(Boolean);
  folderBox.replaceChildren(...folderNodes);
  if (canWrite && availableFolders.length) {
    const remaining = availableFolders.filter((f) => !attachedFolders.includes(f.path));
    if (remaining.length) {
      const fSel = h("select", { "aria-label": tr("Collega cartella Artefatti") },
        h("option", { value: "" }, tr("Collega cartella Artefatti…")),
        remaining.map((f) => h("option", { value: f.path }, raw(f.path))));
      fSel.onchange = () => {
        if (!fSel.value) return;
        void patchTask({ artifactFolders: [...attachedFolders, fSel.value] });
      };
      folderBox.append(fSel);
    }
  }

  const metaRail = h("aside", { class: "task-meta-rail panel stack-sm" },
    field("Stato", stateSel),
    field("Priorità", prioSel),
    field("Assegnatario", assigneeSel),
    field("Scadenza", dueInp),
    field("Label", h("div", { class: "stack-xs" }, labelsWrap, labelAdd)),
    field("Thread collegato", threadBox),
    field("Cartelle Artefatti", folderBox),
    h("div", { class: "task-section-divider" }),
    h("dl", { class: "task-meta-ledger mono" },
      detail.createdBy?.name ? [h("dt", {}, "Creato da"), h("dd", {}, raw(detail.createdBy.name))] : null,
      h("dt", {}, "Creato"), h("dd", {}, raw(fmtTime(detail.createdAt, true))),
      h("dt", {}, "Aggiornato"), h("dd", {}, raw(fmtTime(detail.updatedAt, true))),
      detail.completedAt ? [h("dt", {}, "Completato"), h("dd", {}, raw(fmtTime(detail.completedAt, true)))] : null),
    delBtn);

  const header = h("div", { class: "task-detail-head" },
    h("div", { class: "task-detail-crumb" },
      btn("Tasks", { icon: "back", cls: "sm ghost", href: backHref }),
      h("span", { class: "task-project-pill" },
        h("span", { class: "task-state-dot", vars: { "--dot": detail.projectColor || "#264cd6" } }),
        raw(detail.projectName || detail.projectKey)),
      h("span", { class: "task-key mono" }, raw(detail.key)),
      detail.parent ? h("a", { class: "task-parent-link mono", href: `#/tasks/t/${encodeURIComponent(detail.parent.key)}` }, raw(`↑ ${detail.parent.key}`)) : null),
    h("div", { class: "task-detail-title-row" },
      titleHeading,
      btn("Copia link", {
        icon: "copy",
        cls: "sm ghost",
        onclick: () => {
          navigator.clipboard?.writeText(location.href).then(() => toast(tr("Link copiato"))).catch(() => {});
        },
      })));

  const commitsWrap = h("div", { class: "stack-sm" });
  const initialCommits = Array.isArray(detail.commits) ? detail.commits : [];
  const totalCommits = Number(detail.commitCount ?? initialCommits.length);
  const drawTaskCommits = (list, full = false) => {
    const nodes = [commitLogEl(ui, list, { showTaskKey: false })];
    if (!full && totalCommits > list.length) {
      nodes.push(h("div", { class: "task-commit-more" },
        btn(tr("Carica tutti"), {
          icon: "commit",
          cls: "sm ghost",
          onclick: async () => {
            try {
              const out = await api(`/api/tasks/${encodeURIComponent(detail.id)}/commits?limit=200`);
              drawTaskCommits(out.commits || list, true);
            } catch (e) { toast(e.message, true); }
          },
        })));
    }
    commitsWrap.replaceChildren(...nodes);
  };
  drawTaskCommits(initialCommits, false);
  const commitsPanel = panel({
    icon: "commit",
    title: "Cronologia commit",
    hint: tr("{count} commit", { count: totalCommits }),
  }, commitsWrap);

  const planCount = detail.plans?.length || 0;
  const livePlan = (detail.plans || []).find((p) => p.status === "active" || p.status === "blocked");
  const plansHint = livePlan
    ? `${livePlan.done}/${livePlan.total} · ${tr(planStatusMeta(livePlan)[0])}`
    : planCount === 1
      ? tr("1 piano")
      : planCount > 1
        ? tr("{count} piani", { count: planCount })
        : tr("Nessuno");
  const subtaskHint = detail.subtasks?.length
    ? `${detail.subtaskDoneCount}/${detail.subtaskCount}`
    : tr("Nessuno");
  const relCount = detail.relations?.length || 0;
  const relHint = relCount === 1
    ? tr("1 relazione")
    : relCount > 1
      ? tr("{count} relazioni", { count: relCount })
      : tr("Nessuna");
  const commentCount = detail.comments?.length || 0;
  const commentHint = commentCount === 1
    ? tr("1 commento")
    : commentCount > 1
      ? tr("{count} commenti", { count: commentCount })
      : tr("Nessuno");
  const commitHint = totalCommits
    ? tr("{count} commit", { count: totalCommits })
    : tr("Nessuno");

  const detailEntries = [
    ["descrizione", raw(tr("Descrizione")), "file", raw(detail.description ? tr("Testo e specifiche") : tr("Nessuna descrizione")), [descPanel]],
    ["piani", raw(tr("Piani collegati")), "list", raw(plansHint), [plansPanel]],
    ["subtask", raw(tr("Sub-task")), "layers", raw(subtaskHint), [subPanel]],
    ["relazioni", raw(tr("Relazioni")), "link", raw(relHint), [relPanel]],
    ["commenti", raw(tr("Commenti")), "chat", raw(commentHint), [commentsPanel]],
    ["commit", raw(tr("Cronologia commit")), "commit", raw(commitHint), [commitsPanel]],
  ];

  const detailWorkspace = sectionWorkspace({
    title: detail.key,
    base: `#/tasks/t/${encodeURIComponent(detail.key)}`,
    current: activeSection,
    entries: detailEntries,
    phoneSwitch: true,
    onSelect: (id) => {
      activeSection = resolveTaskDetailSection(id);
      document.querySelector(".appbar a.icon-btn")?.setAttribute("href", backHref);
    },
  });
  detailWorkspace.classList.add("task-detail-workspace");

  shell([
    header,
    h("div", { class: "task-detail-grid" },
      detailWorkspace,
      metaRail),
  ], { title: `${detail.key} · Tasks`, back: backHref, mode: "tasks" });
}

/** Pure layout math for the sticky bottom horizontal scrollbar on the Kanban board. */
export function computeBoardScrollbarMetrics({ scrollWidth, clientWidth, scrollLeft = 0, trackWidth = 0, minThumbWidth = 44 }) {
  const maxScroll = Math.max(0, Math.round(scrollWidth - clientWidth));
  if (maxScroll <= 1 || clientWidth <= 0 || scrollWidth <= 0) {
    return { scrollable: false, maxScroll: 0, ratio: 1, thumbWidth: 0, thumbOffset: 0, percent: 0 };
  }
  const clampedScroll = Math.max(0, Math.min(maxScroll, scrollLeft));
  const ratio = Math.min(1, clientWidth / scrollWidth);
  const effectiveTrack = Math.max(0, trackWidth);
  const thumbWidth = effectiveTrack > 0
    ? Math.max(Math.min(minThumbWidth, effectiveTrack), Math.round(effectiveTrack * ratio))
    : 0;
  const maxThumbOffset = Math.max(0, effectiveTrack - thumbWidth);
  const progress = maxScroll > 0 ? clampedScroll / maxScroll : 0;
  const thumbOffset = Math.round(maxThumbOffset * progress);
  const percent = Math.round(progress * 100);
  return { scrollable: true, maxScroll, ratio, thumbWidth, thumbOffset, percent };
}

/** True when a pointerdown target on the Kanban board belongs to the pannable background rather than a card or control. */
export function isBoardPanTarget(target) {
  if (!target || typeof target.closest !== "function") return false;
  return !target.closest(".task-card, .task-col-head, button, a, input, select, textarea, label, [draggable='true']");
}

/** True when a pointer X coordinate lands on the vertical scrollbar edge of a vertically scrollable column body. */
export function isPointerOnVerticalScrollbar(el, clientX) {
  if (!el || typeof el.getBoundingClientRect !== "function" || typeof clientX !== "number") return false;
  if ((el.scrollHeight || 0) <= (el.clientHeight || 0) + 1) return false;
  const rect = el.getBoundingClientRect();
  const nativeBarW = Math.max(0, (el.offsetWidth || 0) - (el.clientWidth || 0));
  const hitW = Math.max(nativeBarW, 14);
  return clientX >= rect.right - hitW && clientX <= rect.right;
}

/** Vertical auto-scroll delta when dragging a card near the top or bottom edge of a scrollable column body. */
export function computeColumnDragScrollDelta({ clientY, rectTop, rectBottom, scrollHeight, clientHeight, edge = 44, step = 12 }) {
  if ((scrollHeight || 0) <= (clientHeight || 0) + 1) return 0;
  if (clientY < rectTop || clientY > rectBottom) return 0;
  if (clientY - rectTop < edge) return -step;
  if (rectBottom - clientY < edge) return step;
  return 0;
}

function setupBoardNavigation(boardContainer, board, scrollbarEl, {
  initialScrollLeft = 0,
  onScrollChange = () => {},
  initialColScrolls = {},
  onColScrollChange = () => {},
} = {}) {
  const trackEl = scrollbarEl.querySelector(".task-board-scrollbar-track");
  const thumbEl = scrollbarEl.querySelector(".task-board-scrollbar-thumb");
  let pendingInitialScroll = Math.max(0, Number(initialScrollLeft) || 0);
  const pendingColScrolls = new Map();
  for (const [stateId, top] of Object.entries(initialColScrolls || {})) {
    const val = Math.max(0, Number(top) || 0);
    if (val > 0) pendingColScrolls.set(stateId, val);
  }
  const colEntries = [...board.querySelectorAll(".task-col")].map((col) => ({
    col,
    stateId: col.dataset.stateId || "",
    body: col.querySelector(".task-col-body"),
  })).filter((item) => item.body);
  let pan = null;
  let scrub = null;
  let rafId = 0;
  let cleaned = false;

  const syncColumnState = ({ col, body }) => {
    const scrollable = body.scrollHeight > body.clientHeight + 1;
    col.classList.toggle("is-col-scrollable", scrollable);
    col.classList.toggle("is-col-scrolled", scrollable && body.scrollTop > 1);
  };

  const stopPan = () => {
    if (!pan) return;
    const pointerId = pan.pointerId;
    pan = null;
    board.classList.remove("is-panning");
    document.body.classList.remove("task-board-panning");
    try {
      if (board.hasPointerCapture?.(pointerId)) board.releasePointerCapture(pointerId);
    } catch {}
  };

  const stopScrub = () => {
    if (!scrub) return;
    const pointerId = scrub.pointerId;
    scrub = null;
    scrollbarEl.classList.remove("is-dragging");
    document.body.classList.remove("task-board-scrubbing");
    try {
      if (trackEl?.hasPointerCapture?.(pointerId)) trackEl.releasePointerCapture(pointerId);
    } catch {}
  };

  const sync = () => {
    if (cleaned) return;
    if (!board.isConnected) {
      cleanup();
      return;
    }
    for (const entry of colEntries) {
      const { body, stateId } = entry;
      const maxTop = Math.max(0, Math.round(body.scrollHeight - body.clientHeight));
      if (maxTop > 1 && stateId && pendingColScrolls.has(stateId)) {
        const targetTop = Math.min(maxTop, pendingColScrolls.get(stateId));
        pendingColScrolls.delete(stateId);
        if (body.scrollTop !== targetTop) body.scrollTop = targetTop;
      }
      syncColumnState(entry);
    }

    const scrollWidth = board.scrollWidth;
    const clientWidth = board.clientWidth;
    const maxScroll = Math.max(0, Math.round(scrollWidth - clientWidth));
    const canScroll = maxScroll > 1 && clientWidth > 0;

    if (canScroll && pendingInitialScroll > 0) {
      const target = Math.min(maxScroll, pendingInitialScroll);
      pendingInitialScroll = 0;
      if (board.scrollLeft !== target) board.scrollLeft = target;
    }

    boardContainer.classList.toggle("is-scrollable", canScroll);
    board.classList.toggle("is-pannable", canScroll);
    scrollbarEl.hidden = !canScroll;
    if (!canScroll) {
      scrollbarEl.setAttribute("aria-valuenow", "0");
      return;
    }

    const trackWidth = trackEl ? trackEl.clientWidth : 0;
    const metrics = computeBoardScrollbarMetrics({
      scrollWidth,
      clientWidth,
      scrollLeft: board.scrollLeft,
      trackWidth,
    });
    if (thumbEl && metrics.thumbWidth > 0) {
      thumbEl.style.width = `${metrics.thumbWidth}px`;
      thumbEl.style.transform = `translateX(${metrics.thumbOffset}px)`;
    }
    scrollbarEl.setAttribute("aria-valuenow", String(metrics.percent));
  };

  const scheduleSync = () => {
    if (cleaned || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      sync();
    });
  };

  const onBoardScroll = () => {
    pendingInitialScroll = 0;
    onScrollChange(board.scrollLeft);
    sync();
  };

  const onBoardPointerDown = (event) => {
    if (event.button !== 0 || event.pointerType === "touch") return;
    if (Math.round(board.scrollWidth - board.clientWidth) <= 1) return;
    if (!isBoardPanTarget(event.target)) return;
    const colBody = event.target?.closest?.(".task-col-body");
    if (colBody && isPointerOnVerticalScrollbar(colBody, event.clientX)) return;
    event.preventDefault();
    pendingInitialScroll = 0;
    pan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScrollLeft: board.scrollLeft,
    };
    board.classList.add("is-panning");
    document.body.classList.add("task-board-panning");
    try { board.setPointerCapture?.(event.pointerId); } catch {}
  };

  const onBoardPointerMove = (event) => {
    if (!pan || event.pointerId !== pan.pointerId) return;
    const dx = event.clientX - pan.startX;
    board.scrollLeft = pan.startScrollLeft - dx;
  };

  const onBoardPointerUp = (event) => {
    if (!pan || event.pointerId !== pan.pointerId) return;
    stopPan();
  };

  const onBoardDragOver = (event) => {
    if (!event.dataTransfer?.types?.includes("text/cora-task")) return;
    if (Math.round(board.scrollWidth - board.clientWidth) > 1) {
      const rect = board.getBoundingClientRect();
      const edge = 56;
      if (event.clientX - rect.left < edge) board.scrollLeft -= 14;
      else if (rect.right - event.clientX < edge) board.scrollLeft += 14;
    }
    const colBody = event.target?.closest?.(".task-col")?.querySelector?.(".task-col-body");
    if (colBody) {
      const colRect = colBody.getBoundingClientRect();
      const dy = computeColumnDragScrollDelta({
        clientY: event.clientY,
        rectTop: colRect.top,
        rectBottom: colRect.bottom,
        scrollHeight: colBody.scrollHeight,
        clientHeight: colBody.clientHeight,
      });
      if (dy !== 0) colBody.scrollTop += dy;
    }
  };

  const onTrackPointerDown = (event) => {
    if (!trackEl || !thumbEl || event.button !== 0) return;
    const maxScroll = Math.max(0, board.scrollWidth - board.clientWidth);
    if (maxScroll <= 1) return;
    event.preventDefault();
    event.stopPropagation();
    pendingInitialScroll = 0;

    const rect = trackEl.getBoundingClientRect();
    const thumbW = thumbEl.offsetWidth || 44;
    const maxThumbOffset = Math.max(1, rect.width - thumbW);

    if (event.target !== thumbEl) {
      const targetOffset = Math.max(0, Math.min(maxThumbOffset, event.clientX - rect.left - thumbW / 2));
      board.scrollLeft = (targetOffset / maxThumbOffset) * maxScroll;
    }

    scrub = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScrollLeft: board.scrollLeft,
      maxScroll,
      maxThumbOffset,
    };
    scrollbarEl.classList.add("is-dragging");
    document.body.classList.add("task-board-scrubbing");
    try { trackEl.setPointerCapture?.(event.pointerId); } catch {}
  };

  const onTrackPointerMove = (event) => {
    if (!scrub || event.pointerId !== scrub.pointerId) return;
    const dx = event.clientX - scrub.startX;
    board.scrollLeft = scrub.startScrollLeft + (dx / scrub.maxThumbOffset) * scrub.maxScroll;
  };

  const onTrackPointerUp = (event) => {
    if (!scrub || event.pointerId !== scrub.pointerId) return;
    stopScrub();
  };

  const onScrollbarWheel = (event) => {
    if (Math.round(board.scrollWidth - board.clientWidth) <= 1) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      event.preventDefault();
      board.scrollLeft += event.deltaY;
    }
  };

  const onScrollbarKeyDown = (event) => {
    if (Math.round(board.scrollWidth - board.clientWidth) <= 1) return;
    const step = 120;
    const page = Math.max(step, Math.round(board.clientWidth * 0.85));
    if (event.key === "ArrowRight") { event.preventDefault(); board.scrollLeft += step; }
    else if (event.key === "ArrowLeft") { event.preventDefault(); board.scrollLeft -= step; }
    else if (event.key === "PageDown") { event.preventDefault(); board.scrollLeft += page; }
    else if (event.key === "PageUp") { event.preventDefault(); board.scrollLeft -= page; }
    else if (event.key === "Home") { event.preventDefault(); board.scrollLeft = 0; }
    else if (event.key === "End") { event.preventDefault(); board.scrollLeft = board.scrollWidth; }
  };

  const onWindowBlur = () => {
    stopPan();
    stopScrub();
  };

  const colScrollListeners = colEntries.map((entry) => {
    const onColScroll = () => {
      if (entry.stateId) {
        pendingColScrolls.delete(entry.stateId);
        onColScrollChange(entry.stateId, entry.body.scrollTop);
      }
      syncColumnState(entry);
    };
    entry.body.addEventListener("scroll", onColScroll, { passive: true });
    return [entry.body, onColScroll];
  });

  board.addEventListener("scroll", onBoardScroll, { passive: true });
  board.addEventListener("pointerdown", onBoardPointerDown);
  board.addEventListener("pointermove", onBoardPointerMove);
  board.addEventListener("pointerup", onBoardPointerUp);
  board.addEventListener("pointercancel", onBoardPointerUp);
  board.addEventListener("lostpointercapture", stopPan);
  board.addEventListener("dragover", onBoardDragOver, { capture: true });

  trackEl?.addEventListener("pointerdown", onTrackPointerDown);
  trackEl?.addEventListener("pointermove", onTrackPointerMove);
  trackEl?.addEventListener("pointerup", onTrackPointerUp);
  trackEl?.addEventListener("pointercancel", onTrackPointerUp);
  trackEl?.addEventListener("lostpointercapture", stopScrub);
  scrollbarEl.addEventListener("wheel", onScrollbarWheel, { passive: false });
  scrollbarEl.addEventListener("keydown", onScrollbarKeyDown);

  window.addEventListener("resize", scheduleSync, { passive: true });
  window.addEventListener("blur", onWindowBlur);

  let ro = null;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(scheduleSync);
    ro.observe(board);
    ro.observe(boardContainer);
    if (trackEl) ro.observe(trackEl);
  }

  scheduleSync();

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    stopPan();
    stopScrub();
    ro?.disconnect();
    board.removeEventListener("scroll", onBoardScroll);
    board.removeEventListener("pointerdown", onBoardPointerDown);
    board.removeEventListener("pointermove", onBoardPointerMove);
    board.removeEventListener("pointerup", onBoardPointerUp);
    board.removeEventListener("pointercancel", onBoardPointerUp);
    board.removeEventListener("lostpointercapture", stopPan);
    board.removeEventListener("dragover", onBoardDragOver, { capture: true });
    for (const [bodyEl, fn] of colScrollListeners) bodyEl.removeEventListener("scroll", fn);
    trackEl?.removeEventListener("pointerdown", onTrackPointerDown);
    trackEl?.removeEventListener("pointermove", onTrackPointerMove);
    trackEl?.removeEventListener("pointerup", onTrackPointerUp);
    trackEl?.removeEventListener("pointercancel", onTrackPointerUp);
    trackEl?.removeEventListener("lostpointercapture", stopScrub);
    scrollbarEl.removeEventListener("wheel", onScrollbarWheel);
    scrollbarEl.removeEventListener("keydown", onScrollbarKeyDown);
    window.removeEventListener("resize", scheduleSync);
    window.removeEventListener("blur", onWindowBlur);
  }

  return cleanup;
}

export async function renderTasksView(rawUi) {
  const extraDict = TASKS_EXTRA_I18N[rawUi.lang] || null;
  const tr = (text, vars) => {
    if (extraDict && typeof text === "string" && extraDict[text]) {
      let out = extraDict[text];
      if (vars) out = out.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
      return out;
    }
    return rawUi.tr(text, vars);
  };
  const ui = { ...rawUi, tr };
  const { h, btn, panel, empty, tag, icon, field, api, toast, shell, sectionWorkspace, raw, route, S } = ui;
  const [, sub = "", detailKey = "", detailSection = ""] = route();

  if (sub === "t" && detailKey) {
    await renderTaskDetailView(ui, decodeURIComponent(detailKey), detailSection);
    return;
  }

  const section = ["bacheca", "lista", "progetti"].includes(sub) ? sub : "bacheca";
  S.tasksBack = `#/tasks/${section}`;

  let meta;
  let allTasks = [];
  try {
    meta = await api("/api/tasks/projects?includeArchived=1");
    const tasksRes = await api("/api/tasks?includeDone=1&limit=500");
    allTasks = tasksRes.tasks || [];
  } catch (error) {
    shell([empty("alert", error.message || "Impossibile caricare Tasks.")], { title: "Tasks", mode: "tasks" });
    return;
  }

  const projects = meta.projects || [];
  const activeProjects = projects.filter((p) => !p.archived);
  const people = meta.people || [];
  const agents = meta.agents || [];

  // Persist user's active filter state across re-renders
  S.tasksState = S.tasksState || { projectId: "", q: "", priority: "all", assignee: "", state: "", label: "", showClosed: true };
  S.tasksState.boardScrollByProject = S.tasksState.boardScrollByProject || {};
  S.tasksState.colScrollByProject = S.tasksState.colScrollByProject || {};
  if (!S.tasksState.projectId || !projects.some((p) => p.id === S.tasksState.projectId)) {
    S.tasksState.projectId = activeProjects[0]?.id || projects[0]?.id || "";
  }

  let activeSection = section;
  let composerEl = null;
  let syncBoardViewportLock = () => {};
  const composerSlot = h("div", { class: "task-editor-slot task-composer-slot" });
  const closeComposer = () => {
    composerSlot.replaceChildren();
    composerEl = null;
    syncBoardViewportLock();
  };
  let onboardingFormEl = null;
  const openComposer = (projId = S.tasksState.projectId, stateId = "") => {
    if (!projects.some((p) => p.canWrite && !p.archived)) {
      workspace.selectSection("bacheca");
      drawBoard();
      onboardingFormEl?.focusName?.();
      toast(tr("Crea prima un progetto."));
      return;
    }
    if (composerEl) {
      composerEl.setPreset(projId, stateId);
      syncBoardViewportLock();
      return;
    }
    composerEl = quickTaskForm(ui, {
      projects,
      people,
      agents,
      defaultProjectId: projId || S.tasksState.projectId,
      defaultStateId: stateId,
      onCreated: async () => { closeComposer(); await reloadData(); },
      onCancel: closeComposer,
    });
    composerSlot.replaceChildren(composerEl);
    composerEl.setPreset(projId || S.tasksState.projectId, stateId);
    syncBoardViewportLock();
  };

  /* ---------- Board (Kanban) pane ---------- */
  const boardContainer = h("div", { class: "task-board-wrap" });
  let boardCleanup = null;
  const boardProjSel = h("select", { "aria-label": tr("Progetto") });
  const boardSearch = h("input", { type: "search", value: S.tasksState.q || "", placeholder: tr("Cerca per chiave, titolo o label…") });
  const boardPrioSel = h("select", { "aria-label": tr("Priorità") },
    h("option", { value: "all" }, tr("Tutte le priorità")),
    TASK_PRIORITY_META.map((p) => h("option", { value: String(p.value), selected: S.tasksState.priority === String(p.value) ? "selected" : null }, tr(p.label))));
  const boardAssigneeSel = h("select", { "aria-label": tr("Assegnatario") },
    h("option", { value: "" }, tr("Tutti gli assegnatari")),
    h("option", { value: "unassigned", selected: S.tasksState.assignee === "unassigned" ? "selected" : null }, tr("Non assegnato")),
    people.length ? h("optgroup", { label: tr("Persone") },
      people.map((p) => h("option", { value: `user:${p.id}`, selected: S.tasksState.assignee === `user:${p.id}` ? "selected" : null }, raw(p.name || p.email)))) : null,
    agents.length ? h("optgroup", { label: tr("Agenti") },
      agents.map((a) => h("option", { value: `agent:${a.id}`, selected: S.tasksState.assignee === `agent:${a.id}` ? "selected" : null }, raw(a.name)))) : null);
  const closedToggle = h("label", { class: "task-closed-toggle" },
    h("input", { type: "checkbox", checked: S.tasksState.showClosed, onchange: (e) => { S.tasksState.showClosed = e.target.checked; drawBoard(); } }),
    h("span", {}, "Mostra chiusi"));

  const filterTasks = (source, { projectId = "" } = {}) => {
    const q = (S.tasksState.q || "").trim().toLowerCase();
    return source.filter((t) => {
      if (projectId && t.projectId !== projectId) return false;
      if (S.tasksState.priority !== "all" && String(t.priority) !== S.tasksState.priority) return false;
      if (S.tasksState.assignee === "unassigned" && t.assigneeId) return false;
      if (S.tasksState.assignee && S.tasksState.assignee !== "unassigned") {
        const [k, id] = S.tasksState.assignee.split(":", 2);
        if (t.assigneeKind !== k || t.assigneeId !== id) return false;
      }
      if (q) {
        const hay = `${t.key} ${t.title} ${t.description} ${(t.labels || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  };

  const moveTask = async (taskId, targetStateId, opts = {}) => {
    const idx = allTasks.findIndex((t) => t.id === taskId);
    if (idx < 0) return;
    const prev = allTasks[idx];
    const project = projects.find((p) => p.id === prev.projectId);
    const targetState = project?.states?.find((s) => s.id === targetStateId);
    if (!targetState) return;
    // Optimistic update
    allTasks[idx] = { ...prev, stateId: targetStateId, state: targetState };
    drawBoard();
    drawList();
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "PUT", body: { stateId: targetStateId, ...opts } });
      await reloadData();
    } catch (error) {
      allTasks[idx] = prev;
      drawBoard();
      drawList();
      toast(error.message, true);
    }
  };

  const drawBoard = () => {
    boardCleanup?.();
    boardCleanup = null;
    boardContainer.classList.remove("is-scrollable");
    boardToolbar.hidden = !projects.length;
    if (!projects.length) {
      onboardingFormEl = projectEditorPane(ui, {
        onboarding: true,
        people,
        agents,
        onSaved: async (created) => { S.tasksState.projectId = created.id; await reloadData(); },
      });
      boardContainer.replaceChildren(h("div", { class: "task-empty-onboard" }, onboardingFormEl));
      syncBoardViewportLock();
      return;
    }
    onboardingFormEl = null;
    const project = projects.find((p) => p.id === S.tasksState.projectId) || activeProjects[0] || projects[0];
    if (!project) return;
    S.tasksState.projectId = project.id;

    const visibleStates = S.tasksState.showClosed
      ? project.states
      : project.states.filter((s) => !["completed", "canceled"].includes(s.category));
    const filtered = filterTasks(allTasks, { projectId: project.id });

    const boardId = `task-board-${project.id}`;
    const board = h("div", { class: "task-board", id: boardId });
    for (const st of visibleStates) {
      const colTasks = filtered.filter((t) => t.stateId === st.id);
      const body = h("div", { class: "task-col-body" },
        colTasks.length
          ? colTasks.map((t) => taskCardEl(ui, t, { canWrite: project.canWrite, onMove: moveTask }))
          : h("div", { class: "task-col-empty" }, "Nessun task"));

      const col = h("section", { class: `task-col cat-${st.category}`, "data-state-id": st.id },
        h("header", { class: "task-col-head" },
          h("span", { class: "task-state-dot", vars: { "--dot": st.color || "#4a5270" } }),
          h("h3", {}, raw(st.name)),
          h("span", { class: "task-col-count mono" }, raw(String(colTasks.length))),
          project.canWrite ? btn("", { icon: "plus", cls: "sm ghost only-icon", title: tr("Nuovo task in {state}", { state: st.name }), onclick: () => openComposer(project.id, st.id) }) : null),
        body);

      if (project.canWrite) {
        col.addEventListener("dragover", (event) => {
          if (!event.dataTransfer.types.includes("text/cora-task")) return;
          event.preventDefault();
          col.classList.add("drag-over");
        });
        col.addEventListener("dragleave", (event) => {
          if (!col.contains(event.relatedTarget)) col.classList.remove("drag-over");
        });
        col.addEventListener("drop", (event) => {
          const payload = event.dataTransfer.getData("text/cora-task");
          if (!payload) return;
          event.preventDefault();
          col.classList.remove("drag-over");
          try {
            const dragged = JSON.parse(payload);
            if (dragged.id) void moveTask(dragged.id, st.id);
          } catch {}
        });
      }
      board.append(col);
    }
    const scrollbar = h("div", {
      class: "task-board-scrollbar",
      role: "scrollbar",
      "aria-orientation": "horizontal",
      "aria-controls": boardId,
      "aria-label": tr("Scorri la bacheca orizzontalmente"),
      "aria-valuemin": "0",
      "aria-valuemax": "100",
      "aria-valuenow": "0",
      tabindex: "0",
      hidden: true,
    },
      h("div", { class: "task-board-scrollbar-track" },
        h("div", { class: "task-board-scrollbar-thumb" })));

    boardContainer.replaceChildren(board, scrollbar);
    S.tasksState.colScrollByProject[project.id] = S.tasksState.colScrollByProject[project.id] || {};
    boardCleanup = setupBoardNavigation(boardContainer, board, scrollbar, {
      initialScrollLeft: S.tasksState.boardScrollByProject[project.id] || 0,
      onScrollChange: (left) => { S.tasksState.boardScrollByProject[project.id] = left; },
      initialColScrolls: S.tasksState.colScrollByProject[project.id],
      onColScrollChange: (stateId, top) => {
        S.tasksState.colScrollByProject[project.id] = S.tasksState.colScrollByProject[project.id] || {};
        S.tasksState.colScrollByProject[project.id][stateId] = top;
      },
    });
    syncBoardViewportLock();
  };

  boardProjSel.onchange = () => { S.tasksState.projectId = boardProjSel.value; drawBoard(); };
  boardSearch.oninput = () => { S.tasksState.q = boardSearch.value; listSearch.value = boardSearch.value; drawBoard(); drawList(); };
  boardPrioSel.onchange = () => { S.tasksState.priority = boardPrioSel.value; listPrioSel.value = boardPrioSel.value; drawBoard(); drawList(); };
  boardAssigneeSel.onchange = () => { S.tasksState.assignee = boardAssigneeSel.value; listAssigneeSel.value = boardAssigneeSel.value; drawBoard(); drawList(); };

  const boardToolbar = h("div", { class: "task-toolbar" },
    boardProjSel,
    h("div", { class: "task-search" }, icon("search"), boardSearch),
    boardPrioSel,
    boardAssigneeSel,
    closedToggle);

  boardToolbar.hidden = !projects.length;
  const boardPane = h("div", { class: "stack task-board-pane" }, boardToolbar, boardContainer);

  /* ---------- List pane ---------- */
  const listProjSel = h("select", { "aria-label": tr("Progetto") });
  const listStateSel = h("select", { "aria-label": tr("Stato") },
    h("option", { value: "" }, tr("Tutti gli stati")),
    Object.entries(STATE_CATEGORY_LABELS).map(([cat, lbl]) => h("option", { value: cat, selected: S.tasksState.state === cat ? "selected" : null }, tr(lbl))));
  const listPrioSel = h("select", { "aria-label": tr("Priorità") },
    h("option", { value: "all" }, tr("Tutte le priorità")),
    TASK_PRIORITY_META.map((p) => h("option", { value: String(p.value), selected: S.tasksState.priority === String(p.value) ? "selected" : null }, tr(p.label))));
  const listAssigneeSel = h("select", { "aria-label": tr("Assegnatario") },
    h("option", { value: "" }, tr("Tutti gli assegnatari")),
    h("option", { value: "unassigned", selected: S.tasksState.assignee === "unassigned" ? "selected" : null }, tr("Non assegnato")),
    people.length ? h("optgroup", { label: tr("Persone") },
      people.map((p) => h("option", { value: `user:${p.id}`, selected: S.tasksState.assignee === `user:${p.id}` ? "selected" : null }, raw(p.name || p.email)))) : null,
    agents.length ? h("optgroup", { label: tr("Agenti") },
      agents.map((a) => h("option", { value: `agent:${a.id}`, selected: S.tasksState.assignee === `agent:${a.id}` ? "selected" : null }, raw(a.name)))) : null);
  const listSearch = h("input", { type: "search", value: S.tasksState.q || "", placeholder: tr("Cerca per chiave, titolo o label…") });
  const listContainer = h("div", { class: "task-ledger-wrap" });

  const drawList = () => {
    listToolbar.hidden = !projects.length;
    if (!projects.length) {
      listContainer.replaceChildren(h("div", { class: "panel task-empty-card" },
        h("div", { class: "panel-body" },
          empty("list", "Crea il primo progetto per vedere e filtrare qui tutti i tuoi task.",
            btn("Crea progetto", {
              icon: "plus",
              cls: "primary",
              onclick: () => { workspace.selectSection("bacheca"); drawBoard(); onboardingFormEl?.focusName?.(); },
            })))));
      return;
    }
    const projectFilter = listProjSel.value || "";
    const stateFilter = listStateSel.value || "";
    const filtered = filterTasks(allTasks, { projectId: projectFilter })
      .filter((t) => !stateFilter || t.state?.category === stateFilter);
    if (!filtered.length) {
      listContainer.replaceChildren(h("div", { class: "panel task-empty-card" },
        h("div", { class: "panel-body" },
          empty("list", "Nessun task corrisponde ai filtri."))));
      return;
    }
    const ledger = h("div", { class: "task-ledger" },
      filtered.map((task) => {
        const proj = projects.find((p) => p.id === task.projectId);
        const prio = priorityInfo(task.priority);
        const overdue = isOverdue(task);
        const stateQuick = h("select", {
          class: "task-ledger-state",
          disabled: !proj?.canWrite,
          "aria-label": `${task.key} ${tr("Stato")}`,
          onchange: () => void moveTask(task.id, stateQuick.value),
        }, (proj?.states || []).map((st) => h("option", { value: st.id, selected: st.id === task.stateId ? "selected" : null }, raw(st.name))));
        const activePlan = task.plans?.[0] || null;
        return h("div", { class: "task-ledger-row" },
          h("span", { class: "task-state-dot", vars: { "--dot": task.state?.color || "#4a5270" } }),
          h("a", { class: "task-key mono", href: `#/tasks/t/${encodeURIComponent(task.key)}` }, raw(task.key)),
          h("a", { class: "task-ledger-title grow", href: `#/tasks/t/${encodeURIComponent(task.key)}` },
            raw(task.title),
            ...(task.labels || []).slice(0, 3).map((lbl) => h("span", { class: "task-label-chip" }, raw(lbl)))),
          activePlan ? planStripEl(ui, activePlan, { compact: true }) : null,
          task.dueDate ? h("span", { class: `task-meta-pill mono${overdue ? " overdue" : ""}` }, raw(task.dueDate)) : null,
          prio.value > 0 ? h("span", { class: `task-prio ${prio.cls}` }, tr(prio.label)) : null,
          stateQuick,
          task.assignee ? h("span", { class: "task-ledger-assignee", title: task.assignee.name }, assigneeAvatar(ui, task.assignee)) : h("span", { class: "task-ledger-assignee empty" }));
      }));
    listContainer.replaceChildren(ledger);
  };

  listProjSel.onchange = drawList;
  listStateSel.onchange = () => { S.tasksState.state = listStateSel.value; drawList(); };
  listPrioSel.onchange = () => { S.tasksState.priority = listPrioSel.value; boardPrioSel.value = listPrioSel.value; drawBoard(); drawList(); };
  listAssigneeSel.onchange = () => { S.tasksState.assignee = listAssigneeSel.value; boardAssigneeSel.value = listAssigneeSel.value; drawBoard(); drawList(); };
  listSearch.oninput = () => { S.tasksState.q = listSearch.value; boardSearch.value = listSearch.value; drawBoard(); drawList(); };

  const listToolbar = h("div", { class: "task-toolbar" },
    listProjSel,
    listStateSel,
    listPrioSel,
    listAssigneeSel,
    h("div", { class: "task-search" }, icon("search"), listSearch));
  listToolbar.hidden = !projects.length;
  const listPane = h("div", { class: "stack" }, listToolbar, listContainer);

  /* ---------- Projects pane ---------- */
  const projEditorSlot = h("div", { class: "task-editor-slot" });
  const projListWrap = h("div", { class: "task-projects-grid" });
  const drawProjects = () => {
    projListWrap.replaceChildren(
      ...(projects.length
        ? projects.map((proj) => h("article", { class: `task-project-card${proj.archived ? " archived" : ""}` },
          h("div", { class: "task-project-card-head" },
            h("span", { class: "task-state-dot lg", vars: { "--dot": proj.color } }),
            h("span", { class: "task-key mono" }, raw(proj.key)),
            h("h3", { class: "grow" }, raw(proj.name)),
            proj.archived ? tag("Archiviato") : null),
          proj.description ? h("p", { class: "muted task-project-desc" }, raw(proj.description)) : null,
          h("div", { class: "task-project-stats mono" },
            h("span", {}, raw(tr("{open} aperti", { open: proj.counts?.open || 0 }))),
            h("span", {}, raw(tr("{inProgress} in corso", { inProgress: proj.counts?.inProgress || 0 }))),
            h("span", {}, raw(tr("{done} completati", { done: proj.counts?.done || 0 })))),
          h("div", { class: "task-project-actions" },
            btn("Apri bacheca", { icon: "kanban", cls: "sm ghost", onclick: () => { S.tasksState.projectId = proj.id; boardProjSel.value = proj.id; workspace.selectSection("bacheca"); drawBoard(); } }),
            btn("Commit", {
              icon: "commit",
              cls: "sm ghost",
              onclick: () => {
                const keyInp = h("input", { type: "search", placeholder: tr("Filtra per chiave task (es. CORA-1)…") });
                const listBox = h("div", { class: "stack-sm" }, h("span", { class: "muted" }, tr("Caricamento…")));
                const loadProjectCommits = async () => {
                  try {
                    const q = keyInp.value.trim();
                    const qs = new URLSearchParams({ limit: "100", ...(q ? { taskKey: q } : {}) });
                    const out = await api(`/api/tasks/projects/${encodeURIComponent(proj.id)}/commits?${qs}`);
                    listBox.replaceChildren(commitLogEl(ui, out.commits || [], { showTaskKey: true }));
                  } catch (e) {
                    listBox.replaceChildren(h("span", { class: "muted" }, raw(e.message)));
                  }
                };
                let timer = null;
                keyInp.oninput = () => { clearTimeout(timer); timer = setTimeout(() => void loadProjectCommits(), 180); };
                projEditorSlot.replaceChildren(panel({
                  icon: "commit",
                  title: raw(`${tr("Commit del progetto")} · ${proj.key}`),
                  hint: raw(proj.name),
                  actions: btn("Chiudi", { icon: "close", cls: "sm ghost", onclick: () => projEditorSlot.replaceChildren() }),
                }, h("div", { class: "task-commit-toolbar" }, keyInp), listBox));
                void loadProjectCommits();
              },
            }),
            proj.canManage ? btn("Impostazioni", {
              icon: "sliders",
              cls: "sm ghost",
              onclick: () => {
                projEditorSlot.replaceChildren(projectEditorPane(ui, {
                  project: proj,
                  people,
                  agents,
                  onSaved: async () => { projEditorSlot.replaceChildren(); await reloadData(); },
                  onDeleted: async () => { projEditorSlot.replaceChildren(); await reloadData(); },
                  onCancel: () => projEditorSlot.replaceChildren(),
                }));
              },
            }) : null)))
        : [h("div", { class: "task-projects-empty" },
          empty("folder", "Nessun progetto ancora creato. Creane uno per iniziare con bacheca Kanban, issue e Piani collegati.",
            btn("Nuovo progetto", { icon: "plus", cls: "primary", onclick: () => openProjectCreator() })))]));
    const hintEl = projectsPanelEl.querySelector(".panel-title > p");
    if (hintEl) hintEl.textContent = tr("{count} progetti", { count: projects.length });
  };

  const openProjectCreator = () => {
    const editor = projectEditorPane(ui, {
      people,
      agents,
      onSaved: async (created) => { S.tasksState.projectId = created.id; projEditorSlot.replaceChildren(); await reloadData(); },
      onCancel: () => projEditorSlot.replaceChildren(),
    });
    projEditorSlot.replaceChildren(editor);
    editor.focusName?.();
  };

  const newProjBtn = btn("Nuovo progetto", {
    icon: "plus",
    cls: "sm primary",
    onclick: () => openProjectCreator(),
  });
  const projectsPanelEl = panel({ icon: "folder", title: "Progetti Tasks", hint: tr("{count} progetti", { count: projects.length }), actions: newProjBtn }, projListWrap);
  const projectsPane = h("div", { class: "stack" }, projEditorSlot, projectsPanelEl);

  const syncProjectSelects = () => {
    boardProjSel.replaceChildren(...projects.map((p) => h("option", { value: p.id, selected: p.id === S.tasksState.projectId ? "selected" : null }, raw(`${p.key} · ${p.name}${p.archived ? " (archiviato)" : ""}`))));
    const prevListProj = listProjSel.value;
    listProjSel.replaceChildren(
      h("option", { value: "" }, tr("Tutti i progetti")),
      ...projects.map((p) => h("option", { value: p.id, selected: p.id === prevListProj ? "selected" : null }, raw(`${p.key} · ${p.name}`))));
  };

  const reloadData = async () => {
    try {
      const [nextMeta, nextTasks] = await Promise.all([
        api("/api/tasks/projects?includeArchived=1"),
        api("/api/tasks?includeDone=1&limit=500"),
      ]);
      projects.length = 0;
      projects.push(...(nextMeta.projects || []));
      allTasks.length = 0;
      allTasks.push(...(nextTasks.tasks || []));
      if (!projects.some((p) => p.id === S.tasksState.projectId)) {
        S.tasksState.projectId = projects.find((p) => !p.archived)?.id || projects[0]?.id || "";
      }
      syncProjectSelects();
      drawBoard();
      drawList();
      drawProjects();
    } catch {}
  };

  const entries = [
    ["bacheca", "Bacheca", "kanban", "Kanban e drag & drop", [composerSlot, boardPane]],
    ["lista", "Lista", "list", "Tutti i task con filtri", [listPane]],
    ["progetti", "Progetti", "folder", "Chiavi, stati, team e agenti", [projectsPane]],
  ];

  const workspace = sectionWorkspace({
    title: "Tasks",
    base: "#/tasks",
    current: section,
    entries,
    phoneSwitch: true,
    onSelect: (id) => {
      activeSection = id;
      S.tasksBack = `#/tasks/${id}`;
      syncBoardViewportLock();
      if (id === "bacheca") drawBoard();
      else if (id === "lista") drawList();
      else if (id === "progetti") drawProjects();
    },
  });
  workspace.classList.add("tasks-workspace");

  syncBoardViewportLock = () => {
    const locked = activeSection === "bacheca" && projects.length > 0 && !composerEl;
    workspace.classList.toggle("is-board-locked", locked);
    const appEl = workspace.closest(".app");
    if (appEl) appEl.classList.toggle("mode-tasks-board", locked);
    if (locked) {
      const contentEl = appEl?.querySelector(".content");
      if (contentEl && contentEl.scrollTop !== 0) contentEl.scrollTop = 0;
    }
  };

  const plusBtn = btn("Nuovo task", {
    icon: "plus",
    cls: "primary thread-plus",
    title: "Nuovo task",
    onclick: () => {
      workspace.selectSection("bacheca");
      openComposer(S.tasksState.projectId);
    },
  });
  workspace.querySelector(".email-workspace-nav")?.append(plusBtn);

  syncProjectSelects();
  drawBoard();
  drawList();
  drawProjects();

  S.tasksRefresh = () => {
    const active = document.activeElement;
    if (active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return;
    void reloadData();
  };

  shell([workspace], { title: "Tasks", mode: "tasks" });
  syncBoardViewportLock();
}
