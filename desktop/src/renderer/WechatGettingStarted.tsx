import { Check, ChevronRight, X } from "lucide-react";
import { useState } from "react";
import { WorkflowToggle, type WorkflowController, type WorkflowTaskType } from "./WechatWorkflow";

type Choice = "reply" | "touch" | "moments";
type Props = {
  active: string; connected: boolean; aiConfigured: boolean; workflow: WorkflowController;
  onOpen: (target: "contact-sync" | "expert" | "reply" | "diagnostics") => void;
  onEditor: (type: WorkflowTaskType) => void;
  onClose: () => void;
};
export function WechatGettingStarted({ active, connected, aiConfigured, workflow, onOpen, onEditor, onClose }: Props) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [momentsType, setMomentsType] = useState<"publish" | "interact">("publish");
  const taskType = choice === "touch" ? "touch" : momentsType;
  // Auto reply runs on built-in general wording until AI专家 is set up, and is off until turned on (2026-12-03): the
  // guide asks for the people to answer, then turns it on here; no expert step.
  const hasRecipients = workflow.state.recipients.length > 0;
  const needsReplyOn = choice === "reply" && hasRecipients && workflow.state.replyEnabled !== true;
  const saved = choice === "reply"
    ? workflow.state.replyEnabled === true && hasRecipients
    : workflow.state.tasks.some(task => task.type === taskType && task.status === "pending" && !task.accountMismatch);
  const needsAiConnection = choice === "reply" && !aiConfigured;
  const ready = connected && !needsAiConnection && saved;
  const step = !connected ? "连接微信" : needsAiConnection ? "查看服务状态" : needsReplyOn ? "开启自动回复" : !saved ? choice === "reply" ? "选择回复联系人" : "填写任务并保存" : "确认后启动";
  const go = () => {
    if (!connected) onOpen("contact-sync");
    else if (needsAiConnection) onOpen("diagnostics");
    else if (needsReplyOn) { if (window.xiaoxiWorkflow) void workflow.run(() => window.xiaoxiWorkflow!.setReplyEnabled(true)); }
    else if (choice === "reply") onOpen("reply");
    else onEditor(taskType);
  };
  return <section className="wechat-getting-started" aria-label="微信拓客开始引导">
    <div className="wechat-guide-heading"><div><h2>带我开始</h2><p>{choice ? "按提示完成设置，准备好后由您启动。" : "您想先让微信拓客帮您做什么？"}</p></div><button className="icon-button" aria-label="收起开始引导" onClick={onClose}><X size={18} /></button></div>
    <div className="wechat-guide-choices" role="group" aria-label="选择工作">
      {([ ["reply", "自动回复"], ["touch", "精准触达"], ["moments", "朋友圈运营"] ] as const).map(([key, label]) => <button key={key} className={choice === key ? "primary-button" : "secondary-button"} aria-pressed={choice === key} onClick={() => setChoice(key)}>{label}</button>)}
    </div>
    {choice && <>
      {choice === "moments" && <div className="wechat-guide-choices" role="group" aria-label="朋友圈任务"><button className="secondary-button" aria-pressed={momentsType === "publish"} onClick={() => setMomentsType("publish")}>发朋友圈</button><button className="secondary-button" aria-pressed={momentsType === "interact"} onClick={() => setMomentsType("interact")}>朋友圈互动</button></div>}
      <ol className="wechat-guide-steps"><li className={connected ? "is-done" : ""}>{connected && <Check size={14} />}连接微信</li><li className={saved ? "is-done" : ""}>{saved && <Check size={14} />}{choice === "reply" ? "选择回复联系人并开启" : "保存任务"}</li><li>确认并启动</li></ol>
      <div className="wechat-guide-next"><div><strong>{step}</strong><p>{!connected ? "打开连接页面，确认当前微信并同步联系人。" : needsAiConnection ? "云端智能服务暂不可用，当前设置已保留；可稍后重试或在吐槽中心反馈。" : needsReplyOn ? "只会回复您选中的人。" : !saved ? choice === "reply" ? "在自动回复页面选定联系人并保存；只会回复您选中的人。" : "打开任务编辑器，选择对象、填写内容，并点击保存任务。" : "设置已保存。启动会执行当前计划中的任务，请先检查对象与内容。"}</p></div>{ready ? <WorkflowToggle workflow={workflow} /> : <button className="primary-button" disabled={workflow.busy} onClick={go}>{step}<ChevronRight size={16} /></button>}</div>
    </>}
  </section>;
}
