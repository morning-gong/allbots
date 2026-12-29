import type { Rule } from "../kernel/rules.ts";
export type Job = {
  run: number;
  token: string;
  attempt: number;
  /** Managed worker handoff, not a rule or an external event field. */
  worktree?: { base: string; referenceDir: string };
  /** Managed project-worker capability only; never put its bearer in the model prompt. */
  memoryRead?: { url: string; token: string; readerRun: number; publish?: { url: string; token: string } };
  rule: Pick<Rule, "name" | "cwd" | "skill" | "prompt" | "title" | "emits" | "isolation">;
  agent: {
    id: string;
    name: string;
    use: string;
    model?: string;
    effort?: string;
    tier?: string;
    access: string;
    command?: string[];
    program?: string;
    timeout?: number;
  };
  session: string | null;
  askFirst: string[];
  context: {
    events: {
      id: string;
      source: string;
      sourceName: string;
      type: string;
      subject: string;
      summary: string;
      detail: string;
      link: string;
      receivedAt: string;
      hops?: number;
    }[];
    answers: {
      card: number;
      title: string;
      options: string[];
      choice: number | null;
      chosen: string | null;
      text: string | null;
      about: string;
      by: string | null;
      at: string;
      events: string[];
    }[];
    timers: { key: string; about: string; at: string; events: string[] }[];
    waiting: { key: string; about: string; at: string; events: string[] }[];
    open: { card: number; title: string; text: string; at: string }[];
    decided: { card: number; title: string; choice: string | null; at: string }[];
  };
};
