import { monthInTimeZone } from "./dates.js";
import { personLoginFromUrl } from "./routes.js";

export const organizationFromUrl = new URLSearchParams(window.location.search).get("org")?.trim() || "";

export function emptyData(source = "loading") {
  return {
    org: organizationFromUrl || localStorage.getItem("backlog-atlas-org") || "GitHub",
    source,
    generatedAt: null,
    people: [],
    members: [],
    membership: { available: false, scope: "unavailable", returned: 0, warning: null },
    summary: {
      neglectScore: 0,
      ghosts: 0,
      nuke: 0,
      zeroTolerance: 0,
      new: 0,
      newActions: 0,
      botTouchedWorkItems: 0,
      botTouchedActions: 0,
      botTouches: 0,
      totalActions: 0,
      uniqueWorkItems: 0
    }
  };
}

export const state = {
  data: emptyData(),
  testHealth: null,
  testHealthAudit: {
    schedule: { enabled: false, time: "02:00", timezone: "Asia/Ho_Chi_Minh", updatedAt: null },
    request: null,
    loaded: false
  },
  containerSecurity: null,
  containerSecurityExpandedPackage: null,
  containerSecurityDetail: null,
  containerScan: {
    schedule: { enabled: true, cooldownHours: 12, updatedAt: null },
    request: null,
    latestResult: null,
    loaded: false
  },
  selectedMemberLogin: personLoginFromUrl(),
  personHistory: {
    login: null,
    month: monthInTimeZone("Asia/Ho_Chi_Minh"),
    view: "monthly",
    timeZone: "Asia/Ho_Chi_Minh",
    data: null,
    loading: false,
    error: null,
    selectedDate: null,
    selectedMetric: "score"
  },
  backlogCalendar: {
    month: monthInTimeZone("Asia/Ho_Chi_Minh"),
    view: "monthly",
    timeZone: "Asia/Ho_Chi_Minh",
    data: null,
    loading: true,
    error: null,
    selectedDate: null,
    selectedSeverity: null
  },
  teamForecasts: { data: null, loading: false, error: null },
  loading: {
    active: true,
    title: "Loading collected report",
    detail: "Reading the newest real GitHub snapshot…"
  },
  schedule: {
    day: "monday",
    time: "09:00",
    timezone: "Asia/Ho_Chi_Minh",
    deliveryArmed: false,
    priorityRemindersEnabled: false,
  },
  googleChat: { webhook: { configured: false, updatedAt: null }, recipients: [], deliveries: [] },
  gmail: { configured: false, senderEmail: null, recipientEmail: null, updatedAt: null },
  cacheHydrated: false,
  reportEtags: { snapshot: null, testHealth: null, containerSecurity: null },
  testHealthFilter: "all",
  containerSecurityFilter: "all",
  repositoryFilter: "all",
  repositorySort: "name",
  selectedRepository: null,
  adminSession: { configured: null, authenticated: false, username: null, deliverySettingsAdminRequired: true },
  organizationSettingsOrg: null,
  filter: "all",
  backlogSort: "neglect",
  search: "",
  org: organizationFromUrl || localStorage.getItem("backlog-atlas-org") || "",
  expandedBuckets: new Set(),
  policy: {
    version: 1,
    severity: {
      warn: { minimumAgeDays: 7, points: 8 },
      crit: { minimumAgeDays: 30, points: 25 },
      nuke: { minimumAgeDays: 90, points: 60 }
    },
    ghost: { multiplier: 1.75 },
    repositories: {
      zeroTolerance: { label: "ZERO tolerance", multiplier: 2 },
      lenient: { label: "Lenient", multiplier: .5 }
    }
  }
};
