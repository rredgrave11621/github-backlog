import { byId } from "./dom.js";

const fallbackTimezones = [
  "UTC",
  "Asia/Ho_Chi_Minh",
  "Asia/Bangkok",
  "Asia/Jakarta",
  "Asia/Kuala_Lumpur",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Kolkata",
  "Australia/Sydney",
  "Europe/London",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles"
];

export function populateTimezoneOptions(selectedTimezone, selectId = "scheduleTimezone") {
  const select = byId(selectId);
  if (!select) return;
  let available = fallbackTimezones;
  try {
    if (typeof Intl.supportedValuesOf === "function") available = Intl.supportedValuesOf("timeZone");
  } catch {}
  const timezones = [...new Set([selectedTimezone, "UTC", ...available].filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
  select.replaceChildren(...timezones.map((timezone) => {
    const option = document.createElement("option");
    option.value = timezone;
    option.textContent = timezone.replaceAll("_", " ");
    return option;
  }));
  select.value = selectedTimezone;
}
