import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Coins, History, UserPlus, UsersRound, Wallet } from "lucide-react";
import "./AccountManagementPage.css";

type Device = { id: number; label: string; createdAt: number; lastSeenAt: number };
type Usage = { monthPoints: number; totalPoints: number; heldPoints: number };
type ManagedAccount = {
  id: number; phone: string; displayName: string; note: string; status: "active" | "disabled"; setUp: boolean;
  expiresAt: number | null; lastLoginAt: number | null; multiDevice: boolean; isAdmin: boolean; devices: Device[];
  parentId: number | null; quotaPoints: number | null; usage: Usage; balance?: number;
};
type Role = "admin" | "owner";
type TrailEvent = { id: number; at: number; actor: string; accountId: number | null; account: string; action: string; detail: Record<string, unknown> };
type Charge = { id: number; accountId: number | null; name: string; points: number; state: "charged" | "pending" | "waived"; at: number };
type Result = { ok: boolean; error?: string; accounts?: ManagedAccount[]; role?: Role; selfId?: number; events?: TrailEvent[]; charges?: Charge[] };
type ActionPayload = { id: number; action: string; enabled?: boolean; status?: string; deviceId?: number; password?: string; expiresAt?: number | null;
  quotaPoints?: number | null; points?: number; note?: string; requestId?: string };
type AccountAdminApi = {
  adminState: () => Promise<{ unlocked: boolean }>;
  adminUnlock: (password: string) => Promise<Result>;
  adminList: () => Promise<Result>;
  adminCreate: (payload: { phone: string; password: string; displayName: string; note: string; expiresAt: number | null; parentId?: number; quotaPoints?: number }) => Promise<Result>;
  adminAction: (payload: ActionPayload) => Promise<Result>;
  adminEvents?: (payload: { accountId?: number; before?: number }) => Promise<Result>;
  adminCharges?: (payload: { accountId?: number; before?: number }) => Promise<Result>;
};

const RELOCK = "需要重新验证密码";
const api = () => (window as unknown as { xiaoxiAccount?: Partial<AccountAdminApi> }).xiaoxiAccount as AccountAdminApi | undefined;
const timeText = (seconds: number | null, empty = "从未登录") => seconds ? new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false }).replace(/:\d{2}$/u, "") : empty;
// Small charges stay readable: below 1 万 the plain number is shown.
const wan = (points: number) => Math.abs(points) >= 10000 || points === 0
  ? `${(points / 10000).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 万` : `${points.toLocaleString("zh-CN")} 算力`;
// 到期时间 is precise to the minute (user 2026-11-30): a datetime-local field, read as local time.
const pad = (value: number) => String(value).padStart(2, "0");
const minuteValue = (seconds: number | null) => {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const fromMinute = (value: string) => value ? Math.floor(new Date(value).getTime() / 1000) : null;
const wanToPoints = (value: string) => {
  const number = Number(value);
  return value.trim() === "" || !Number.isFinite(number) ? null : Math.round(number * 10000);
};

function newPassword() {
  const letters = "abcdefghjkmnpqrstuvwxyz", digits = "23456789", values = crypto.getRandomValues(new Uint32Array(10));
  return Array.from(values, (value, index) => index < 6 ? letters[value % letters.length] : digits[value % digits.length]).join("");
}

const ACTIONS: Record<string, (detail: Record<string, unknown>) => string> = {
  login: (detail) => detail.method === "password" ? `用密码登录（电脑 ${detail.computer || "?"}）` : `打开软件（电脑 ${detail.computer || "?"}）`,
  create: () => "新建账号",
  create_member: (detail) => `新建子账号${typeof detail.quota === "number" ? `，额度 ${wan(detail.quota)}` : ""}`,
  quota: (detail) => `额度 ${typeof detail.from === "number" ? wan(detail.from) : "不限"} → ${typeof detail.to === "number" ? wan(detail.to) : "不限"}`,
  reset_password: () => "重置密码",
  status: (detail) => detail.to === "disabled" ? "停用" : "启用",
  sign_out: () => "全部电脑下线",
  device_sign_out: (detail) => `让电脑 ${detail.computer || ""} 下线`,
  multi_device: (detail) => detail.enabled ? "改为多台电脑可登录" : "改为只能一台电脑",
  expires: (detail) => `到期时间 → ${typeof detail.to === "number" ? timeText(detail.to) : "长期有效"}`,
  recharge: (detail) => {
    const points = typeof detail.points === "number" ? detail.points : typeof detail.amountCny === "number" ? detail.amountCny * 40000 : 0;
    return `${points >= 0 ? "加" : "扣"}算力 ${wan(Math.abs(points))}${detail.note ? `（${detail.note}）` : ""}`;
  },
  billing_access: (detail) => detail.unblocked ? "放开扣费限制" : "恢复扣费限制",
  admin: (detail) => detail.enabled ? "设为管理员" : "取消管理员",
};

function ExpiryEditor({ value, limit, busy, onSave, onInvalid }: { value: number | null; limit: number | null; busy: boolean; onSave: (next: number | null) => void; onInvalid: (message: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const save = () => {
    const field = input.current;
    if (!field) return;
    if (field.validity.badInput) { onInvalid("到期时间没有填完整。"); return; }
    // A sub-account cannot outlive its main account; an empty field means "until the main account ends".
    const next = fromMinute(field.value);
    if (limit && next && next > limit) { onInvalid(`不能晚于主账号的到期时间 ${timeText(limit)}。`); return; }
    if (minuteValue(next) === minuteValue(value)) return;
    if (next === null && !confirmClear) { setConfirmClear(true); return; }
    setConfirmClear(false);
    onSave(next);
  };
  return <>
    <label>到期时间<input ref={input} type="datetime-local" defaultValue={minuteValue(value)} max={limit ? minuteValue(limit) : undefined} key={value ?? 0} onChange={() => setConfirmClear(false)} /></label>
    <button type="button" disabled={busy} onClick={save}>{confirmClear ? (limit ? "再点确认改为随主账号" : "再点确认改为长期有效") : "保存到期时间"}</button>
  </>;
}

function QuotaEditor({ value, busy, onSave }: { value: number | null; busy: boolean; onSave: (next: number | null) => void }) {
  const [text, setText] = useState(value === null ? "" : String(value / 10000));
  useEffect(() => setText(value === null ? "" : String(value / 10000)), [value]);
  const next = wanToPoints(text);
  const invalid = text.trim() !== "" && (next === null || next < 0);
  return <>
    <label>额度（万算力，空 = 不限）<input inputMode="decimal" value={text} aria-invalid={invalid} onChange={(event) => setText(event.target.value)} /></label>
    <button type="button" disabled={busy || invalid || next === value} onClick={() => onSave(next)}>保存额度</button>
  </>;
}

function RechargeEditor({ busy, onSave }: { busy: boolean; onSave: (points: number, note: string, requestId: string) => Promise<boolean> }) {
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const points = wanToPoints(text);
  // The same amount and note retried after a lost reply keeps its id, so the server credits it once.
  const pending = useRef({ key: "", id: "" });
  const save = async () => {
    if (!points) return;
    const key = `${points}|${note.trim()}`;
    if (pending.current.key !== key) pending.current = { key, id: crypto.randomUUID() };
    if (await onSave(points, note.trim(), pending.current.id)) { pending.current = { key: "", id: "" }; setText(""); setNote(""); }
  };
  return <>
    <label>加减算力（万，负数为扣回）<input inputMode="decimal" value={text} onChange={(event) => setText(event.target.value)} /></label>
    <label>备注<input maxLength={60} value={note} onChange={(event) => setNote(event.target.value)} /></label>
    <button type="button" disabled={busy || !points} onClick={() => void save()}>
      {points ? `${points > 0 ? "加" : "扣"} ${wan(Math.abs(points))}` : "调整算力"}
    </button>
  </>;
}

function Tile({ icon, value, label, tone }: { icon: ReactNode; value: string; label: string; tone?: string }) {
  return <div className={`account-team-tile${tone ? ` is-${tone}` : ""}`}><i>{icon}</i><div><strong>{value}</strong><span>{label}</span></div></div>;
}

// 主账号看板: the pool, this month's use per person, and each sub-account against its cap.
function TeamBoard({ owner, members }: { owner: ManagedAccount; members: ManagedAccount[] }) {
  const people = [owner, ...members];
  const month = people.reduce((sum, item) => sum + item.usage.monthPoints, 0);
  const peak = Math.max(1, ...people.map((item) => item.usage.monthPoints));
  const balance = owner.balance ?? 0;
  return <section className="account-team-board" aria-label="团队算力">
    <div className="account-team-tiles">
      <Tile icon={<Wallet size={20} />} value={balance < 0 ? `欠 ${wan(-balance)}` : wan(balance)} label="团队剩余算力" tone={balance <= 0 ? "warn" : "brand"} />
      <Tile icon={<Coins size={20} />} value={wan(month)} label="本月已用" />
      <Tile icon={<UsersRound size={20} />} value={String(members.length)} label="子账号" />
    </div>
    <figure className="account-team-usage">
      <figcaption>本月谁用得多</figcaption>
      <ol>{[...people].sort((a, b) => b.usage.monthPoints - a.usage.monthPoints).map((item) => <li key={item.id}>
        <span className="account-team-name">{item.displayName || item.phone}{item.id === owner.id && <em>主账号</em>}</span>
        <span className="account-team-bar"><span style={{ width: `${item.usage.monthPoints ? Math.max(3, item.usage.monthPoints / peak * 100) : 0}%` }} /></span>
        <strong>{wan(item.usage.monthPoints)}</strong>
      </li>)}</ol>
    </figure>
  </section>;
}

function QuotaMeter({ item }: { item: ManagedAccount }) {
  if (item.quotaPoints === null) return <span>额度不限</span>;
  const used = item.usage.totalPoints + item.usage.heldPoints;
  const share = item.quotaPoints ? Math.min(100, used / item.quotaPoints * 100) : 100;
  return <span className={`account-quota${share >= 100 ? " is-full" : ""}`} title={`已用 ${wan(used)} / 额度 ${wan(item.quotaPoints)}`}>
    <span className="account-quota-bar"><span style={{ width: `${share}%` }} /></span>{wan(used)} / {wan(item.quotaPoints)}
  </span>;
}

function Trail({ accounts, filter, onClear, onLock }: { accounts: ManagedAccount[]; filter: ManagedAccount | null; onClear: () => void; onLock: (message: string) => void }) {
  const [kind, setKind] = useState<"events" | "charges">("events");
  const [rows, setRows] = useState<(TrailEvent | Charge)[]>([]);
  const [more, setMore] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const names = useMemo(() => new Map(accounts.map((item) => [item.id, item.displayName || item.phone])), [accounts]);
  const latest = useRef(0);
  const load = useCallback(async (before?: number) => {
    const ticket = ++latest.current;
    setState("loading");
    const read = kind === "events" ? api()?.adminEvents : api()?.adminCharges;
    const result = await read?.({ accountId: filter?.id, before });
    if (ticket !== latest.current) return;  // switched list or filter meanwhile
    if (result?.error === RELOCK) { onLock(RELOCK); return; }
    if (!result?.ok) { setState("failed"); return; }
    const next = (kind === "events" ? result.events : result.charges) || [];
    setRows((current) => before ? [...current, ...next] : next);
    setMore(next.length >= 100);
    setState("ready");
  }, [kind, filter, onLock]);
  useEffect(() => { setRows([]); void load(); }, [load]);
  return <section className="account-trail">
    <div className="account-trail-tools">
      <div className="account-admin-mode" role="group" aria-label="记录类型">
        <button type="button" aria-pressed={kind === "events"} onClick={() => setKind("events")}>操作和登录</button>
        <button type="button" aria-pressed={kind === "charges"} onClick={() => setKind("charges")}>扣费明细</button>
      </div>
      {filter && <button type="button" className="account-trail-filter" onClick={onClear}>{filter.displayName || filter.phone} ×</button>}
    </div>
    {state === "failed" && !rows.length ? <p className="account-admin-error" role="alert">没有读到记录。<button type="button" onClick={() => void load()}>重试</button></p>
      : !rows.length && state === "ready" ? <p className="account-admin-muted">还没有记录。</p>
      : <table className="account-trail-table">
        <thead><tr><th>时间</th>{kind === "events" ? <><th>谁</th><th>做了什么</th><th>对象</th></> : <><th>账号</th><th>功能</th><th>算力</th></>}</tr></thead>
        <tbody>{rows.map((row) => "action" in row
          ? <tr key={`e${row.id}`}><td>{timeText(row.at)}</td><td>{row.actor}</td><td>{(ACTIONS[row.action] || (() => row.action))(row.detail)}</td><td>{row.account}</td></tr>
          : <tr key={`c${row.id}`} className={row.state === "waived" ? "is-waived" : ""}><td>{timeText(row.at)}</td><td>{(row.accountId && names.get(row.accountId)) || "—"}</td><td>{row.name}</td>
            <td>{row.state === "waived" ? "失败未扣" : `${row.state === "pending" ? "进行中 " : ""}-${wan(row.points)}`}</td></tr>)}</tbody>
      </table>}
    {more && <button type="button" className="account-trail-more" disabled={state === "loading"} onClick={() => void load(rows[rows.length - 1]?.id)}>{state === "loading" ? "正在读取…" : state === "failed" ? "没有读到，点这里重试" : "再看更早的"}</button>}
  </section>;
}

export function AccountManagementPage({ selfPhone }: { selfPhone: string }) {
  const [unlocked, setUnlocked] = useState<boolean | null>(null);
  const [password, setPassword] = useState("");
  const [accounts, setAccounts] = useState<ManagedAccount[]>([]);
  const [role, setRole] = useState<Role>("admin");
  const [selfId, setSelfId] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"accounts" | "trail">("accounts");
  const [trailFilter, setTrailFilter] = useState<ManagedAccount | null>(null);
  const [creating, setCreating] = useState<null | { parentId?: number }>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [confirming, setConfirming] = useState("");
  const createForm = useRef<HTMLFormElement>(null);
  // 开子账号 is pressed far down the list; bring the form into view once it is there.
  useEffect(() => { if (creating?.parentId) createForm.current?.scrollIntoView({ block: "center" }); }, [creating]);
  const blankForm = () => ({ phone: "", displayName: "", note: "", expires: "", quota: "", password: newPassword() });
  const [form, setForm] = useState(blankForm);

  const lock = useCallback((message = "") => { setUnlocked(false); setAccounts([]); setError(message); }, []);
  const load = useCallback(async () => {
    const result = await api()!.adminList();
    if (result.ok) { setAccounts(result.accounts || []); setRole(result.role === "owner" ? "owner" : "admin"); setSelfId(result.selfId || 0); }
    else if (result.error === RELOCK) lock(result.error);
    else setError(result.error || "没有读到账号");
  }, [lock]);

  useEffect(() => {
    let alive = true;
    void api()?.adminState().then((state) => {
      if (!alive) return;
      setUnlocked(state.unlocked);
      if (state.unlocked) void load();
    }).catch(() => { if (alive) setUnlocked(false); });
    return () => { alive = false; };
  }, [load]);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      const result = await api()!.adminUnlock(password);
      if (!result.ok) { setError(result.error || "验证没有通过"); return; }
      setPassword(""); setUnlocked(true);
      await load();
    } finally { setBusy(false); }
  }

  async function act(payload: ActionPayload, done: string) {
    if (busy) return false;
    setBusy(true); setError(""); setNotice(""); setConfirming("");
    try {
      const result = await api()!.adminAction(payload);
      if (!result.ok) {
        if (result.error === RELOCK) lock(result.error); else setError(result.error || "操作没有完成");
        return false;
      }
      setNotice(done);
      if (payload.action === "recharge") window.dispatchEvent(new Event("xiaoxi:billing-refresh"));
      await load();
      return true;
    } finally { setBusy(false); }
  }

  const byId = useMemo(() => new Map(accounts.map((item) => [item.id, item])), [accounts]);
  const owner = role === "owner" ? byId.get(selfId) : undefined;
  const createParent = creating?.parentId ? byId.get(creating.parentId) : owner;
  const parentLimit = createParent?.expiresAt ?? null;

  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy || !creating) return;
    const quota = wanToPoints(form.quota);
    // A typo must not quietly become "no cap".
    if (form.quota.trim() && (quota === null || quota < 0)) { setError("额度要填数字（单位：万算力），不限就留空。"); return; }
    const expiresAt = fromMinute(form.expires);
    if (parentLimit && expiresAt && expiresAt > parentLimit) { setError(`不能晚于主账号的到期时间 ${timeText(parentLimit)}。`); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      const initial = form.password;
      const result = await api()!.adminCreate({ phone: form.phone.trim(), password: initial, displayName: form.displayName.trim(), note: form.note.trim(), expiresAt,
        ...(createParent ? { parentId: createParent.id } : {}), ...(createParent && quota !== null && quota >= 0 ? { quotaPoints: quota } : {}) });
      if (!result.ok) {
        if (result.error === RELOCK) lock(result.error); else setError(result.error || "没有建成");
        return;
      }
      setNotice(`${createParent ? "子账号" : "账号"} ${form.phone.trim()} 已建好。初始密码 ${initial}，请发给对方（只显示这一次），第一次登录要改密码。`);
      setForm(blankForm());
      setCreating(null);
      await load();
    } finally { setBusy(false); }
  }

  // Sub-accounts sit right under their main account; search keeps a team together.
  const shown = useMemo(() => {
    const word = query.trim().toLowerCase();
    const match = (item: ManagedAccount) => !word || `${item.phone} ${item.displayName} ${item.note}`.toLowerCase().includes(word);
    const tops = accounts.filter((item) => !item.parentId || !byId.has(item.parentId));
    const out: ManagedAccount[] = [];
    for (const top of tops) {
      const kids = accounts.filter((item) => item.parentId === top.id);
      if (match(top) || kids.some(match)) out.push(top, ...kids.filter((kid) => match(top) || match(kid)));
    }
    return out;
  }, [accounts, byId, query]);

  const confirmFirst = (key: string, run: () => void) => { if (confirming === key) run(); else setConfirming(key); };
  const title = role === "owner" ? "团队账号" : "账号管理";

  if (unlocked === null) return <section className="page account-admin"><p className="account-admin-muted">正在读取…</p></section>;

  if (!unlocked) return <section className="page account-admin">
    <header className="account-admin-head"><div><h1>账号管理</h1><p>进入前请再输一次你的登录密码，30 分钟内不用重复输入。</p></div></header>
    <form className="account-admin-unlock" onSubmit={(event) => void unlock(event)}>
      <label>登录密码<input type="password" autoComplete="current-password" autoFocus value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      <button type="submit" className="account-admin-primary" disabled={busy || !password}>{busy ? "验证中…" : "进入"}</button>
      {error && <p className="account-admin-error" role="alert">{error}</p>}
    </form>
  </section>;

  const members = owner ? accounts.filter((item) => item.parentId === owner.id) : [];

  return <section className="page account-admin">
    <header className="account-admin-head">
      <h1>{title}</h1>
      <div className="account-admin-head-tools">
        <div className="account-admin-mode" role="tablist" aria-label="账号或记录">
          <button type="button" role="tab" aria-selected={tab === "accounts"} aria-pressed={tab === "accounts"} onClick={() => setTab("accounts")}><UsersRound size={15} />账号</button>
          <button type="button" role="tab" aria-selected={tab === "trail"} aria-pressed={tab === "trail"} onClick={() => setTab("trail")}><History size={15} />记录</button>
        </div>
        {tab === "accounts" && <button type="button" className="account-admin-primary" onClick={() => setCreating((value) => value ? null : {})}>
          {creating ? "收起" : <><UserPlus size={16} />{role === "owner" ? "新建子账号" : "新建账号"}</>}
        </button>}
      </div>
    </header>
    {notice && <p className="account-admin-notice" role="status">{notice}</p>}
    {error && <p className="account-admin-error" role="alert">{error}</p>}

    {tab === "trail" ? <Trail accounts={accounts} filter={trailFilter} onClear={() => setTrailFilter(null)} onLock={lock} /> : <>
      {owner && <TeamBoard owner={owner} members={members} />}
      {creating && <form ref={createForm} className="account-admin-create" onSubmit={(event) => void create(event)}>
        {createParent && role === "admin" && <p className="account-admin-muted">给 {createParent.displayName || createParent.phone} 开子账号，共用他的算力。</p>}
        <label>手机号<input required inputMode="numeric" pattern="1[3-9][0-9]{9}" maxLength={11} value={form.phone} onChange={(event) => setForm({ ...form, phone: event.target.value })} /></label>
        <label>初始密码<input required minLength={8} maxLength={64} value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} /></label>
        <label>名称<input maxLength={40} value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} /></label>
        <label>备注<input maxLength={200} value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} /></label>
        <label>到期时间{parentLimit ? `（空 = 随主账号，最晚 ${timeText(parentLimit)}）` : "（可空）"}<input type="datetime-local" max={parentLimit ? minuteValue(parentLimit) : undefined} value={form.expires} onChange={(event) => setForm({ ...form, expires: event.target.value })} /></label>
        {createParent && <label>额度（万算力，空 = 不限）<input inputMode="decimal" value={form.quota} onChange={(event) => setForm({ ...form, quota: event.target.value })} /></label>}
        <button type="submit" className="account-admin-primary" disabled={busy}>建好账号</button>
      </form>}
      <div className="account-admin-tools"><input type="search" placeholder="搜手机号、名称或备注" aria-label="搜索账号" value={query} onChange={(event) => setQuery(event.target.value)} /><span>共 {accounts.length} 个账号</span></div>
      <div className="account-admin-list">
        {!shown.length && <p className="account-admin-muted">{role === "owner" && accounts.length <= 1 ? "还没有子账号，点右上角新建。" : "没有找到账号。"}</p>}
        {shown.map((item) => {
          const self = item.id === selfId || (Boolean(selfPhone) && item.phone === selfPhone);
          const open = openId === item.id;
          const locked = self || item.isAdmin;
          const seatsLocked = role !== "admin" || (locked && !self);
          const parent = item.parentId ? byId.get(item.parentId) : undefined;
          const isTop = !item.parentId && !item.isAdmin;
          const showBalance = !item.parentId && (isTop || (role === "admin" && self)) && item.balance !== undefined;
          return <article className={`account-admin-row${item.parentId ? " is-member" : ""}`} key={item.id}>
            <div className="account-admin-summary">
              <div className="account-admin-who">
                <strong>{item.phone || "待设置手机号"}{self && <em>我</em>}{item.isAdmin && <em className="is-admin">管理员</em>}{item.parentId && role === "admin" && <em>子账号</em>}</strong>
                <span>{[item.displayName, item.note].filter(Boolean).join(" · ") || "未填名称"}</span>
              </div>
              <div className="account-admin-facts">
                <span className={item.status === "active" ? "is-on" : "is-off"}>{item.status === "active" ? "正常" : "已停用"}</span>
                <span>到期：{timeText(item.expiresAt, parent?.expiresAt ? "随主账号" : "长期有效")}</span>
                {item.parentId ? <QuotaMeter item={item} /> : showBalance && (item.balance! < 0 ? <span className="is-off">欠 {wan(-item.balance!)}</span> : <span>剩余 {wan(item.balance!)}</span>)}
                <span>本月用 {wan(item.usage.monthPoints)}</span>
              </div>
              <div className="account-admin-mode" role="group" aria-label="登录方式">
                <button type="button" aria-pressed={item.multiDevice} disabled={busy || seatsLocked} onClick={() => { if (!item.multiDevice) void act({ id: item.id, action: "multi-device", enabled: true }, "已改为通用，可以多台电脑同时登录。"); }}>通用</button>
                <button type="button" aria-pressed={!item.multiDevice} disabled={busy || seatsLocked || locked} onClick={() => { if (item.multiDevice) confirmFirst(`single-${item.id}`, () => void act({ id: item.id, action: "multi-device", enabled: false }, "已改为一台电脑，只保留最近使用的那台，其他电脑已下线。")); }}>{confirming === `single-${item.id}` ? "再点确认" : "一台电脑"}</button>
              </div>
              <button type="button" className="account-admin-more" aria-expanded={open} onClick={() => { setOpenId(open ? null : item.id); setConfirming(""); }}>{open ? "收起" : "管理"}</button>
            </div>
            {open && <div className="account-admin-detail">
              <h2>已登录的电脑</h2>
              {item.devices.length ? <ul>{item.devices.map((device) => <li key={device.id}>
                <span>电脑 {device.label}</span><span>首次登录 {timeText(device.createdAt)}</span><span>最近使用 {timeText(device.lastSeenAt)}</span>
                {!locked && <button type="button" disabled={busy} onClick={() => confirmFirst(`device-${device.id}`, () => void act({ id: item.id, action: "device-sign-out", deviceId: device.id }, "这台电脑已下线。"))}>{confirming === `device-${device.id}` ? "再点确认" : "让它下线"}</button>}
              </li>)}</ul> : <p className="account-admin-muted">目前没有电脑登录。最近登录：{timeText(item.lastLoginAt)}</p>}
              <div className="account-admin-actions">
                {!locked && <>
                  <ExpiryEditor value={item.expiresAt} limit={parent?.expiresAt ?? null} busy={busy} onInvalid={(message) => { setNotice(""); setError(message); }} onSave={(next) => void act({ id: item.id, action: "expires", expiresAt: next }, next ? "到期时间已更新。" : item.parentId ? "已改为随主账号到期。" : "已改为长期有效。")} />
                  {item.parentId && <QuotaEditor value={item.quotaPoints} busy={busy} onSave={(next) => void act({ id: item.id, action: "quota", quotaPoints: next }, next === null ? "已改为不限额度。" : `额度已改为 ${wan(next)}。`)} />}
                  <button type="button" disabled={busy} onClick={() => confirmFirst(`status-${item.id}`, () => void act({ id: item.id, action: "status", status: item.status === "active" ? "disabled" : "active" }, item.status === "active" ? "已停用，这个账号的电脑全部下线。" : "已启用。"))}>{confirming === `status-${item.id}` ? "再点确认" : item.status === "active" ? "停用" : "启用"}</button>
                  {item.setUp && <button type="button" disabled={busy} onClick={() => confirmFirst(`reset-${item.id}`, () => { const next = newPassword(); void act({ id: item.id, action: "reset-password", password: next }, `密码已重置为 ${next}，请发给对方（只显示这一次）。这个账号的电脑已全部下线。`); })}>{confirming === `reset-${item.id}` ? "再点确认" : "重置密码"}</button>}
                  {item.devices.length > 0 && <button type="button" disabled={busy} onClick={() => confirmFirst(`signout-${item.id}`, () => void act({ id: item.id, action: "sign-out" }, "这个账号的电脑已全部下线。"))}>{confirming === `signout-${item.id}` ? "再点确认" : "全部下线"}</button>}
                </>}
                {role === "admin" && (isTop || item.parentId || self) && <RechargeEditor busy={busy} onSave={(points, note, requestId) => act({ id: item.id, action: "recharge", points, note, requestId }, `已${points > 0 ? "加" : "扣"} ${wan(Math.abs(points))}${item.parentId ? "（进主账号的共用算力）" : ""}。`)} />}
                {role === "admin" && isTop && item.setUp && <button type="button" disabled={busy} onClick={() => { setCreating({ parentId: item.id }); setForm(blankForm()); }}>开子账号</button>}
                <button type="button" onClick={() => { setTrailFilter(item); setTab("trail"); }}>看记录</button>
              </div>
              {locked && <p className="account-admin-muted">{self ? (role === "admin" ? "这是你自己的账号，停用或重置密码请到网页后台操作。" : "这是你自己的账号，需要改动请到网页后台操作。") : "这是管理员账号，需要改动请到网页后台操作。"}</p>}
            </div>}
          </article>;
        })}
      </div>
    </>}
  </section>;
}
