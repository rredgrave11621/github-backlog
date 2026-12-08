import { buildAnalyticsHistory, calendarQueryWindow } from "./backlog-calendar.mjs";

export { calendarQueryWindow as personHistoryQueryWindow };

export function buildPersonHistory(observations, options) {
  return buildAnalyticsHistory(observations, options, "person");
}

export function buildMonthlyPersonHistory(observations, options) {
  return buildPersonHistory(observations, { ...options, view: "monthly" });
}
