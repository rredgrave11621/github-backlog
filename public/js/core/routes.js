export function personLoginFromUrl() {
  const login = new URLSearchParams(window.location.search).get("person")?.trim();
  return login || null;
}

export function updatePersonUrl(login, mode = "replace") {
  const url = new URL(window.location.href);
  if (login) {
    url.pathname = "/members";
    url.searchParams.set("person", login);
  }
  else url.searchParams.delete("person");
  url.searchParams.delete("severity");
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next === current) return;
  window.history[mode === "push" ? "pushState" : "replaceState"]({ person: login || null }, "", url);
}

export function updatePageUrl(page, open, mode = "push") {
  const url = new URL(window.location.href);
  url.pathname = open ? `/${page}` : "/";
  if (page !== "members" || !open) url.searchParams.delete("person");
  if (!open) url.searchParams.delete("org");
  url.hash = "";
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next === current) return;
  window.history[mode === "push" ? "pushState" : "replaceState"]({ page: open ? page : null }, "", url);
}

export function dedicatedPageFromLocation() {
  const pages = new Set(["backlog", "settings", "repository-health", "members", "organization"]);
  const pathPage = window.location.pathname.replace(/^\/+|\/+$/g, "");
  if (personLoginFromUrl()) {
    const url = new URL(window.location.href);
    url.pathname = "/members";
    url.hash = "";
    window.history.replaceState({ page: "members", person: personLoginFromUrl() }, "", url);
    return "members";
  }
  if (pages.has(pathPage)) return pathPage;
  const legacyHashPage = window.location.hash.replace(/^#/, "");
  if (!pages.has(legacyHashPage)) return null;
  const url = new URL(window.location.href);
  url.pathname = `/${legacyHashPage}`;
  url.hash = "";
  window.history.replaceState({ page: legacyHashPage }, "", url);
  return legacyHashPage;
}
