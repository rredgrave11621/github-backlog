import { byId, escapeHtml } from "../../core/dom.js";

export const calendarSeverities = ["new", "warn", "crit", "nuke"];

function calendarMonthLabel(month, timeZone) {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone })
    .format(new Date(Date.UTC(year, monthNumber - 1, 15, 12)));
}

export function calendarPeriodLabel(month, view, timeZone) {
  const [year, monthNumber] = month.split("-").map(Number);
  if (view === "yearly") return String(year);
  if (view === "quarterly") return `Q${Math.floor((monthNumber - 1) / 3) + 1} ${year}`;
  return calendarMonthLabel(month, timeZone);
}

export function calendarPeriodMonth(month, view) {
  const [year, monthNumber] = month.split("-").map(Number);
  const normalizedMonth = view === "yearly" ? 1 : view === "quarterly" ? Math.floor((monthNumber - 1) / 3) * 3 + 1 : monthNumber;
  return `${year}-${String(normalizedMonth).padStart(2, "0")}`;
}

export function calendarIntensity(value, maximum) {
  if (!value || !maximum) return 0;
  const ratio = value / maximum;
  if (ratio >= .85) return 6;
  if (ratio >= .65) return 5;
  if (ratio >= .45) return 4;
  if (ratio >= .28) return 3;
  if (ratio >= .12) return 2;
  return 1;
}

export function renderYearlyCalendar(report, selection, today, {
  root = byId("calendarHeatmapDays"),
  dateAttribute = "data-calendar-date",
  metricAttribute = "data-calendar-severity"
} = {}) {
  const observed = report.days.filter((day) => day.observed);
  const maximum = Math.max(0, ...observed.map((day) => day.score));
  const firstDate = new Date(`${report.period.startDate}T00:00:00Z`);
  const startOffset = (firstDate.getUTCDay() + 6) % 7;
  const monthHeaders = [];
  let lastMonth = "";
  const cells = report.days.map((day, dayIndex) => {
    const date = new Date(`${day.date}T00:00:00Z`);
    const month = day.date.slice(0, 7);
    const column = Math.floor((dayIndex + startOffset) / 7) + 2;
    const row = ((date.getUTCDay() + 6) % 7) + 2;
    if (month !== lastMonth) {
      monthHeaders.push(`<span class="year-month-head" style="grid-column:${column};grid-row:1">${new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" }).format(date)}</span>`);
      lastMonth = month;
    }
    const future = day.date > today;
    if (!day.observed) return `<span class="year-day-cell missing ${future ? "future" : ""}" style="grid-column:${column};grid-row:${row}" role="gridcell" aria-label="${day.date}: ${future ? "upcoming day" : "no collected snapshot"}"></span>`;
    const selected = selection.selectedDate === day.date;
    const description = `${day.date}: ${day.score} neglect points; ${day.total} total actions`;
    return `<button type="button" class="year-day-cell observed heat-${calendarIntensity(day.score, maximum)} ${selected ? "selected" : ""} ${day.date === today ? "today" : ""}" style="grid-column:${column};grid-row:${row}" ${dateAttribute}="${day.date}" ${metricAttribute}="score" role="gridcell" aria-pressed="${selected}" aria-label="${escapeHtml(description)}" title="${escapeHtml(description)}"></button>`;
  }).join("");
  const weekdayLabels = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label, index) => `<span class="year-weekday" style="grid-column:1;grid-row:${index + 2}">${label}</span>`).join("");
  const weekCount = Math.ceil((report.days.length + startOffset) / 7);
  root.style.setProperty("--calendar-weeks", weekCount);
  return `${monthHeaders.join("")}${weekdayLabels}${cells}`;
}
