import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event, RunActivity, RunInput, Tool } from "@aoa-dev/sdk";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import {
  FRONT_COMPACTION_THRESHOLD,
  classifierReasoning,
  frontCompactionReserveTokens,
  frontCompletion,
  frontRuntime,
} from "../src/front/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function userEvent(id: string, text: string, receivedAt = 1_700_000_000_000): Event {
  return {
    id,
    inboxId: "domo",
    source: "user_message",
    dedupeKey: `k:${id}`,
    receivedAt,
    payload: { type: "user_message", text },
    thread: "canvas:1",
    resume: null,
    trusted: true,
    status: "in_run",
    leaseUntil: null,
    attempts: 1,
    nextAttemptAt: 0,
    run: "run-1",
  };
}

function makeInput(o: {
  runId: string;
  sessionId: string;
  workdir: string;
  ref: string | null;
  resumed: boolean;
  events: Event[];
  tools?: Tool[];
  emit?: (a: RunActivity) => void;
}): RunInput {
  return {
    runId: o.runId,
    session: { id: o.sessionId, resumed: o.resumed, ref: o.ref, workdir: o.workdir },
    events: o.events,
    resident: "",
    tools: o.tools ?? [],
    signal: new AbortController().signal,
    ...(o.emit ? { emit: o.emit } : {}),
  };
}

test("frontRuntime runs prompts, streams text deltas, persists JSONL session, and resumes it", async () => {
  const root = makeTempDir("domo-front-rt-");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const workdir = join(root, "workdir");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });

  const faux = fauxProvider({ provider: "faux-front", models: [{ id: "m1" }] });
  let secondRunMessageCount = 0;
  faux.setResponses([
    fauxAssistantMessage("First reply"),
    (ctx) => {
      secondRunMessageCount = ctx.messages.length;
      return fauxAssistantMessage("Second reply");
    },
  ]);

  const rt = frontRuntime({
    provider: "faux-front",
    modelId: "m1",
    agentDir,
    sessionsDir,
    cwd: workdir,
    systemPrompt: "You are Domo.",
    providers: [faux.provider],
  });

  const deltas: string[] = [];
  const r1 = await rt.run(
    makeInput({
      runId: "run-1",
      sessionId: "sess-1",
      workdir,
      ref: null,
      resumed: false,
      events: [userEvent("e1", "hello")],
      emit: (a) => {
        if (a.kind === "text") deltas.push(a.delta);
      },
    }),
  );

  expect(r1.end).toEqual({ kind: "silent" });
  expect(r1.reply).toBe("First reply");
  expect(deltas.join("")).toBe("First reply");
  expect(r1.sessionRef).toBeDefined();
  expect(existsSync(r1.sessionRef!)).toBe(true);

  const r2 = await rt.run(
    makeInput({
      runId: "run-2",
      sessionId: "sess-1",
      workdir,
      ref: r1.sessionRef!,
      resumed: true,
      events: [userEvent("e2", "follow up", 1_700_000_001_000)],
    }),
  );

  expect(r2.end).toEqual({ kind: "silent" });
  expect(r2.reply).toBe("Second reply");
  expect(r2.sessionRef).toBe(r1.sessionRef);
  expect(secondRunMessageCount).toBeGreaterThanOrEqual(4);
});

test("frontRuntime routes tool invocations through kernel and pauses cleanly on deferred tools", async () => {
  const root = makeTempDir("domo-front-tool-");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const workdir = join(root, "workdir");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });

  const faux = fauxProvider({ provider: "faux-tool", models: [{ id: "m1" }] });
  const seenToolResults: string[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ping", { value: "abc" }, { id: "call_ping" })]),
    (ctx) => {
      for (const m of ctx.messages) {
        if (m.role === "toolResult") {
          seenToolResults.push(m.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
        }
      }
      return fauxAssistantMessage([fauxToolCall("ask_defer", { q: "?" }, { id: "call_defer" })]);
    },
  ]);

  const invoked: { callId: string; args: unknown }[] = [];
  const tools: Tool[] = [
    {
      name: "ping",
      description: "Echoes input.",
      schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      async invoke(callId, args) {
        invoked.push({ callId, args });
        return { status: "ok", output: { pong: (args as { value: string }).value } };
      },
    },
    {
      name: "ask_defer",
      description: "Defers execution.",
      schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      async invoke() {
        return { status: "deferred" };
      },
    },
  ];

  const rt = frontRuntime({
    provider: "faux-tool",
    modelId: "m1",
    agentDir,
    sessionsDir,
    cwd: workdir,
    systemPrompt: "You are Domo.",
    providers: [faux.provider],
  });

  const res = await rt.run(
    makeInput({
      runId: "run-1",
      sessionId: "sess-tool",
      workdir,
      ref: null,
      resumed: false,
      events: [userEvent("e1", "run ping then defer")],
      tools,
    }),
  );

  expect(invoked).toEqual([{ callId: "sess-tool:call_ping", args: { value: "abc" } }]);
  expect(seenToolResults).toEqual(['{"pong":"abc"}']);
  expect(res.end).toEqual({ kind: "deferred", callId: "sess-tool:call_defer" });
  expect(res.sessionRef).toBeDefined();
});

test("frontRuntime loads <agentDir>/skills and AGENTS.md only when loadAgentResources is enabled", async () => {
  const root = makeTempDir("domo-front-res-");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const workdir = join(root, "workdir");
  const skillDir = join(agentDir, "skills", "triage");
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: triage\ndescription: Route front-of-house requests.\n---\n# Triage\n",
  );
  writeFileSync(join(agentDir, "AGENTS.md"), "FRONT_CONTEXT_MARKER");

  const prompts: string[] = [];
  const captureSystem = (providerName: string) => {
    const faux = fauxProvider({ provider: providerName, models: [{ id: "m1" }] });
    faux.setResponses([
      (ctx) => {
        const sys = ctx.messages
          .filter((m) => m.role === "system")
          .map((m) => getSystemMessageText(m) ?? "")
          .join("\n");
        prompts.push(sys);
        return fauxAssistantMessage("ok");
      },
    ]);
    return faux;
  };

  const readTool: Tool = {
    name: "read",
    description: "Read a file.",
    schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async invoke() {
      return { status: "ok", output: "" };
    },
  };

  const f1 = captureSystem("faux-on");
  await frontRuntime({
    provider: "faux-on",
    modelId: "m1",
    agentDir,
    sessionsDir,
    cwd: workdir,
    systemPrompt: "Base prompt.",
    loadAgentResources: true,
    providers: [f1.provider],
  }).run(
    makeInput({
      runId: "r-on",
      sessionId: "s-on",
      workdir,
      ref: null,
      resumed: false,
      events: [userEvent("e-on", "hi")],
      tools: [readTool],
    }),
  );

  const f2 = captureSystem("faux-off");
  await frontRuntime({
    provider: "faux-off",
    modelId: "m1",
    agentDir,
    sessionsDir,
    cwd: workdir,
    systemPrompt: "Base prompt.",
    loadAgentResources: false,
    providers: [f2.provider],
  }).run(
    makeInput({
      runId: "r-off",
      sessionId: "s-off",
      workdir,
      ref: null,
      resumed: false,
      events: [userEvent("e-off", "hi")],
      tools: [readTool],
    }),
  );

  expect(prompts[0]).toContain("triage");
  expect(prompts[0]).toContain("FRONT_CONTEXT_MARKER");
  expect(prompts[1]).not.toContain("triage");
  expect(prompts[1]).not.toContain("FRONT_CONTEXT_MARKER");
});

test("frontRuntime and frontCompletion redact apiKey on failure", async () => {
  const secret = "sk-front-secret-value-12345";
  const root = makeTempDir("domo-front-redact-");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const workdir = join(root, "workdir");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });

  const faux = fauxProvider({ provider: "faux-err", models: [{ id: "m1" }] });
  faux.setResponses([
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: `upstream failed with ${secret}` }),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: `classifier failed with ${secret}` }),
  ]);

  const rt = frontRuntime({
    provider: "faux-err",
    modelId: "m1",
    apiKey: secret,
    agentDir,
    sessionsDir,
    cwd: workdir,
    systemPrompt: "You are Domo.",
    providers: [faux.provider],
  });

  await expect(
    rt.run(
      makeInput({
        runId: "r-err",
        sessionId: "s-err",
        workdir,
        ref: null,
        resumed: false,
        events: [userEvent("e-err", "hi")],
      }),
    ),
  ).rejects.toThrow(/\[redacted\]/);

  const complete = frontCompletion({
    provider: "faux-err",
    modelId: "m1",
    apiKey: secret,
    providers: [faux.provider],
  });
  await expect(complete("sys", "msg")).rejects.toThrow(/\[redacted\]/);
});

test("frontCompletion returns trimmed response text", async () => {
  const faux = fauxProvider({ provider: "faux-cls", models: [{ id: "m1" }] });
  faux.setResponses([fauxAssistantMessage("  allow \n")]);

  const complete = frontCompletion({
    provider: "faux-cls",
    modelId: "m1",
    providers: [faux.provider],
  });
  expect(await complete("Classify command", "<call>ls</call>")).toBe("allow");
});

test("classifierReasoning enables minimal reasoning only on Gemini 2.5 Pro and gemini-pro-latest", () => {
  expect(classifierReasoning({ api: "google-generative-ai", id: "gemini-2.5-pro" })).toBe("minimal");
  expect(classifierReasoning({ api: "google-generative-ai", id: "gemini-pro-latest" })).toBe("minimal");
  expect(classifierReasoning({ api: "google-vertex", id: "gemini-2.5-pro" })).toBe("minimal");
  expect(classifierReasoning({ api: "google-generative-ai", id: "gemini-2.5-flash" })).toBeUndefined();
  expect(classifierReasoning({ api: "google-generative-ai", id: "gemini-3.1-pro-preview" })).toBeUndefined();
  expect(classifierReasoning({ api: "anthropic-messages", id: "gemini-2.5-pro" })).toBeUndefined();
});

test("frontRuntime forwards thinkingLevel to the underlying model stream", async () => {
  const root = makeTempDir("domo-front-think-");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const workdir = join(root, "workdir");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });

  const faux = fauxProvider({ provider: "faux-think", models: [{ id: "m1", reasoning: true }] });
  let seenReasoning: unknown;
  faux.setResponses([
    (_ctx, opts) => {
      seenReasoning = opts?.reasoning;
      return fauxAssistantMessage("done");
    },
  ]);

  const rt = frontRuntime({
    provider: "faux-think",
    modelId: "m1",
    thinkingLevel: "high",
    agentDir,
    sessionsDir,
    cwd: workdir,
    systemPrompt: "You are Domo.",
    providers: [faux.provider],
  });

  await rt.run(
    makeInput({
      runId: "r-think",
      sessionId: "s-think",
      workdir,
      ref: null,
      resumed: false,
      events: [userEvent("e-think", "hi")],
    }),
  );
  expect(seenReasoning).toBe("high");
});

test("frontCompactionReserveTokens caps auto-compaction at 500K and preserves Pi default on smaller windows", () => {
  expect(FRONT_COMPACTION_THRESHOLD).toBe(500_000);
  expect(frontCompactionReserveTokens(1_048_576)).toBe(548_576);
  expect(frontCompactionReserveTokens(1_000_000)).toBe(500_000);
  expect(frontCompactionReserveTokens(516_384)).toBe(16_384);
  expect(frontCompactionReserveTokens(516_385)).toBe(16_385);
  expect(frontCompactionReserveTokens(200_000)).toBe(16_384);
  expect(frontCompactionReserveTokens(128_000)).toBe(16_384);
  expect(frontCompactionReserveTokens(0)).toBe(16_384);
  expect(frontCompactionReserveTokens(-1)).toBe(16_384);
  expect(frontCompactionReserveTokens(Number.NaN)).toBe(16_384);
});

test("frontRuntime auto-compacts a 1M-window model around 500K tokens", async () => {
  const root = makeTempDir("domo-front-compact-");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const workdir = join(root, "workdir");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });

  const faux = fauxProvider({
    provider: "faux-compact",
    models: [{ id: "m1", contextWindow: 1_048_576 }],
  });

  let run3PromptText = "";
  faux.setResponses([
    fauxAssistantMessage("Turn 1 ok"),
    fauxAssistantMessage("Turn 2 ok"),
    fauxAssistantMessage("Compacted history summary"),
    (ctx) => {
      run3PromptText = ctx.messages
        .map((m) =>
          typeof m.content === "string"
            ? m.content
            : m.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
        )
        .join("\n");
      return fauxAssistantMessage("Turn 3 ok");
    },
  ]);

  const rt = frontRuntime({
    provider: "faux-compact",
    modelId: "m1",
    agentDir,
    sessionsDir,
    cwd: workdir,
    systemPrompt: "You are Domo.",
    providers: [faux.provider],
  });

  const turn1Body = `TURN1_MARKER ${"a".repeat(1_050_000)}`;
  const turn2Body = `TURN2_MARKER ${"b".repeat(1_050_000)}`;

  const r1 = await rt.run(
    makeInput({
      runId: "run-1",
      sessionId: "sess-compact",
      workdir,
      ref: null,
      resumed: false,
      events: [userEvent("e1", turn1Body)],
    }),
  );
  expect(r1.reply).toBe("Turn 1 ok");
  const entries1 = readFileSync(r1.sessionRef!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; summary?: string });
  expect(entries1.filter((e) => e.type === "compaction")).toHaveLength(0);

  const r2 = await rt.run(
    makeInput({
      runId: "run-2",
      sessionId: "sess-compact",
      workdir,
      ref: r1.sessionRef!,
      resumed: true,
      events: [userEvent("e2", turn2Body, 1_700_000_001_000)],
    }),
  );
  expect(r2.reply).toBe("Turn 2 ok");
  const entries2 = readFileSync(r2.sessionRef!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; summary?: string });
  const compactions = entries2.filter((e) => e.type === "compaction");
  expect(compactions).toHaveLength(1);
  expect(compactions[0]!.summary).toContain("Compacted history summary");

  const r3 = await rt.run(
    makeInput({
      runId: "run-3",
      sessionId: "sess-compact",
      workdir,
      ref: r2.sessionRef!,
      resumed: true,
      events: [userEvent("e3", "follow up", 1_700_000_002_000)],
    }),
  );
  expect(r3.reply).toBe("Turn 3 ok");
  expect(run3PromptText).toContain("Compacted history summary");
  expect(run3PromptText).not.toContain("TURN1_MARKER");
});
