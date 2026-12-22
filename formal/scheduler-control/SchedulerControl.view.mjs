const delegations = ["A", "B"];
const name = (d) => (d === "A" ? "计划 A" : "计划 B");
const other = (d) => (d === "A" ? "B" : "A");
const bad = (v) =>
  delegations.filter(
    (d) =>
      (v.dispatchAfterAgentStop && v.dispatchAfterAgentStop[d]) ||
      (v.dispatchStaleAfterReconf && v.dispatchStaleAfterReconf[d]),
  );

const skippedReason = (v) => {
  if (v.phase !== "done" || v.first === "none") return null;
  const d = other(v.first);
  if (v.dispatched[d]) return null;
  if (v.agentStopped && v.agentStopped[d]) return "stopped";
  if (v.reconfiguredFuture && v.reconfiguredFuture[d]) return "reconfigured";
  return v.scheduleStatus[d] !== "active" ? "stopped" : null;
};

export const title = "调度器 v2 - 停止或改期遇上到期快照";

export const state = (v) => {
  const broken = bad(v);
  if (broken.length) return `违规 - ${broken.map(name).join(" 和 ")} 在停止或改期后仍从旧快照启动`;
  if (v.phase === "idle") return "等待两个后台委托计划同时到期";
  if (v.phase === "awaitingFirst") {
    const d = other(v.first);
    if (v.agentStopped && v.agentStopped[d]) return "第一个处理进行中, 另一个后台委托已被用户停止";
    if (v.reconfiguredFuture && v.reconfiguredFuture[d]) return "第一个处理进行中, 另一个后台委托已改期到未来时刻";
    return "第一个处理进行中, 另一个计划仍在旧快照中";
  }
  if (v.phase === "awaitingSecond") return "第二个处理正在运行";
  const reason = skippedReason(v);
  if (reason === "stopped") return "本轮轮询结束, 停止已阻止旧快照派发";
  if (reason === "reconfigured") return "本轮轮询结束, 改期已阻止旧快照派发";
  return "本轮轮询结束";
};

export const step = (action, _from, to) => {
  if (action.startsWith("BeginTick")) return "调度器开始轮询并调用第一个到期委托的处理";
  if (action.startsWith("Agent")) return "用户暂停、取消（结束）或只停未来后台委托";
  if (action.startsWith("ReconfigureFuture")) return "用户将另一个委托的计划改到未来时刻";
  if (action.startsWith("FinishFirstClaimsSecond")) {
    return bad(to).length
      ? "第一个处理返回, 旧快照仍错误启动已停止或已改期的处理"
      : "第一个处理返回, 认领事务复查通过并启动第二个处理";
  }
  if (action.startsWith("FinishFirstSkipsSecond")) {
    return "第一个处理返回, 认领事务发现状态或时刻已变并跳过旧快照";
  }
  if (action.startsWith("FinishSecond")) return "第二个处理返回";
  if (action.startsWith("Done")) return null;
  return action;
};
