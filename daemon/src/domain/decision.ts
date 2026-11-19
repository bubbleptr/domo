import type { Artifact, Origin, VerificationReceipt } from "./task.ts";

export type DecisionOutcome = "approve" | "deny" | "reply";
export type DecisionTone = "pass" | "attention" | "active" | "danger" | "muted";

export type DecisionOffer = { label: string };
export type DecisionReplyOffer = { label: string; submitLabel?: string; optional?: boolean };
export type DecisionOffers = {
  approve?: DecisionOffer;
  deny?: DecisionOffer;
  reply?: DecisionReplyOffer;
};

export type EvidenceRow = { label: string; value: string; mono?: boolean };

export type GenericEvidence = {
  kind: "generic";
  summary?: string;
  rows?: EvidenceRow[];
  artifacts?: Artifact[];
};

export type CallEvidence = {
  kind: "call";
  callKind: "approval" | "harness" | "admit";
  tool: string;
  args: unknown;
};

export type ReceiptEvidence = {
  kind: "receipt";
  branch: string;
  receipt: VerificationReceipt;
};

export type DecisionEvidence = GenericEvidence | CallEvidence | ReceiptEvidence;

export type DecisionCard = {
  id: string;
  kind: string;
  tag: string;
  tone: DecisionTone;
  subject: string;
  agent: string;
  taskId: string | null;
  repo: string | null;
  subtitle?: string | null;
  offers: DecisionOffers;
  chatSettles: boolean;
  evidence: DecisionEvidence;
};

export type DecisionAnswer =
  | { outcome: "approve"; text?: string }
  | { outcome: "deny"; text?: string }
  | { outcome: "reply"; text: string };

export type DecisionHandler = {
  approve?(card: DecisionCard, a: { text?: string; via: string }): Promise<unknown> | unknown;
  deny?(card: DecisionCard, a: { text?: string; via: string }): Promise<unknown> | unknown;
  reply?(card: DecisionCard, a: { text: string; via: string }): Promise<unknown> | unknown;
};

export class AlreadyDecided extends Error {}

export const decisionKey = (id: string) => `decision:${id}`;
export const callDecisionId = (callId: string) => `call:${callId}`;
export const receiptDecisionId = (taskId: string, commit: string) => `receipt:${taskId}:${commit.slice(0, 12)}`;
