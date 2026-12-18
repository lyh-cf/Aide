const delegations = ["A", "B"];
const name = (d) => (d === "A" ? "计划 A" : d === "B" ? "计划 B" : "另一个计划");
const other = (d) => (d === "A" ? "B" : "A");
const bad = (v) =>
  delegations.filter(
    (d) =>
      (v.dispatchAfterControl && v.dispatchAfterControl[d]) ||
      (v.dispatchAfterAgentStop && v.dispatchAfterAgentStop[d]),
  );
const skippedByStop = (v) => {
  if (v.phase !== "done" || v.first === "none") return false;
  const d = other(v.first);
  return (
    !v.dispatched[d] &&
    (v.scheduleStatus[d] !== "active" ||
      (v.agentStopped && v.agentStopped[d]) ||
      ["pause", "cancel", "confirmedPause", "confirmedCancel"].includes(v.controlIntent[d]))
  );
};

export const title = "调度器 - 暂停或取消遇上到期快照";

// 第一个处理已经启动，只有另一个计划会不会被启动与承诺有关，所以状态按另一个计划的情况分；
// 对第一个计划的停止操作在图里是自环，不单独画出。
export const state = (v) => {
  const broken = bad(v);
  if (broken.length) return `违规 - ${broken.map(name).join(" 和 ")} 在停止请求后仍被启动`;
  if (v.phase === "idle") return "等待两个计划同时到期";
  if (v.phase === "awaitingFirst") {
    const d = other(v.first);
    if (v.agentStopped && v.agentStopped[d]) return "第一个处理进行中, 另一个后台委托已被用户停止";
    if (["pause", "cancel"].includes(v.controlIntent[d])) return "第一个处理进行中, 另一个计划已请求停止";
    if (["confirmedPause", "confirmedCancel"].includes(v.controlIntent[d]))
      return "第一个处理进行中, 另一个计划已确认停止";
    return "第一个处理进行中, 另一个计划仍在旧快照中";
  }
  if (v.phase === "awaitingSecond") return "第二个处理正在运行";
  return skippedByStop(v) ? "本轮轮询结束, 停止已阻止后续派发" : "本轮轮询结束";
};

export const step = (action, from, to) => {
  if (action.startsWith("BeginTick")) return "调度器开始轮询并调用第一个到期计划的处理";
  if (action.startsWith("Agent")) return "用户暂停、取消或停止后台委托";
  if (action.startsWith("RequestPause") || action.startsWith("RequestCancel")) return "用户请求暂停或取消";
  if (action.startsWith("ConfirmPause") || action.startsWith("ConfirmCancel")) return "后台扫描确认停止";
  if (action.startsWith("FinishFirstClaimsSecond")) {
    return bad(to).length
      ? "第一个处理返回, 旧快照仍启动已停止的处理"
      : "第一个处理返回, 认领复查通过并启动第二个处理";
  }
  if (action.startsWith("FinishFirstSkipsSecond")) {
    const d = other(from.first);
    if (["pause", "cancel"].includes(to.controlIntent[d])) return "第一个处理返回, 认领事务发现停止意图并跳过";
    return "第一个处理返回, 认领事务发现计划已停止并跳过";
  }
  if (action.startsWith("FinishSecond")) return "第二个处理返回";
  if (action.startsWith("Done")) return null;
  return action;
};
