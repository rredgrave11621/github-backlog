import test from "node:test";
import assert from "node:assert/strict";
import { searchDashboard } from "../public/js/features/backlog/dashboard-search.js";

const data = {
  members: [
    { login: "topo-owner", name: "Topo Owner", activity: { status: "active" } },
    { login: "retired-topo", activity: { status: "inactive" } }
  ],
  people: [{
    login: "topo-owner", name: "Topo Owner", neglectScore: 25,
    items: [{ repository: "example/topology-api", number: 12, title: "Repair topology test", url: "https://github.com/example/topology-api/issues/12", level: "crit", age: 31, score: 25 }]
  }],
  repositories: [{ fullName: "example/topology-api", name: "topology-api", language: "Go", visibility: "private" }]
};

test("dashboard search returns grouped people, repositories, and unique work items", () => {
  const result = searchDashboard(data, "topo");
  assert.deepEqual(result.people.map((entry) => entry.login), ["topo-owner"]);
  assert.deepEqual(result.repositories.map((entry) => entry.fullName), ["example/topology-api"]);
  assert.deepEqual(result.items.map((entry) => entry.number), [12]);
  assert.equal(result.total, 3);
});

test("dashboard search hides inactive members and supports multi-token matching", () => {
  assert.equal(searchDashboard(data, "retired topo").people.length, 0);
  assert.equal(searchDashboard(data, "topology test").items[0].title, "Repair topology test");
  assert.deepEqual(searchDashboard(data, "   "), { people: [], repositories: [], items: [], total: 0 });
});
