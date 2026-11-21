import type { Transport } from "../src/harnesses/pi/rpc.ts";

export type PiTurnScript = (fake: FakePi, cmd: { message: string }) => Promise<void>;

/** A scripted `pi --mode rpc` transport for unit testing `piRuntime` and `probePi` without spawning a real CLI. */
export class FakePi implements Transport {
  readonly sent: any[] = [];
  readonly uiResponses: any[] = [];
  readonly turns: PiTurnScript[] = [];
  readonly exited: Promise<number | null>;
  models: Array<{ provider: string; id: string }> = [
    { provider: "deepseek", id: "deepseek-flash" },
    { provider: "radius", id: "balanced" },
  ];
  defaultModel: { provider: string; id: string } | null = { provider: "deepseek", id: "deepseek-flash" };
  sessionCounter = 0;
  sessionFile = "/tmp/fake-pi-sessions/sess-1.jsonl";
  messageCount = 0;
  closed = false;

  private exit!: (code: number | null) => void;
  private receive: (line: string) => void = () => {};
  private nextUiId = 0;
  private waitingUi = new Map<string, (resp: any) => void>();
  private watchers: { type: string; resolve: (cmd: any) => void }[] = [];

  constructor() {
    this.exited = new Promise((r) => (this.exit = r));
  }

  send(line: string): void {
    const msg = JSON.parse(line);
    this.sent.push(msg);
    for (const w of this.watchers.filter((w) => w.type === msg.type)) {
      this.watchers.splice(this.watchers.indexOf(w), 1);
      w.resolve(msg);
    }

    if (msg.type === "extension_ui_response") {
      this.uiResponses.push(msg);
      const cb = this.waitingUi.get(msg.id);
      if (cb) {
        this.waitingUi.delete(msg.id);
        cb(msg);
      }
      return;
    }

    queueMicrotask(() => {
      switch (msg.type) {
        case "get_state":
          this.push({
            type: "response",
            id: msg.id,
            command: "get_state",
            success: true,
            data: {
              ...(this.defaultModel ? { model: this.defaultModel } : {}),
              thinkingLevel: "medium",
              isStreaming: false,
              isCompacting: false,
              steeringMode: "one-at-a-time",
              followUpMode: "one-at-a-time",
              sessionFile: this.sessionFile,
              sessionId: `pi-sess-${this.sessionCounter}`,
              autoCompactionEnabled: true,
              messageCount: this.messageCount,
              pendingMessageCount: 0,
            },
          });
          return;
        case "new_session":
          this.sessionCounter++;
          this.sessionFile = `/tmp/fake-pi-sessions/sess-${this.sessionCounter + 1}.jsonl`;
          this.messageCount = 0;
          this.push({ type: "response", id: msg.id, command: "new_session", success: true, data: { cancelled: false } });
          return;
        case "switch_session":
          this.sessionFile = msg.sessionPath;
          this.messageCount = Math.max(1, this.messageCount);
          this.push({ type: "response", id: msg.id, command: "switch_session", success: true, data: { cancelled: false } });
          return;
        case "get_available_models":
          this.push({
            type: "response",
            id: msg.id,
            command: "get_available_models",
            success: true,
            data: { models: this.models },
          });
          return;
        case "abort":
          this.push({ type: "response", id: msg.id, command: "abort", success: true });
          return;
        case "prompt": {
          const turn = this.turns.shift();
          if (!turn) {
            this.push({ type: "response", id: msg.id, command: "prompt", success: false, error: "no turn scripted" });
            return;
          }
          this.messageCount += 2;
          this.push({
            type: "response",
            id: msg.id,
            command: "prompt",
            success: true,
            data: { disposition: "immediate" },
          });
          setTimeout(() => void turn(this, { message: msg.message }), 0);
          return;
        }
        default:
          this.push({ type: "response", id: msg.id, command: String(msg.type), success: false, error: `unknown command ${msg.type}` });
      }
    });
  }

  onLine(cb: (line: string) => void): void {
    this.receive = cb;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.exit(0);
  }

  crash(): void {
    this.exit(1);
  }

  push(obj: any): void {
    this.receive(JSON.stringify(obj));
  }

  emitText(delta: string): void {
    this.push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
  }

  emitThinking(delta: string): void {
    this.push({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } });
  }

  emitToolStart(toolCallId: string, toolName: string, args: unknown): void {
    this.push({ type: "tool_execution_start", toolCallId, toolName, args });
  }

  emitToolEnd(toolCallId: string, toolName: string, result: unknown, isError = false): void {
    this.push({ type: "tool_execution_end", toolCallId, toolName, result, isError });
  }

  emitAgentEnd(messages: any[]): void {
    this.push({ type: "agent_end", messages });
  }

  requestUI(req: Record<string, unknown>): Promise<any> {
    const id = `ui-${this.nextUiId++}`;
    return new Promise((resolve) => {
      this.waitingUi.set(id, resolve);
      this.push({ type: "extension_ui_request", id, ...req });
    });
  }

  waitSent(type: string): Promise<any> {
    const found = this.sent.find((m) => m.type === type);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => this.watchers.push({ type, resolve }));
  }

  calls(type: string): any[] {
    return this.sent.filter((m) => m.type === type);
  }
}
