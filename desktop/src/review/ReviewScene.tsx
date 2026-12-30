import { host } from "nsh";
import type { Artifact } from "../../../daemon/src/protocol.ts";
import { fixtureTransport } from "../fixture";
import { start } from "../shell";

const artifacts: Artifact[] = [
  { id: "art:plan", path: "plan-v1.md", label: "Plan", kind: "document", rev: 1 },
  { id: "art:plan", path: "plan-v2.md", label: "Plan", kind: "document", rev: 2 },
  { path: "cost.csv", label: "Costs", kind: "table" },
  { path: "missing.md", label: "Missing" },
];
const transport = fixtureTransport({ tasks: [], typing: "", feed: [{
  seq: 1, kind: "domo", at: 0, origin: null, resolved: false, data: null, body: "Delivered", artifacts,
}] });
transport.artifact = async path => {
  if (path === "missing.md") throw Error("Not available");
  if (path === "cost.csv") return new Blob(["Name,Cost\nPens,20\nPaper,4"]);
  return new Blob([path === "plan-v1.md" ? "First draft" : "Final draft"]);
};
const request = transport.request.bind(transport);
let failed = false;
transport.request = async (method, path, body) => {
  if (host.params.fail && path === "/send" && !failed) { failed = true; throw Error("Try again"); }
  return request(method, path, body);
};
start(transport, true);
