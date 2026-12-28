import {
  finishAttempt,
  reduceAttempt,
  type PendingAnswer,
  type ChatInput,
} from "./attempt";
export type { PendingAnswer, LiveReadSources, ChatInput } from "./attempt";
import { matchesRun } from "./run-stream";
import { reportDiagnostic } from "../diagnostics";
import { api, chat, type ChatStreamEvent } from "@neoread/api";
import type { ChatRun, Message } from "@neoread/core";
import { refreshAIConfig } from "../store";
export type ChatSnapshot = {
  messages: Message[];
  messageKeys: Record<string, string>;
  pending?: PendingAnswer;
  archived: PendingAnswer[];
  busy: boolean;
  loaded: boolean;
  loadError?: string;
};
export interface ChatTransport {
  messages: typeof api.messages;
  latestRun?: (signal?: AbortSignal) => Promise<ChatRun | undefined>;
  resume?: (
    run: ChatRun,
    signal: AbortSignal,
    emit: (event: ChatStreamEvent) => void,
  ) => Promise<void>;
  cancel?: (userMessageId: string) => Promise<unknown>;
  stream: (
    id: string,
    input: PendingAnswer["input"],
    signal: AbortSignal,
    emit: (event: ChatStreamEvent) => void,
    onStarted: (run: ChatRun) => void,
  ) => Promise<void>;
}
const transport: ChatTransport = {
  messages: api.messages,
  stream: async (id, input, signal, emit) => {
    try {
      await chat(
        id,
        input.provider,
        input.prompt,
        input.context,
        signal,
        () => {},
        input.references,
        input.attachments.map((image) => image.id),
        undefined,
        emit,
        input.readingLocation,
        input.userMessageId,
        input.skill,
        input.bindingVersion,
      );
    } finally {
      // The server records failed primary attempts even when a fallback succeeds.
      if (!signal.aborted) void refreshAIConfig().catch(() => {});
    }
  },
};
/** A per-document store keeps delta renders inside AssistantPanel, outside Workspace. */
export class ChatSession {
  private state: ChatSnapshot = {
    messages: [],
    messageKeys: {},
    archived: [],
    busy: false,
    loaded: false,
  };
  private active?: PendingAnswer;
  private query?: AbortController;
  private listeners = new Set<() => void>();
  private serial = 0;
  private regeneration?: number;
  private alive = true;
  private frame = 0;
  constructor(
    readonly documentId: string,
    private io = transport,
    readonly sessionId?: string,
  ) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(patch: Partial<ChatSnapshot> = {}) {
    this.state = {
      ...this.state,
      ...patch,
      pending: this.active ? { ...this.active } : undefined,
    };
    for (const listener of this.listeners) listener();
  }
  private flush = () => {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.publish();
  };
  activate() {
    this.alive = true;
  }
  private querySignal() {
    this.query?.abort();
    this.query = new AbortController();
    return AbortSignal.any([this.query.signal, AbortSignal.timeout(15_000)]);
  }
  async load() {
    if (this.state.busy) return;
    const serial = ++this.serial;
    try {
      const signal = this.querySignal();
      const [messages, run] = await Promise.all([
        this.io.messages(this.documentId, signal),
        this.io.latestRun?.(signal),
      ]);
      if (this.alive && serial === this.serial) {
        this.validateHistory(messages);
        const last = messages.at(-1);
        const messageKeys = { ...this.state.messageKeys };
        if ((!this.active || this.active.savedId) && last?.role === "user") {
          this.active = {
            key: `question-${last.id}`,
            content: "",
            phase: "incomplete",
            notice: "",
            fallback: "",
            input: {
              userMessageId: last.id,
              provider: "",
              prompt: last.content,
              context: last.context ?? "",
              references: last.references ?? [],
              attachments: last.attachments ?? [],
              readingLocation: last.readingLocation,
              skill: last.skill,
            },
            controller: new AbortController(),
          };
        }
        if (this.active && !this.active.savedId)
          this.applyHistory(messages, this.active, messageKeys);
        this.publish({
          messages,
          messageKeys,
          loaded: true,
          loadError: undefined,
        });
        const pending = this.active;
        if (
          this.current(serial) &&
          this.io.resume &&
          pending &&
          !pending.regenerationBlocked &&
          !pending.savedId &&
          last?.role === "user" &&
          pending.input.userMessageId === last.id &&
          this.acceptsRun(run, pending)
        ) {
          void this.generate(
            { ...pending.input, provider: run.provider },
            pending,
            run,
          );
        }
      }
    } catch (error) {
      if (this.alive && serial === this.serial)
        this.publish({ loaded: false, loadError: (error as Error).message });
    }
  }
  dispose() {
    this.alive = false;
    this.serial++;
    this.active?.controller.abort();
    this.query?.abort();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }
  private current(serial: number) {
    return this.alive && serial === this.serial;
  }
  async send(input: ChatInput) {
    if (!this.alive || this.state.busy) return;
    if (!this.state.loaded) throw new Error("对话还没加载好，请重试。");
    await this.generate({
      ...structuredClone(input),
      userMessageId: crypto.randomUUID().replaceAll("-", ""),
    });
  }
  private async generate(
    input: PendingAnswer["input"],
    replacing?: PendingAnswer,
    resumeRun?: ChatRun,
  ) {
    const serial = ++this.serial;
    const controller = new AbortController();
    const pending: PendingAnswer = {
      key: replacing?.key ?? `request-${serial}`,
      content: "",
      phase: "generating",
      notice: "正在阅读上下文…",
      run: resumeRun,
      fallback: "",
      input,
      controller,
    };
    const prior = this.state.pending;
    this.active = pending;
    this.publish({
      busy: true,
      archived:
        prior && !prior.savedId && !replacing
          ? [
              ...this.state.archived,
              {
                ...prior,
                notice:
                  prior.phase === "cancelled"
                    ? "已停止生成。"
                    : prior.phase === "syncing"
                      ? "回答已保存，尚未同步。"
                      : prior.error || "回答未完成。",
              },
            ]
          : this.state.archived,
    });
    let received = false;
    const emit = (event: ChatStreamEvent) => {
      if (!this.current(serial) || controller.signal.aborted) return;
      const next = reduceAttempt(pending, event);
      if (next === pending) return;
      received = true;
      Object.assign(pending, next);
      if (["draft", "reasoning", "delta"].includes(event.event)) {
        if (!this.frame) this.frame = requestAnimationFrame(this.flush);
      } else this.flush();
    };
    let failure: string | undefined;
    try {
      if (resumeRun) {
        if (!this.io.resume) throw new Error("无法恢复当前回答。");
        await this.io.resume(resumeRun, controller.signal, emit);
      } else
        await this.io.stream(
          this.documentId,
          input,
          controller.signal,
          emit,
          (run) => {
            if (!this.current(serial) || controller.signal.aborted) return;
            if (!this.acceptsRun(run, pending))
              throw new Error("回答与当前问题不匹配。");
            pending.run = run;
          },
        );
    } catch (error) {
      failure = (error as Error).message;
    } finally {
      if (this.current(serial)) {
        if (pending.phase === "generating")
          Object.assign(
            pending,
            finishAttempt(pending, "unconfirmed", "正在确认回答状态…", failure),
          );
        if (
          replacing &&
          (!received ||
            (resumeRun &&
              pending.phase !== "syncing" &&
              !pending.content &&
              !pending.draft))
        ) {
          pending.content = replacing.content;
          pending.draft = replacing.draft;
          pending.reasoning = replacing.reasoning;
          pending.workTimeline = replacing.workTimeline;
          pending.tools = replacing.tools;
        }
        this.flush();
        // Refresh checkpoint availability only after this attempt has ended.
        await this.refreshRun(serial, pending);
        if (!this.current(serial)) return;
        // Keep the single-request lock until reconciliation ends; never re-POST automatically.
        await this.reconcile(serial, pending);
        if (this.current(serial)) this.publish({ busy: false });
      }
    }
  }
  cancel() {
    const pending = this.active;
    if (pending && this.regeneration === this.serial) {
      this.serial++;
      this.regeneration = undefined;
      this.query?.abort();
      Object.assign(
        pending,
        finishAttempt(pending, "cancelled", "已取消重新生成。"),
      );
      this.publish({ busy: false });
      return;
    }
    if (
      !pending ||
      (pending.phase !== "generating" &&
        !(this.io.cancel && pending.phase === "unconfirmed"))
    )
      return;
    Object.assign(
      pending,
      finishAttempt(pending, "cancelled", "已停止生成，正在同步…"),
    );
    const serial = this.serial;
    pending.controller.abort();
    if (this.io.cancel) {
      void this.io.cancel(pending.input.userMessageId).catch((error: Error) => {
        if (!this.current(serial) || pending.phase !== "cancelled") return;
        Object.assign(
          pending,
          finishAttempt(pending, "unconfirmed", `停止失败：${error.message}`),
        );
        this.flush();
      });
    }
    this.flush();
  }
  private target(userMessageId: string) {
    const pending = this.active;
    if (
      this.alive &&
      this.state.loaded &&
      !this.state.busy &&
      pending?.input.userMessageId === userMessageId &&
      !pending.savedId &&
      !pending.regenerationBlocked
    )
      return pending;
  }
  async retrySync(userMessageId: string) {
    const pending = this.target(userMessageId);
    if (!pending) return;
    const serial = ++this.serial;
    this.publish({ busy: true });
    await this.refreshRun(serial, pending);
    if (!this.current(serial)) return;
    await this.reconcile(serial, pending);
    if (this.current(serial)) this.publish({ busy: false });
  }
  regenerate(userMessageId: string, provider: string, bindingVersion?: string) {
    return this.retry(userMessageId, { provider, bindingVersion });
  }
  reconnect(userMessageId: string) {
    return this.retry(userMessageId);
  }
  private async retry(
    userMessageId: string,
    model?: { provider: string; bindingVersion?: string },
  ) {
    const pending = this.target(userMessageId);
    if (
      !pending ||
      (model
        ? !model.provider || chatRetryAction(this.state) !== "regenerate"
        : !pending.reconnectable || !pending.run)
    )
      return;
    const serial = ++this.serial;
    this.regeneration = serial;
    this.publish({ busy: true });
    try {
      if (
        !(await this.reconcile(serial, pending)) ||
        !this.current(serial) ||
        pending.savedId ||
        pending.regenerationBlocked
      )
        return;
      const run = await this.io.latestRun?.(this.querySignal());
      if (!this.current(serial)) return;
      if (
        (run && !this.acceptsRun(run, pending)) ||
        (!model && run?.status !== "running")
      ) {
        pending.reconnectable = false;
        if (typeof window !== "undefined")
          reportDiagnostic({
            level: "warn",
            event: "chat.retry_rejected",
            detail: "run_mismatch",
          });
        await this.reconcile(serial, pending);
        if (this.current(serial) && !pending.savedId)
          pending.notice = "回答状态已更新，请重新加载对话。";
        return;
      }
      this.regeneration = undefined;
      if (run?.status === "running") {
        if (this.io.resume)
          await this.generate(
            { ...pending.input, provider: run.provider },
            pending,
            run,
          );
      } else if (model)
        await this.generate({ ...pending.input, ...model }, pending);
    } catch (error) {
      if (!this.current(serial)) return;
      if (model) throw error;
      pending.notice = (error as Error).message;
    } finally {
      if (this.regeneration === serial) this.regeneration = undefined;
      if (this.current(serial)) this.publish({ busy: false });
    }
  }
  private acceptsRun(
    run: ChatRun | undefined,
    pending: PendingAnswer,
  ): run is ChatRun {
    return matchesRun(run, {
      documentId: this.documentId,
      sessionId: this.sessionId ?? pending.run?.sessionId,
      userMessageId: pending.input.userMessageId,
      id: pending.run?.id,
    });
  }
  private async refreshRun(serial: number, pending: PendingAnswer) {
    if (!this.io.latestRun || !this.current(serial)) return;
    try {
      const run = await this.io.latestRun(this.querySignal());
      if (!this.current(serial) || this.active !== pending) return;
      pending.runStatusUnconfirmed = false;
      if (this.acceptsRun(run, pending)) {
        // Checkpoint presence cannot override a definite rejection for this run.
        pending.run = run;
        pending.reconnectable =
          run.status === "running" &&
          !!this.io.resume &&
          !pending.controller.signal.aborted;
      } else {
        pending.reconnectable = false;
      }
    } catch {
      if (this.current(serial) && this.active === pending)
        pending.runStatusUnconfirmed = true;
    }
  }
  private validateHistory(messages: Message[]) {
    if (
      !messages.every(
        (message) =>
          message.documentId === this.documentId &&
          (!this.sessionId || message.sessionId === this.sessionId),
      )
    )
      throw new Error("对话记录与当前会话不匹配。");
  }
  private applyHistory(
    messages: Message[],
    pending: PendingAnswer,
    messageKeys: Record<string, string>,
  ) {
    const userIndex = messages.findIndex(
      (message) =>
        message.id === pending.input.userMessageId && message.role === "user",
    );
    const turn = userIndex < 0 ? [] : messages.slice(userIndex + 1);
    const nextUser = turn.findIndex((message) => message.role === "user");
    const assistants = (nextUser < 0 ? turn : turn.slice(0, nextUser)).filter(
      (message) => message.role === "assistant",
    );
    const user = messages[userIndex],
      assistant = assistants[0];
    const sameUser =
      !!user &&
      user.content === pending.input.prompt &&
      user.skill === pending.input.skill;
    const associated = sameUser && assistants.length === 1;
    pending.regenerationBlocked =
      userIndex >= 0 &&
      !associated &&
      (userIndex !== messages.length - 1 || !sameUser);

    if (sameUser) messageKeys[user.id] = `${pending.key}-user`;
    if (associated) {
      messageKeys[assistant.id] = pending.key;
      pending.savedId = assistant.id;
      pending.content = assistant.content;
      pending.reasoning = assistant.reasoning;
      pending.tools = assistant.tools;
      pending.workTimeline = assistant.workTimeline;
      pending.draft = "";
      Object.assign(pending, finishAttempt(pending, "saved", ""));
    } else {
      pending.notice = pending.regenerationBlocked
        ? "这轮问题已有后续记录，无法重新生成。"
        : pending.phase === "syncing"
          ? "回答已保存，暂未读取到对应记录，请重试。"
          : pending.runStatusUnconfirmed
            ? "暂时无法确认回答状态，请恢复连接后重试。"
            : pending.reconnectable
              ? "连接暂时断开，回答还在生成中，点击重连即可继续查看。"
              : pending.phase === "cancelled"
                ? "已停止生成。"
                : pending.error
                  ? `${pending.error}（回答未完成，可重新生成）`
                  : "回答未完成，可重新生成。";
    }
  }
  private async reconcile(serial: number, pending: PendingAnswer) {
    try {
      const messages = await this.io.messages(
        this.documentId,
        this.querySignal(),
      );
      if (!this.current(serial) || this.active !== pending) return false;
      this.validateHistory(messages);
      const messageKeys = { ...this.state.messageKeys };
      this.applyHistory(messages, pending, messageKeys);
      this.publish({ messages, messageKeys });
      return true;
    } catch {
      if (!this.current(serial)) return false;
      pending.notice =
        pending.phase === "syncing"
          ? "回答已保存，暂时无法读取，请稍后重试。"
          : "暂时无法读取对话记录，请稍后重试。";
      this.publish();
      return false;
    }
  }
}

export function chatRetryAction(
  state: ChatSnapshot,
): "reload" | "sync" | "regenerate" | "reconnect" | undefined {
  if (state.loadError) return "reload";
  const pending = state.pending;
  if (
    !pending ||
    pending.regenerationBlocked ||
    ["generating", "saved"].includes(pending.phase)
  )
    return;
  if (pending.runStatusUnconfirmed) return "sync";
  if (pending.reconnectable) return "reconnect";
  return pending.phase === "syncing" ? "sync" : "regenerate";
}
