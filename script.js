"use strict";

const DATABASE_KEY = "ai-project-planner-v1";
const LOCK_NAME = "ai-project-planner-v1-write";
const PROJECT_PREFERENCE = "ai-project-planner-v1-selected-project";
const STALE_MESSAGE = "Данные изменились в другой вкладке. Скопируйте нужный текст и обновите страницу";
const DATABASE_VERSION = 1;
const BACKUP_FIELDS = {
  projects: ["id", "name", "client", "goal", "ownerId", "status", "archived"],
  tasks: ["id", "projectId", "name", "description", "startDate", "endDate", "status", "assigneeId", "coAssigneeIds"],
  people: ["id", "name"],
};
const PROJECT_STATUSES = {
  planned: "Запланирован",
  active: "В работе",
  completed: "Завершён",
};
const TASK_STATUSES = {
  planned: "Запланирована",
  "in-progress": "В работе",
  done: "Готова",
};
const NAME_ERRORS = {
  project: "Введите название проекта.",
  person: "Введите ФИО.",
  task: "Введите название задачи.",
};
const TEMPLATE_STAGES = [
  [
    "Неделя 1", "Старт проекта",
    "Уточняет задачу, готовит план работ и распределение ответственности",
    "Назначает руководителя проекта и владельца бизнес-процесса, согласует объём работ",
    "Утверждены сроки, роли и границы проекта",
  ],
  [
    "Недели 1–3", "Анализ процесса и данных",
    "Проводит интервью, описывает текущий процесс, оценивает данные и варианты применения ИИ",
    "Предоставляет примеры рабочих задач и данных, подтверждает текущие показатели",
    "Выбран сценарий внедрения и зафиксирована исходная точка для замера эффекта",
  ],
  [
    "Недели 3–4", "Проектирование пилота",
    "Предлагает решение, рассчитывает стоимость запуска и эксплуатации, готовит сценарии проверки",
    "Согласует доступы, требования безопасности и критерии успеха",
    "Утверждены план пилота, тестовая группа и пороги приёмки",
  ],
  [
    "Недели 5–8", "Разработка и настройка",
    "Создаёт решение, подключает согласованные источники данных, проводит первичные тесты",
    "Проверяет типовые и сложные случаи, помогает уточнять требования",
    "Рабочая версия готова к проверке на реальных задачах",
  ],
  [
    "Недели 9–11", "Пилот",
    "Обучает тестовую группу, собирает обратную связь, исправляет ошибки и измеряет результаты",
    "Даёт сотрудникам время на пилот, проверяет качество и подтверждает результаты замеров",
    "Отчёт о пилоте и решение заказчика: запускать, доработать или завершить проект",
  ],
  [
    "Недели 12–14", "Запуск и передача",
    "Настраивает решение для постоянной работы, обучает пользователей и передаёт документацию",
    "Принимает решение, назначает ответственных за поддержку и согласует порядок обработки сбоев",
    "Решение работает в бизнес-процессе и передано команде заказчика",
  ],
  [
    "Недели 15–16", "Стабилизация",
    "Помогает устранять сбои и готовит рекомендации по итогам первых недель",
    "Отслеживает использование, качество и расходы",
    "Подведены первые итоги, согласован следующий замер эффекта",
  ],
];
const GANTT_DAYS = 28;
const WEEK_DAYS = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
const DAY_MS = 86400000;
const ganttWeeks = new Map();
const SECTIONS = ["project", "calendar", "people", "data"];
const touchInput = window.matchMedia("(hover: none) and (pointer: coarse)");
const $ = (id) => document.getElementById(id);

let database;
let savedRecord;
let storage;
let selectedProjectId;
let archivedProjectId;
let viewingArchive = false;
let calendarWeek;
let calendarPersonId = "";
let calendarProjectId = "";
let currentSection = "project";
let editor;
let readOnly = false;
let saving = false;
let stale = false;
let pendingRestore;
let today = localToday();

function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isDateOrEmpty(value) {
  if (value === null) return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) {
    return false;
  }
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function databaseError(value) {
  if (Number.isInteger(value?.version) && value.version > DATABASE_VERSION) {
    return "Копия создана в более новой версии планировщика.";
  }
  if (value?.version !== DATABASE_VERSION) return "Версия базы не поддерживается.";

  for (const [collection, label] of Object.entries({ projects: "проекты", tasks: "задачи", people: "исполнители" })) {
    const records = value[collection];
    if (!Array.isArray(records)) return `В базе отсутствует список «${label}» или он повреждён.`;
    if (records.some((record) => !record || !isText(record.id) || !isText(record.name))) {
      return `В списке «${label}» есть запись без названия или идентификатора.`;
    }
    if (new Set(records.map(({ id }) => id)).size !== records.length) {
      return `В списке «${label}» повторяются идентификаторы.`;
    }
  }

  const { people, projects, tasks } = value;
  const personIds = new Set(people.map(({ id }) => id));
  const projectIds = new Set(projects.map(({ id }) => id));
  const isPersonOrEmpty = (id) => id === null || personIds.has(id);
  for (const project of projects) {
    if (typeof project.client !== "string" || typeof project.goal !== "string"
      || typeof project.status !== "string" || !Object.hasOwn(PROJECT_STATUSES, project.status)
      || typeof project.archived !== "boolean") {
      return `В карточке проекта «${project.name}» пропущено или неверно заполнено поле.`;
    }
    if (project.archived && project.status !== "completed") {
      return `Архивный проект «${project.name}» должен быть завершён.`;
    }
    if (!isPersonOrEmpty(project.ownerId)) return `У проекта «${project.name}» указан неизвестный ответственный.`;
  }

  for (const task of tasks) {
    if (!projectIds.has(task.projectId)) return `У задачи «${task.name}» указан неизвестный проект.`;
    if (typeof task.description !== "string" || typeof task.status !== "string" || !Object.hasOwn(TASK_STATUSES, task.status)) {
      return `В карточке задачи «${task.name}» пропущено или неверно заполнено поле.`;
    }
    if (!isDateOrEmpty(task.startDate) || !isDateOrEmpty(task.endDate)) {
      return `У задачи «${task.name}» пропущено поле даты или указана несуществующая дата.`;
    }
    if (task.startDate && task.endDate && task.startDate > task.endDate) {
      return `У задачи «${task.name}» дата окончания раньше даты начала.`;
    }
    if (!isPersonOrEmpty(task.assigneeId) || !Array.isArray(task.coAssigneeIds)
      || task.coAssigneeIds.some((id) => !personIds.has(id))) {
      return `У задачи «${task.name}» отсутствуют данные о назначениях или указан неизвестный исполнитель.`;
    }
    if (new Set(task.coAssigneeIds).size !== task.coAssigneeIds.length || task.coAssigneeIds.includes(task.assigneeId)) {
      return `У задачи «${task.name}» повторяются исполнители.`;
    }
  }
  return "";
}

function readDatabase(record) {
  const value = record === null ? { version: DATABASE_VERSION, projects: [], tasks: [], people: [] } : JSON.parse(record);
  const problem = databaseError(value);
  if (problem) throw new Error(problem);
  return value;
}

function backupData(database) {
  const backup = { version: DATABASE_VERSION };
  for (const [collection, fields] of Object.entries(BACKUP_FIELDS)) {
    backup[collection] = database[collection].map((record) =>
      Object.fromEntries(fields.map((field) => [field, record[field]])));
  }
  return backup;
}

function showMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function load() {
  try {
    storage = window.localStorage;
    savedRecord = storage.getItem(DATABASE_KEY);
  } catch {
    storage = null;
    showMessage($("storage-notice"), "Хранилище браузера недоступно. Проверьте настройки Chrome и откройте файл снова.");
    return;
  }

  readOnly = typeof navigator.locks?.request !== "function";
  try {
    database = readDatabase(savedRecord);
  } catch {
    database = null;
    showMessage($("storage-notice"), readOnly
      ? "Сохранённые данные повреждены. Восстановление из копии недоступно без блокировки записи."
      : "Сохранённые данные повреждены. Выберите резервную копию для восстановления.");
    return;
  }
  if (readOnly) showMessage($("storage-notice"), "Браузер не поддерживает блокировку записи. Данные доступны для просмотра.");
  try {
    selectedProjectId = storage.getItem(PROJECT_PREFERENCE);
  } catch {
    // При недоступной настройке renderProject выберет первый проект.
  }
}

async function write(change) {
  if (stale) return STALE_MESSAGE;
  let error;
  try {
    await navigator.locks.request(LOCK_NAME, { mode: "exclusive" }, () => {
      if (storage.getItem(DATABASE_KEY) !== savedRecord) {
        stale = true;
        error = STALE_MESSAGE;
        return;
      }
      const draft = structuredClone(database);
      const next = change(draft) ?? draft;
      const problem = databaseError(next);
      if (problem) throw new Error(problem);
      const record = JSON.stringify(next);
      storage.setItem(DATABASE_KEY, record);
      savedRecord = record;
      database = next;
    });
  } catch {
    return "Изменения не сохранены. Проверьте доступ к хранилищу и повторите попытку.";
  }
  return error;
}

function rememberProject(id) {
  selectedProjectId = id;
  try {
    storage.setItem(PROJECT_PREFERENCE, id ?? "");
    if (!readOnly) showMessage($("storage-notice"), "");
  } catch {
    if (!readOnly) {
      showMessage($("storage-notice"), "Не удалось запомнить выбранный проект для следующего открытия.");
    }
  }
}

function projectLabel(project) {
  const sameName = database.projects.filter(({ archived, name }) => archived === project.archived && name === project.name);
  const sameClient = sameName.filter(({ client }) => client === project.client);
  const client = sameName.length > 1 && project.client ? ` · ${project.client}` : "";
  const number = sameClient.length > 1 ? ` · № ${database.projects.indexOf(project) + 1}` : "";
  return `${project.name}${client}${number}`;
}

function personLabel(person) {
  if (database.people.filter(({ name }) => name === person.name).length < 2) return person.name;
  return `${person.name} · № ${database.people.indexOf(person) + 1}`;
}

function renderProject() {
  const projects = database.projects.filter(({ archived }) => archived === viewingArchive);
  const project = projects.find(({ id }) => id === visibleProjectId()) ?? projects[0];
  if (viewingArchive) archivedProjectId = project?.id;
  else selectedProjectId = project?.id;

  $("show-archive").textContent = viewingArchive ? "К действующим проектам" : "Архив";
  $("project-picker-label").textContent = viewingArchive ? "Проект в архиве" : "Текущий проект";
  $("new-project").hidden = readOnly || viewingArchive;
  $("edit-project").hidden = readOnly || viewingArchive;
  $("new-task").hidden = readOnly || viewingArchive;
  $("archive-project").hidden = readOnly || viewingArchive || project?.status !== "completed";
  $("restore-project").hidden = readOnly || !viewingArchive;
  $("empty-projects").hidden = viewingArchive || Boolean(project);
  $("empty-archive").hidden = !viewingArchive || Boolean(project);
  $("project-picker").hidden = !project;
  $("selected-project").hidden = !project;
  if (!project) return;

  const select = $("project-select");
  select.replaceChildren(...projects.map((item) =>
    new Option(`${projectLabel(item)} (${PROJECT_STATUSES[item.status]})`, item.id)));
  select.value = project.id;
  $("card-name").textContent = project.name;
  $("card-client").textContent = project.client || "—";
  $("card-goal").textContent = project.goal || "—";
  $("card-status").textContent = PROJECT_STATUSES[project.status];
  const owner = database.people.find(({ id }) => id === project.ownerId);
  $("card-owner").textContent = owner ? personLabel(owner) : "Не назначен";
  renderTasks(project.id);
  renderGantt(project.id);
}

function visibleProjectId() {
  return viewingArchive ? archivedProjectId : selectedProjectId;
}

function showProjects(archive, focus = false) {
  if (saving || editor) return;
  const changed = viewingArchive !== archive;
  viewingArchive = archive;
  showMessage($("archive-error"), "");
  if (changed) {
    $("task-list-content").hidden = true;
    $("toggle-tasks").setAttribute("aria-expanded", "false");
  }
  selectSection("project", focus);
}

async function changeArchive(archived) {
  if (saving || editor || readOnly) return;
  const project = database.projects.find(({ id }) => id === visibleProjectId());
  if (!project || project.status !== "completed" || project.archived === archived) return;

  saving = true;
  showMessage($("archive-error"), "");
  const button = $(archived ? "archive-project" : "restore-project");
  button.disabled = true;
  const error = await write((next) => {
    next.projects.find(({ id }) => id === project.id).archived = archived;
  });
  button.disabled = false;
  saving = false;
  if (error) {
    showMessage($("archive-error"), error);
    button.focus();
    return;
  }

  if (archived && calendarProjectId === project.id) calendarProjectId = "";
  const firstActive = database.projects.find((item) => !item.archived);
  rememberProject(archived ? firstActive?.id : project.id);
  showProjects(false, true);
}

function projectTasks(projectId) {
  return database.tasks.filter((task) => task.projectId === projectId);
}

function localToday() {
  const date = new Date();
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function displayDate(date) {
  const [year, month, day] = date.split("-");
  return `${day}.${month}.${year}`;
}

function dayNumber(date) {
  return Date.parse(date) / DAY_MS;
}

function dateAtDay(day) {
  return new Date(day * DAY_MS).toISOString().split("T")[0].replace(/^\+0*/, "");
}

function calendarDateRange(startDay, endDay) {
  return `${displayDate(dateAtDay(startDay))} — ${displayDate(dateAtDay(endDay))}`;
}

function monday(date) {
  const day = dayNumber(date);
  const weekday = new Date(day * DAY_MS).getUTCDay();
  return day - (weekday + 6) % 7;
}

function fullSchedule({ startDate, endDate }) {
  return startDate !== null && endDate !== null;
}

function taskButton(task, label = task.name) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.dataset.taskId = task.id;
  button.addEventListener("click", () => openEditor("task", task, button));
  return button;
}

function renderTasks(projectId) {
  const tasks = projectTasks(projectId);
  $("task-count").textContent = `(${tasks.length})`;
  $("empty-tasks").hidden = tasks.length > 0;
  $("task-list").replaceChildren(...tasks.map((task) => {
    const row = document.createElement("li");
    row.className = "task-row";
    const title = taskButton(task);
    title.className = "task-link";
    const details = document.createElement("dl");
    details.className = "task-details";
    function addDetail(label, value) {
      const term = document.createElement("dt");
      term.textContent = label;
      const description = document.createElement("dd");
      description.textContent = value;
      details.append(term, description);
    }
    if (task.startDate) addDetail("Начало", displayDate(task.startDate));
    if (task.endDate) addDetail("Окончание", displayDate(task.endDate));
    const assignee = database.people.find(({ id }) => id === task.assigneeId);
    if (assignee) addDetail("Основной исполнитель", personLabel(assignee));
    const coAssignees = task.coAssigneeIds.map((id) => database.people.find((person) => person.id === id));
    if (coAssignees.length) addDetail("Соисполнители", coAssignees.map(personLabel).join(", "));
    row.append(title, taskStatus(task), details);
    return row;
  }));
}

function taskStatus(task) {
  const status = document.createElement("div");
  status.className = "task-status";
  status.append(TASK_STATUSES[task.status]);
  const overdue = document.createElement("span");
  overdue.className = "overdue";
  overdue.textContent = "Просрочена";
  overdue.dataset.due = task.status === "done" ? "" : task.endDate ?? "";
  updateOverdue(overdue);
  status.append(overdue);
  return status;
}

function updateOverdue(tag) {
  tag.hidden = !tag.dataset.due || tag.dataset.due >= today;
}

function refreshToday() {
  const date = localToday();
  if (date === today) return;
  today = date;
  document.querySelectorAll("[data-due]").forEach(updateOverdue);
  document.querySelectorAll("[data-gantt-day]").forEach(markToday);
}

function markToday(cell) {
  const current = Number(cell.dataset.ganttDay) === dayNumber(today);
  cell.classList.toggle("gantt-current", current);
  if (cell.tagName === "TH") {
    if (current) cell.setAttribute("aria-current", "date");
    else cell.removeAttribute("aria-current");
  }
}

function markGanttDay(cell, day, column) {
  cell.dataset.ganttDay = day;
  cell.classList.toggle("gantt-weekend", column % 7 >= 5);
  markToday(cell);
}

function renderGantt(projectId) {
  const tasks = projectTasks(projectId).filter(fullSchedule);
  const earliest = tasks.reduce((first, task) => task.startDate < first ? task.startDate : first, "9999-12-31");
  const firstDay = ganttWeeks.get(projectId) ?? monday(tasks.length ? earliest : today);
  ganttWeeks.set(projectId, firstDay);
  $("gantt-empty").hidden = tasks.length > 0;
  $("gantt-earlier").disabled = firstDay <= monday("0001-01-01");
  $("gantt-later").disabled = firstDay >= monday("9999-12-31");
  const header = document.createElement("tr");
  const taskHeading = document.createElement("th");
  taskHeading.scope = "col";
  taskHeading.textContent = "Задача";
  header.append(taskHeading);
  for (let column = 0; column < GANTT_DAYS; column += 1) {
    const day = firstDay + column;
    const heading = document.createElement("th");
    heading.scope = "col";
    heading.dataset.date = dateAtDay(day);
    const [, month, dayOfMonth] = heading.dataset.date.split("-");
    heading.title = displayDate(heading.dataset.date);
    heading.textContent = `${dayOfMonth}.${month}`;
    markGanttDay(heading, day, column);
    header.append(heading);
  }
  $("gantt-head").replaceChildren(header);
  $("gantt-body").replaceChildren(...tasks.map((task) => ganttRow(task, firstDay)));
  $("gantt-range").textContent = `${header.children[1].title} — ${header.lastElementChild.title}`;
  const scroll = $("gantt-scroll");
  if (scroll.dataset.projectId !== projectId) {
    scroll.scrollLeft = 0;
    $("gantt-date").value = "";
  }
  scroll.dataset.projectId = projectId;
}

function ganttRow(task, firstDay) {
  const row = document.createElement("tr");
  const name = document.createElement("th");
  name.scope = "row";
  const title = taskButton(task);
  title.className = "task-link";
  name.append(title);
  const dates = document.createElement("td");
  dates.colSpan = GANTT_DAYS;
  const track = document.createElement("div");
  track.className = "gantt-track";
  for (let column = 0; column < GANTT_DAYS; column += 1) {
    const cell = document.createElement("span");
    cell.style.gridColumn = column + 1;
    cell.setAttribute("aria-hidden", "true");
    markGanttDay(cell, firstDay + column, column);
    track.append(cell);
  }
  const start = Math.max(0, dayNumber(task.startDate) - firstDay);
  const end = Math.min(GANTT_DAYS - 1, dayNumber(task.endDate) - firstDay);
  if (start <= end) {
    const bar = taskButton(task, "");
    bar.className = "gantt-bar";
    bar.style.gridColumn = `${start + 1} / ${end + 2}`;
    bar.title = `${task.name} · ${displayDate(task.startDate)} — ${displayDate(task.endDate)}`;
    bar.setAttribute("aria-label", bar.title);
    track.append(bar);
  }
  dates.append(track);
  row.append(name, dates);
  return row;
}

function showGanttWeek(firstDay) {
  const projectId = visibleProjectId();
  ganttWeeks.set(projectId, boundedWeek(firstDay));
  renderGantt(projectId);
  $("gantt-scroll").scrollLeft = 0;
}

function moveGanttWindow(firstDay) {
  $("gantt-date").value = "";
  showGanttWeek(firstDay);
}

function boundedWeek(firstDay) {
  return Math.max(monday("0001-01-01"), Math.min(monday("9999-12-31"), firstDay));
}

function renderCalendar() {
  calendarWeek ??= monday(today);
  const projectSelect = $("calendar-project");
  const personSelect = $("calendar-person");
  const projects = database.projects.filter(({ archived }) => !archived);
  if (!projects.some(({ id }) => id === calendarProjectId)) calendarProjectId = "";
  if (!database.people.some(({ id }) => id === calendarPersonId)) calendarPersonId = "";
  projectSelect.replaceChildren(new Option("Все проекты", ""), ...projects.map((project) =>
    new Option(projectLabel(project), project.id)));
  projectSelect.value = calendarProjectId;
  personSelect.replaceChildren(new Option("Выберите исполнителя", ""), ...database.people.map((person) =>
    new Option(personLabel(person), person.id)));
  personSelect.value = calendarPersonId;
  personSelect.disabled = database.people.length === 0;
  $("calendar-no-people").hidden = database.people.length > 0;
  $("calendar-no-person").hidden = !database.people.length || Boolean(calendarPersonId);
  $("calendar-earlier").disabled = calendarWeek <= monday("0001-01-01");
  $("calendar-later").disabled = calendarWeek >= monday("9999-12-31");
  $("calendar-range").textContent = calendarDateRange(calendarWeek, calendarWeek + 6);
  const days = $("calendar-days");
  days.hidden = !calendarPersonId;
  if (days.hidden) {
    days.replaceChildren();
    return;
  }

  const included = projects.filter(({ id }) => !calendarProjectId || id === calendarProjectId);
  const order = new Map(included.map(({ id }, index) => [id, index]));
  const scheduled = database.tasks.filter((task) =>
    order.has(task.projectId) && fullSchedule(task)
    && (task.assigneeId === calendarPersonId || task.coAssigneeIds.includes(calendarPersonId))
    && dayNumber(task.startDate) <= calendarWeek + 6 && dayNumber(task.endDate) >= calendarWeek);
  scheduled.sort((a, b) => a.startDate.localeCompare(b.startDate) || order.get(a.projectId) - order.get(b.projectId));
  const labels = new Map(included.map((project) => [project.id, projectLabel(project)]));
  days.replaceChildren(...WEEK_DAYS.map((name, offset) => {
    const day = calendarWeek + offset;
    const entries = scheduled.filter(({ startDate, endDate }) => dayNumber(startDate) <= day && day <= dayNumber(endDate));
    return calendarDay(dateAtDay(day), name, offset >= 5, entries, labels);
  }));
}

function calendarDay(day, weekday, weekend, tasks, labels) {
  const card = document.createElement("article");
  card.className = "panel calendar-day";
  card.classList.toggle("calendar-weekend", weekend);
  card.dataset.date = day;
  const title = document.createElement("h3");
  title.textContent = weekday;
  const time = document.createElement("time");
  time.dateTime = day;
  time.textContent = displayDate(day);
  const count = document.createElement("p");
  count.className = "calendar-count";
  count.textContent = `Задач: ${tasks.length}`;
  const header = document.createElement("header");
  header.append(title, time, count);
  card.append(header);
  if (!tasks.length) {
    const empty = document.createElement("p");
    empty.className = "calendar-empty";
    empty.textContent = "Нет задач";
    card.append(empty);
    return card;
  }

  const list = document.createElement("ul");
  list.className = "calendar-entries";
  for (const task of tasks) {
    const item = document.createElement("li");
    const button = taskButton(task);
    button.className = "task-link";
    const project = document.createElement("p");
    project.className = "calendar-project-name";
    project.textContent = labels.get(task.projectId);
    item.append(button, project, taskStatus(task));
    list.append(item);
  }
  card.append(list);
  return card;
}

function showPeopleFeedback(message = "", assignments = []) {
  $("people-feedback").hidden = !message;
  $("people-message").textContent = message;
  $("person-assignments").replaceChildren(...assignments.map(({ text }) => {
    const item = document.createElement("li");
    item.textContent = text;
    return item;
  }));
}

function renderPeople() {
  $("empty-people").hidden = database.people.length > 0;
  $("people-list").replaceChildren(...database.people.map((person) => {
    const row = document.createElement("li");
    row.className = "person-row";
    const name = document.createElement("span");
    name.textContent = personLabel(person);
    row.append(name);
    if (!readOnly) {
      const actions = document.createElement("div");
      actions.className = "actions";
      const rename = document.createElement("button");
      rename.type = "button";
      rename.textContent = "Переименовать";
      rename.setAttribute("aria-label", `Переименовать ${name.textContent}`);
      rename.addEventListener("click", () => openEditor("person", person, rename));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Удалить";
      remove.setAttribute("aria-label", `Удалить ${name.textContent}`);
      remove.addEventListener("click", () => removePerson(person));
      actions.append(rename, remove);
      row.append(actions);
    }
    return row;
  }));
}

function renderData() {
  $("download-backup").disabled = !storage || !database;
  $("backup-file").disabled = !storage || readOnly;
}

function downloadBackup() {
  if (!storage || !database || saving) return;
  showMessage($("data-error"), "");
  let latest;
  try {
    latest = readDatabase(storage.getItem(DATABASE_KEY));
  } catch {
    showMessage($("data-error"), "Не удалось прочитать сохранённые данные для копии.");
    return;
  }
  const json = JSON.stringify(backupData(latest), null, 2) + "\n";
  const url = URL.createObjectURL(new Blob([json], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.hidden = true;
  link.href = url;
  link.download = `planner-backup-${localToday()}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function clearRestore() {
  pendingRestore = undefined;
  $("backup-file").value = "";
  $("restore-review").hidden = true;
  showMessage($("data-error"), "");
}

async function reviewBackup(event) {
  if (!storage || readOnly || saving) return;
  const file = event.target.files[0];
  if (!file) {
    clearRestore();
    return;
  }
  const selection = { data: null };
  pendingRestore = selection;
  $("restore-review").hidden = true;
  showMessage($("data-error"), "");
  let value;
  try {
    const bytes = await file.arrayBuffer();
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    if (pendingRestore === selection) {
      clearRestore();
      showMessage($("data-error"), "Не удалось прочитать файл как JSON в кодировке UTF-8.");
    }
    return;
  }
  if (pendingRestore !== selection) return;
  const problem = databaseError(value);
  if (problem) {
    clearRestore();
    showMessage($("data-error"), problem);
    return;
  }

  selection.data = backupData(value);
  const summary = $("restore-summary");
  summary.textContent = `${file.name} — проектов в копии ${value.projects.length}, задач ${value.tasks.length}.`;
  $("restore-review").hidden = false;
  summary.focus();
}

async function restoreBackup() {
  if (!storage || readOnly || saving || !pendingRestore?.data) return;
  saving = true;
  showMessage($("data-error"), "");
  const controls = ["backup-file", "restore-cancel", "restore-confirm", "download-backup"];
  for (const id of controls) $(id).disabled = true;
  const replacement = pendingRestore.data;
  const error = await write(() => replacement);
  saving = false;
  for (const id of controls) $(id).disabled = false;
  renderData();
  if (error) {
    showMessage($("data-error"), error);
    $("restore-confirm").focus();
    return;
  }

  clearRestore();
  archivedProjectId = undefined;
  calendarPersonId = "";
  calendarProjectId = "";
  calendarWeek = undefined;
  ganttWeeks.clear();
  rememberProject(database.projects.find(({ archived }) => !archived)?.id);
  showProjects(false, true);
  $("gantt-date").value = "";
  $("gantt-scroll").scrollLeft = 0;
}

function selectSection(section, focus = false) {
  if (editor || saving) return;
  if (!database) section = "data";
  if (currentSection === "data" && section !== "data") clearRestore();
  currentSection = section;
  for (const id of SECTIONS) {
    $(id).hidden = id !== section;
    const button = $(`show-${id}`);
    button.disabled = !database && id !== "data";
    if (id === section) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  refreshToday();
  showPeopleFeedback();
  if (section === "project") renderProject();
  else if (section === "calendar") renderCalendar();
  else if (section === "people") renderPeople();
  else renderData();
  if (focus) {
    if (section === "project") {
      const target = visibleProjectId() ? "project-select" : readOnly || viewingArchive ? "show-archive" : "new-project";
      $(target).focus();
    } else {
      const heading = $(`${section}-heading`);
      heading.tabIndex = -1;
      heading.focus();
    }
  }
}

function openEditor(kind, record, trigger) {
  if (editor || saving) return;
  const projectId = kind === "task" ? record?.projectId ?? visibleProjectId() : null;
  const archived = kind === "project" ? viewingArchive : database.projects.some(({ id, archived }) =>
    id === projectId && archived);
  const locked = readOnly || archived;
  if (locked && (kind !== "task" || !record)) return;
  refreshToday();
  editor = { kind, id: record?.id, trigger, projectId, locked };
  const form = $(`${kind}-form`);
  form.reset();
  showMessage($(`${kind}-error`), "");
  clearNameError(kind);
  form.elements.name.value = record?.name ?? "";
  if (kind === "project") {
    $("project-form-title").textContent = record ? "Редактирование проекта" : "Новый проект";
    form.elements.client.value = record?.client ?? "";
    form.elements.goal.value = record?.goal ?? "";
    form.elements.status.value = record?.status ?? "planned";
    $("project-start-field").hidden = Boolean(record);
    const owners = database.people.map((person) => new Option(personLabel(person), person.id));
    form.elements.ownerId.replaceChildren(new Option("Не назначен", ""), ...owners);
    form.elements.ownerId.value = record?.ownerId ?? "";
  } else if (kind === "task") {
    fillTaskForm(record, locked);
  } else {
    $("person-form-title").textContent = record ? "Переименование исполнителя" : "Добавление исполнителя";
  }
  $(kind === "task" ? currentSection : `${currentSection}-content`).hidden = true;
  if (kind === "person") $("new-person").hidden = true;
  for (const id of SECTIONS) $(`show-${id}`).disabled = true;
  form.hidden = false;
  if (touchInput.matches) {
    const heading = form.querySelector("h2");
    heading.tabIndex = -1;
    heading.focus();
  } else {
    (locked ? $("cancel-task") : form.elements.name).focus();
  }
}

function closeEditor(saved = false, taskId) {
  const { kind, trigger, projectId } = editor;
  editor = null;
  $(`${kind}-form`).hidden = true;
  $(kind === "task" ? currentSection : `${currentSection}-content`).hidden = false;
  if (kind === "person") $("new-person").hidden = readOnly;
  for (const id of SECTIONS) $(`show-${id}`).disabled = false;

  let focusTarget = trigger;
  if (saved && kind === "project") {
    renderProject();
    focusTarget = $("edit-project");
  }
  if (saved && kind === "person") {
    showPeopleFeedback();
    renderPeople();
    focusTarget = $("new-person");
  }
  if (saved && kind === "task") {
    const day = trigger.closest(".calendar-day")?.dataset.date;
    if (currentSection === "calendar") {
      renderCalendar();
      const buttons = [...$("calendar-days").querySelectorAll("[data-task-id]")];
      focusTarget = buttons.find((button) => button.dataset.taskId === taskId && button.closest(".calendar-day").dataset.date === day)
        ?? buttons.find((button) => button.dataset.taskId === taskId) ?? $("calendar-person");
    } else {
      const fromGantt = trigger.closest("#gantt-scroll");
      renderTasks(projectId);
      renderGantt(projectId);
      const container = fromGantt ? $("gantt-scroll") : $("task-list");
      const taskButton = [...container.querySelectorAll("[data-task-id]")]
        .find((button) => button.dataset.taskId === taskId);
      focusTarget = (fromGantt || !$("task-list-content").hidden) && taskButton ? taskButton : $("new-task");
    }
  }
  focusTarget.focus();
}

function clearNameError(kind) {
  $(`${kind}-name`).removeAttribute("aria-invalid");
  showMessage($(`${kind}-name-error`), "");
}

async function saveEditor(event) {
  event.preventDefault();
  if (!editor || saving || editor.locked) return;
  const { kind, id, projectId } = editor;
  const form = event.currentTarget;
  const formData = new FormData(form);
  const fields = Object.fromEntries(formData);
  const name = fields.name.trim();
  if (!name) {
    const input = $(`${kind}-name`);
    input.setAttribute("aria-invalid", "true");
    showMessage($(`${kind}-name-error`), NAME_ERRORS[kind]);
    input.focus();
    return;
  }

  const recordId = id ?? crypto.randomUUID();
  const record = { id: recordId, name };
  if (kind === "project") {
    Object.assign(record, {
      client: fields.client.trim(),
      goal: fields.goal.trim(),
      ownerId: fields.ownerId || null,
      status: fields.status,
      archived: false,
    });
  }

  let firstScheduledTask = false;
  if (kind === "task") {
    if (fields.startDate && fields.endDate && fields.endDate < fields.startDate) {
      $("task-end").setAttribute("aria-invalid", "true");
      showMessage($("task-end-error"), "Дата окончания должна быть не раньше даты начала.");
      $("task-end").focus();
      return;
    }
    Object.assign(record, {
      projectId,
      description: fields.description.trim(),
      startDate: fields.startDate || null,
      endDate: fields.endDate || null,
      status: fields.status,
      assigneeId: fields.assigneeId || null,
      coAssigneeIds: formData.getAll("coAssigneeIds"),
    });
    firstScheduledTask = fullSchedule(record) && !projectTasks(projectId).some(fullSchedule);
  }

  saving = true;
  const fieldset = form.querySelector("fieldset");
  fieldset.disabled = true;
  const error = await write((next) => {
    const collection = { project: "projects", task: "tasks", person: "people" }[kind];
    const records = next[collection];
    if (id) Object.assign(records.find((item) => item.id === id), record);
    else records.push(record);
    if (kind === "project" && !id && fields.start === "template") {
      next.tasks.push(...templateTasks(recordId));
    }
  });
  fieldset.disabled = false;
  saving = false;
  if (error) {
    showMessage($(`${kind}-error`), error);
    form.querySelector('button[type="submit"]').focus();
    return;
  }
  if (kind === "project") rememberProject(recordId);
  if (firstScheduledTask) ganttWeeks.set(projectId, monday(record.startDate));
  closeEditor(true, recordId);
}

function templateTasks(projectId) {
  return TEMPLATE_STAGES.map(([period, name, consulting, client, result]) => ({
    id: crypto.randomUUID(),
    projectId,
    name,
    description: [
      `Срок по плану: ${period}`, `Консалтинг: ${consulting}`, `Заказчик: ${client}`, `Результат: ${result}`,
    ].join("\n"),
    startDate: null,
    endDate: null,
    status: "planned",
    assigneeId: null,
    coAssigneeIds: [],
  }));
}

function fillTaskForm(task, locked) {
  const form = $("task-form");
  $("task-form-title").textContent = task ? "Карточка задачи" : "Новая задача";
  $("task-fields").disabled = locked;
  $("cancel-task").textContent = locked ? "Закрыть" : "Отмена";
  $("save-task").hidden = locked;
  $("delete-task").hidden = !task || locked;
  form.elements.description.value = task?.description ?? "";
  form.elements.startDate.value = task?.startDate ?? "";
  form.elements.endDate.value = task?.endDate ?? "";
  form.elements.status.value = task?.status ?? "planned";
  form.elements.assigneeId.replaceChildren(new Option("Не назначен", ""), ...database.people.map((person) =>
    new Option(personLabel(person), person.id)));
  form.elements.assigneeId.value = task?.assigneeId ?? "";
  renderCoAssignees(task?.coAssigneeIds ?? []);
  updateTaskDates();
}

function renderCoAssignees(checkedIds) {
  const assigneeId = $("task-assignee").value;
  const people = database.people.filter(({ id }) => id !== assigneeId);
  $("task-no-co-assignees").hidden = people.length > 0;
  $("task-co-assignees").replaceChildren(...people.map((person) => {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.name = "coAssigneeIds";
    checkbox.value = person.id;
    checkbox.checked = checkedIds.includes(person.id);
    label.append(checkbox, personLabel(person));
    return label;
  }));
}

function updateTaskDates() {
  $("task-end").removeAttribute("aria-invalid");
  showMessage($("task-end-error"), "");
  const tag = $("task-overdue");
  tag.dataset.due = $("task-status").value === "done" ? "" : $("task-end").value;
  updateOverdue(tag);
}

async function removeTask() {
  if (editor?.kind !== "task" || !editor.id || saving || editor.locked) return;
  const task = database.tasks.find(({ id }) => id === editor.id);
  if (!window.confirm(`Удалить задачу «${task.name}»?`)) return;
  saving = true;
  const fieldset = $("task-form").querySelector("fieldset");
  fieldset.disabled = true;
  const error = await write((next) => {
    next.tasks = next.tasks.filter(({ id }) => id !== task.id);
  });
  fieldset.disabled = false;
  saving = false;
  if (error) {
    showMessage($("task-error"), error);
    $("delete-task").focus();
    return;
  }
  closeEditor(true);
}

function personAssignments(id) {
  const assignments = [];
  for (const project of database.projects) {
    const { archived } = project;
    const label = `${projectLabel(project)}${archived ? " (архив)" : ""}`;
    if (project.ownerId === id) assignments.push({ text: `Проект «${label}» — ответственный`, archived });
    for (const task of database.tasks) {
      if (task.projectId === project.id && (task.assigneeId === id || task.coAssigneeIds.includes(id))) {
        assignments.push({ text: `Проект «${label}», задача «${task.name}»`, archived });
      }
    }
  }
  return assignments;
}

async function removePerson(person) {
  if (saving || editor || readOnly) return;
  showPeopleFeedback();
  const assignments = personAssignments(person.id);
  if (assignments.length) {
    const hint = assignments.some(({ archived }) => archived)
      ? " Для правки назначений в архивном проекте сначала верните его из архива." : "";
    showPeopleFeedback(`Исполнитель назначен. Снимите назначения перед удалением.${hint}`, assignments);
    return;
  }
  if (!window.confirm(`Удалить исполнителя «${personLabel(person)}»?`)) return;
  saving = true;
  const error = await write((next) => {
    next.people = next.people.filter(({ id }) => id !== person.id);
  });
  saving = false;
  if (error) {
    showPeopleFeedback(error);
    return;
  }
  if (calendarPersonId === person.id) calendarPersonId = "";
  renderPeople();
  $("new-person").focus();
}

$("home").addEventListener("click", (event) => {
  event.preventDefault();
  showProjects(false, true);
});
$("show-project").addEventListener("click", () => showProjects(false, true));
$("show-calendar").addEventListener("click", () => selectSection("calendar", true));
$("show-people").addEventListener("click", () => selectSection("people", true));
$("show-data").addEventListener("click", () => selectSection("data", true));
$("download-backup").addEventListener("click", downloadBackup);
$("backup-file").addEventListener("change", reviewBackup);
$("restore-confirm").addEventListener("click", restoreBackup);
$("restore-cancel").addEventListener("click", () => {
  clearRestore();
  $("backup-file").focus();
});
$("show-archive").addEventListener("click", () => showProjects(!viewingArchive, true));
$("archive-project").addEventListener("click", () => changeArchive(true));
$("restore-project").addEventListener("click", () => changeArchive(false));
$("project-select").addEventListener("change", (event) => {
  if (saving) {
    event.target.value = visibleProjectId();
    return;
  }
  showMessage($("archive-error"), "");
  if (viewingArchive) archivedProjectId = event.target.value;
  else rememberProject(event.target.value);
  renderProject();
});
$("edit-project").addEventListener("click", (event) => {
  const project = database.projects.find(({ id }) => id === selectedProjectId);
  openEditor("project", project, event.currentTarget);
});
$("task-assignee").addEventListener("change", () => {
  const checked = [...$("task-co-assignees").querySelectorAll(":checked")];
  renderCoAssignees(checked.map(({ value }) => value));
});
for (const id of ["task-start", "task-end", "task-status"]) {
  $(id).addEventListener("input", updateTaskDates);
}
$("delete-task").addEventListener("click", removeTask);
$("toggle-tasks").addEventListener("click", (event) => {
  const list = $("task-list-content");
  list.hidden = !list.hidden;
  event.currentTarget.setAttribute("aria-expanded", String(!list.hidden));
});
$("gantt-earlier").addEventListener("click", () => moveGanttWindow(ganttWeeks.get(visibleProjectId()) - GANTT_DAYS));
$("gantt-later").addEventListener("click", () => moveGanttWindow(ganttWeeks.get(visibleProjectId()) + GANTT_DAYS));
$("gantt-today").addEventListener("click", () => {
  refreshToday();
  moveGanttWindow(monday(today));
});
$("gantt-date").addEventListener("change", (event) => {
  const date = event.target.value;
  if (date && isDateOrEmpty(date)) showGanttWeek(monday(date));
});
$("calendar-person").addEventListener("change", (event) => {
  calendarPersonId = event.target.value;
  renderCalendar();
});
$("calendar-project").addEventListener("change", (event) => {
  calendarProjectId = event.target.value;
  renderCalendar();
});
$("calendar-earlier").addEventListener("click", () => {
  calendarWeek = boundedWeek(calendarWeek - 7);
  renderCalendar();
});
$("calendar-later").addEventListener("click", () => {
  calendarWeek = boundedWeek(calendarWeek + 7);
  renderCalendar();
});
$("calendar-today").addEventListener("click", () => {
  refreshToday();
  calendarWeek = monday(today);
  renderCalendar();
});
$("calendar-people-link").addEventListener("click", (event) => {
  event.preventDefault();
  selectSection("people", true);
});
window.addEventListener("focus", refreshToday);
document.addEventListener("visibilitychange", refreshToday);
setInterval(refreshToday, 1000);

for (const kind of ["project", "person", "task"]) {
  $(`new-${kind}`).addEventListener("click", (event) => openEditor(kind, null, event.currentTarget));
  $(`cancel-${kind}`).addEventListener("click", () => closeEditor());
  $(`${kind}-name`).addEventListener("input", () => clearNameError(kind));
  $(`${kind}-name`).addEventListener("invalid", () => {
    $(`${kind}-name`).setAttribute("aria-invalid", "true");
    showMessage($(`${kind}-name-error`), NAME_ERRORS[kind]);
  });
  $(`${kind}-form`).addEventListener("submit", saveEditor);
}

load();
$("new-person").hidden = readOnly;
selectSection("project");
