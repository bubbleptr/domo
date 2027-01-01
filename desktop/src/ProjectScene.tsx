import sample from "../../client/fixtures/project.json";
import type { ProjectDetail, TaskView } from "../../daemon/src/protocol.ts";
import { fixtureTransport } from "./fixture";
import { start } from "./shell";

const detail = sample.detail as ProjectDetail;
const task = sample.task as TaskView;
const projects = [detail,
  { ...detail, id: "proj:docs", name: "Docs", constraintsOffline: true },
  { ...detail, id: "proj:archive", name: "Archive", rootOffline: true, constraintsOffline: true },
];
start(fixtureTransport({ projects, projectStreams: {}, feed: [], typing: "", tasks: [task,
  { ...task, id: "task:12341234", title: "Check links", projectId: "proj:docs", constraintsStatus: "offline", status: "queued", summary: null },
  { ...task, id: "task:12345678", title: "Review migration", constraintsStatus: "truncated", status: "active", summary: null },
] }), true);
