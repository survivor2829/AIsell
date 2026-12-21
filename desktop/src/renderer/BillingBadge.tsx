import { useEffect, useState } from "react";

type Billing = { balance: number; blocked: boolean; unblocked: boolean; shared?: boolean; quotaReached?: boolean; quotaPoints?: number; usedPoints?: number } | null;
type BillingApi = { billing?: () => Promise<Billing> };

const REFRESH_MS = 60_000;
export const formatWan = (points: number) => `${(points / 10000).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 万`;

// 顶栏算力余额：只显示主进程从网关读到的数，读不到时不显示。
export default function BillingBadge({ enabled }: { enabled: boolean }) {
  const [billing, setBilling] = useState<Billing>(null);
  useEffect(() => {
    const api = (window as unknown as { xiaoxiAccount?: BillingApi }).xiaoxiAccount;
    if (!enabled || !api?.billing) { setBilling(null); return; }
    let alive = true;
    const read = () => void api.billing!().then((next) => { if (alive) setBilling(next); }).catch(() => undefined);
    read();
    const timer = window.setInterval(read, REFRESH_MS);
    window.addEventListener("focus", read);
    window.addEventListener("xiaoxi:billing-refresh", read);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", read);
      window.removeEventListener("xiaoxi:billing-refresh", read);
    };
  }, [enabled]);
  if (!billing) return null;
  if (billing.quotaReached && (billing.unblocked || billing.balance > 0)) {
    return <span className="billing-badge empty" role="status" title="团队的算力还有，是主账号给这个子账号设的额度用完了。">额度已用完，请联系主账号</span>;
  }
  if (billing.blocked) {
    return <span className="billing-badge empty" role="status" title="余额用完后不能开始新的 AI 制作，正在做的会做完。">算力已用完，请联系客服充值</span>;
  }
  if (billing.quotaPoints !== undefined) {
    // A capped sub-account sees what is left of its own cap, never more than the shared pool holds.
    const own = billing.quotaPoints - (billing.usedPoints || 0);
    const left = Math.max(0, billing.unblocked ? own : Math.min(billing.balance, own));
    return <span className="billing-badge" title={`主账号给你的额度 ${formatWan(billing.quotaPoints)}，已用 ${formatWan(billing.usedPoints || 0)}。`}>算力 {formatWan(left)}</span>;
  }
  return <span className="billing-badge" title={billing.shared ? "和主账号共用的算力。AI 制作按实际用量扣，失败的视频不扣。" : "1 元 = 4 万算力。AI 制作按实际用量扣，失败的视频不扣。"}>算力 {billing.balance < 0 ? `欠 ${formatWan(-billing.balance)}` : formatWan(billing.balance)}</span>;
}
