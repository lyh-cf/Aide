const delegations = ["A", "B"];
const name = (d) => (d === "A" ? "计划 A" : d === "B" ? "计划 B" : "另一个计划");
const other = (d) => (d === "A" ? "B" : "A");
const bad = (v) => delegations.filter((d) => v.dispatchAfterControl && v.dispatchAfterControl[d]);
const changedIntent = (from, to) =>
  delegations.find((d) => from.controlIntent[d] !== to.controlIntent[d]);
const stopping = (v, confirmed = false) => {
  const states = confirmed ? ["confirmedPause", "confirmedCancel"] : ["pause", "cancel"];
  return delegations.filter((d) => states.includes(v.controlIntent[d])).map(name);
};
const skippedByStop = (v) => {
  if (v.phase !== "done" || v.first === "none") return false;
  const d = other(v.first);
  return (
    !v.dispatched[d] &&
    (v.scheduleStatus[d] !== "active" ||
      ["pause", "cancel", "confirmedPause", "confirmedCancel"].includes(v.controlIntent[d]))
  );
};

export const title = "调度器 - 暂停或取消遇上到期快照";

export const state = (v) => {
  const broken = bad(v);
  if (broken.length) return `违规 - ${broken.map(name).join(" 和 ")} 在停止请求后仍被启动`;
  if (v.phase === "idle") return "等待两个计划同时到期";
  const first = name(v.first);
  const second = name(other(v.first));
  if (v.phase === "awaitingFirst") {
    const requested = stopping(v);
    if (requested.length) return `等待 ${first} 返回, 用户已请求停止${requested.join("、")}`;
    const confirmed = stopping(v, true);
    if (confirmed.length) return `等待 ${first} 返回, ${confirmed.join("、")}已确认停止`;
    return `等待 ${first} 返回, ${second} 仍在旧快照中`;
  }
  if (v.phase === "awaitingSecond") return "第二个处理正在运行";
  return skippedByStop(v) ? "本轮轮询结束, 停止意图已阻止后续派发" : "本轮轮询结束";
};

export const step = (action, from, to) => {
  if (action.startsWith("BeginTick")) return `调度器开始轮询并调用${name(to.first)} 的处理`;
  if (action.startsWith("RequestPause")) return `用户请求暂停${name(changedIntent(from, to))}`;
  if (action.startsWith("RequestCancel")) return `用户请求取消${name(changedIntent(from, to))}`;
  if (action.startsWith("ConfirmPause")) return `后台扫描确认暂停${name(changedIntent(from, to))}`;
  if (action.startsWith("ConfirmCancel")) return `后台扫描确认取消${name(changedIntent(from, to))}`;
  if (action.startsWith("FinishFirstClaimsSecond")) {
    return bad(to).length
      ? "第一个处理返回, 旧快照仍启动已请求停止的处理"
      : "第一个处理返回, 认领复查通过并启动第二个处理";
  }
  if (action.startsWith("FinishFirstSkipsSecond")) {
    const d = other(from.first);
    if (["pause", "cancel"].includes(to.controlIntent[d])) {
      return `第一个处理返回, 认领事务发现${name(d)}的停止意图并跳过`;
    }
    if (to.scheduleStatus[d] !== "active") {
      return `第一个处理返回, ${name(d)}已确认停止并被跳过`;
    }
    return `第一个处理返回, ${name(d)}已不满足认领条件并被跳过`;
  }
  if (action.startsWith("FinishSecond")) return "第二个处理返回";
  if (action.startsWith("Done")) return null;
  return action;
};
