import { useEffect, useRef, useState } from "react";
import { useSlowFlag } from "./use-slow-flag";
import { AssetPicker, AssetPreview, AssetThumb } from "./BatchAssets";
import { Asset, Batch, Candidate, Collection, Group, Groups, batchStatus, callBatch, groupNames, videoUrl } from "./batch-studio-api";
import "./BatchCreativePage.css";
import { NarrationTemplatePicker } from "./NarrationTemplatePicker";
import narrationTemplates from "../../remotion-packaging/narration-templates.json";
import { AdLawHint, BatchCreativeBrief, BatchTopicChoices, emptyCreativeBrief, expressionText } from "./BatchCreativeBrief";
import { BatchSoundSettings } from "./BatchSoundSettings";
import { VideoDownloadButton } from "./VideoPresentation";
import { BatchMaterialBoard } from "./BatchMaterialBoard";
import { FileDropZone, hasDraggedFiles } from "./FileDropZone";
import { CARRIED_ASSETS_WAIT, carriedAssetsAutosave, createDraftQueue, createPendingDraftSlot, discardPendingDraft, isDeterministicDraftError, restoreNotice, restorePendingDraft, retryHold, waitForDraftWrites } from "./batch-draft-queue";
import { type RecoveryVoice, approvedVoiceIds as approvedIn } from "./batch-voice-recovery";
import { LayoutTemplate, Clapperboard, ArrowLeft, ArrowRight, Plus } from "lucide-react";
import { MixCount, MixPlayer, MixProgress, MixSteps, type MixRow } from "./MixWidgets";
import { AgentStage } from "./AgentStage";
import { mixStageModel } from "./mix-stage";
import { UsedExample } from "./used-before";

type VoiceItem = RecoveryVoice & { displayName: string; provider?: string; digitalHumanDefault?: boolean; productApproved?: boolean; autoSelectPriority?: number };

type Props = { initial?: { assetIds?: string[]; collection?: Collection; batchId?: string }; onInitialConsumed?: (initial: NonNullable<Props["initial"]>) => void; onOpenHistory: () => void; onOpenMaterials: () => void; onOpenDiagnostics?: (context?: { module: string; taskId?: string }) => void };
const emptyGroups = (): Groups => ({ opening: [], middle: [], ending: [] });
const activeStatuses = new Set(["queued", "analyzing", "rendering", "ready_for_review"]);
const preferredVoiceStorageKey = "batch-studio-preferred-voice";
function preferredVoice(fallback?: string) {
  try {
    const saved = localStorage.getItem(preferredVoiceStorageKey);
    return saved === null ? fallback : saved || undefined;
  } catch { return fallback; }
}
function batchLabel(b: Batch) {
  const date = new Date(b.created_at || b.updated_at);
  const when = Number.isNaN(date.getTime()) ? "日期未知" : date.toLocaleString("zh-CN", { hour12: false });
  return `${when} · #${b.batch_id.slice(-6).toUpperCase()} · ${b.title}`;
}
// Follow-script shots carry no frame description; name the material by its order instead.
function materialLabel(batch: Batch | null | undefined, assetId: string) {
  const ids = Array.from(new Set((batch?.available_shots || []).map((shot) => shot.asset_id)));
  const index = ids.indexOf(assetId);
  return index >= 0 ? `素材 ${index + 1}` : "素材";
}
function scriptBody(candidate: Candidate) {
  const paragraphs = candidate.phrases?.map((phrase) => phrase.text).join("\n\n") || "";
  return paragraphs.replace(/\s/g, "") === candidate.narration.replace(/\s/g, "") ? paragraphs : candidate.narration;
}


const RESOURCE_READING = "正在读取";

export function BatchCreativePage({ initial, onInitialConsumed, onOpenHistory, onOpenMaterials, onOpenDiagnostics }: Props) {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [groups, setGroups] = useState<Groups>(emptyGroups);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [brief, setBrief] = useState(emptyCreativeBrief);
  const [materialContext, setMaterialContext] = useState("");
  const [cta, setCta] = useState("");
  const [count, setCount] = useState("");
  const [collectionId, setCollectionId] = useState("");
  const [settings, setSettings] = useState<Batch["settings"]>(() => {
    let saved: Batch["settings"] = {};
    try { saved = JSON.parse(localStorage.getItem("batch-studio-settings") || "{}"); } catch { /* Use defaults if stored settings are unavailable. */ }
    // The strict switch is per batch: it also governs the paid draft review, before the switch is on screen.
    delete saved.strict_visual_review;
    // A typed title belongs to its batch; a new batch starts without one.
    delete saved.display_title;
    return { minimum_duration_seconds: 30, music_mode: "auto", music_track_ids: [], ...saved, voice_persona_id: preferredVoice(saved?.voice_persona_id), workflow_version: 2 };
  });
  const [voices, setVoices] = useState<VoiceItem[]>([]);
  // The whole voice catalog (approved or not), for the recovery card; null until read.
  const [catalog, setCatalog] = useState<RecoveryVoice[] | null>(null);
  const [brands, setBrands] = useState<{ brandProfileId: string; name: string }[]>([]);
  const [picker, setPicker] = useState<Group | null>(null);
  const [preview, setPreview] = useState<Asset | null>(null);
  const [editing, setEditing] = useState<Candidate | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [resources, setResources] = useState<Record<string, string>>({ 素材: RESOURCE_READING, 制作记录: RESOURCE_READING, 素材集: RESOURCE_READING, 声音: RESOURCE_READING, 品牌: RESOURCE_READING });
  // Reading is routine and does not lock the page: only failures, or a read that is really slow, get a note.
  const slowResources = useSlowFlag(Object.values(resources).includes(RESOURCE_READING));
  const [moreBatches, setMoreBatches] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  // The edit the engine last rejected outright. The queue holds it without retrying, so
  // the retry buttons name that rejection instead of waiting for a save that never comes.
  const [rejectedEdit, setRejectedEdit] = useState<{ fingerprint: string; owner: number; message: string } | null>(null);
  const [soundDirty, setSoundDirty] = useState(false);
  const [visibleCandidates, setVisibleCandidates] = useState(12);
  const [selectedCounts, setSelectedCounts] = useState<Record<string, string>>({});
  const [flowView, setFlowView] = useState<number | null>(null);
  const manualCount = useRef(false);
  const selectedId = useRef<string | null>(null);
  const draftOwner = useRef(0);
  const mounted = useRef(true);
  const latestFingerprint = useRef("");
  const approvedVoiceIds = useRef<Set<string> | null>(null);
  // Save-failure notices: the latest one is cleared once that edit saves, and one for an
  // edit the user moved on from survives the batch that "选择任务" loads next.
  const draftFailure = useRef("");
  const droppedNotice = useRef("");
  const [draftSlot] = useState(() => createPendingDraftSlot(localStorage));
  const [draftQueue] = useState(() => createDraftQueue<Record<string, unknown> & { batch_id?: string }, Batch>({
    save: (value) => callBatch<Batch>("save", value),
    hold: isDeterministicDraftError,
    active: (value) => { if (mounted.current) setSaving(value); },
    saved: (value, fingerprint, owner) => {
      if (owner !== draftOwner.current) return;
      draftSlot.saved(fingerprint, owner, value);
      try { localStorage.setItem("batch-studio-draft-id", value.batch_id); } catch { /* Main-process save is authoritative. */ }
      if (!mounted.current || owner !== draftOwner.current) return;
      selectedId.current = value.batch_id;
      setBatch(value);
      setRejectedEdit(null);
      if (fingerprint === latestFingerprint.current) {
        setDirty(false);
        const failure = draftFailure.current;
        if (failure) setNotice((current) => current === failure ? "" : current);
      }
    },
    failed: (error, owner, fingerprint, dropped) => {
      // The user moved on from an edit the engine rejected twice: keep a copy instead of
      // replaying it on the next open. Leaving the page keeps it cached, so the next open
      // can still restore it once the cause is fixed elsewhere (e.g. the voice approved).
      if (dropped && mounted.current) discardPendingDraft(localStorage, String((error as { code?: string }).code), fingerprint);
      if (!mounted.current || owner !== draftOwner.current) return;
      const message = `${dropped ? "上一份编辑未能保存" : "草稿尚未保存"}：${(error as Error).message}`;
      if (dropped) droppedNotice.current = message;
      else draftFailure.current = message;
      if (isDeterministicDraftError(error)) setRejectedEdit({ fingerprint, owner, message: (error as Error).message });
      setNotice(message);
    },
  }));
  // A voice this computer cannot use is never reported as "unavailable": starting or
  // continuing switches it to one that works and the batch says so (voice_notice).
  function voiceWarning(b: Batch) {
    return b.voice_notice || "";
  }
  function applyVoices(items: VoiceItem[]) {
    approvedVoiceIds.current = approvedIn(items);
    setCatalog(items);
    const approved = items.filter((v) => v.approvalStatus === "approved" && v.provider === "volcengine");
    setVoices(approved);
    return approved;
  }
  const running = Boolean(batch?.task_id && activeStatuses.has(batch.task_status || ""));
  const paused = batch?.task_status === "paused";
  const [abandonConfirmed, setAbandonConfirmed] = useState(false);
  // A tick is for the batch it was given on, never carried to another one.
  useEffect(() => { setAbandonConfirmed(false); }, [batch?.batch_id]);
  const locked = busy || restoring || running || paused || Boolean(batch?.archived);
  const scriptFlow = !batch || settings.workflow_version === 2;
  const modern = !batch || batch.brief_version === 1;
  const visualFlow = modern && scriptFlow;
  const options = batch?.script_options || [];
  const chosen = options.filter((option) => selectedCounts[option.candidate_id] !== undefined);
  const chosenTotal = chosen.reduce((sum, option) => sum + (Number(selectedCounts[option.candidate_id]) || 0), 0);
  const countsValid = chosen.length > 0 && (!modern || chosen.length === 1) && chosenTotal <= 300 && chosen.every((option) => {
    const value = Number(selectedCounts[option.candidate_id]);
    return Number.isInteger(value) && value >= 1 && value <= 300;
  });
  const materialIds = [...new Set(Object.values(groups).flat())];
  const total = materialIds.length;
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const elapsed = batch?.activity?.started_at ? Math.max(0, Math.floor(((running ? now : new Date(batch.updated_at).getTime()) - new Date(batch.activity.started_at).getTime()) / 1000)) : 0;
  const totalElapsed = Math.floor((batch?.stage_times || []).reduce((sum, stage) => sum + Math.max(0,
    (stage.finished_at ? Date.parse(stage.finished_at) : now) - Date.parse(stage.started_at)), 0) / 1000);

  async function refreshAssets() {
    const r = await window.xiaoxiContent?.library.list({ limit: 500 });
    if (!r?.ok) throw new Error(r?.error || "我的素材尚未连接");
    if (mounted.current) setAssets(r.data?.items as Asset[] || []);
  }
  async function refreshBatches(offset = 0) {
    const result = await callBatch<{ batches: Batch[]; has_more?: boolean }>("list", { limit: 60, offset });
    if (!mounted.current) return;
    setBatches(previous => offset ? [...previous, ...result.batches.filter(item => !previous.some(old => old.batch_id === item.batch_id))] : result.batches);
    setMoreBatches(Boolean(result.has_more));
  }
  function load(b: Batch) {
    draftOwner.current += 1;
    draftQueue.cancelPending();
    setFlowView(null);
    // Keep the modern full copy separate from the optional material context.
    // expressionText is still useful for legacy briefs, but rehydrating a
    // provided script with the context appended changes the user's words and
    // can make the context look like spoken narration.
    setBrief({ target_audience: b.target_audience || "",
      expression: b.brief_version === 1 ? (b.expression || "") : expressionText(b),
      script_source: b.brief_version === 1 && !b.expression?.trim() ? "provided" : b.script_source || "ideas", script_action: b.script_action || "rewrite" });
    selectedId.current = b.batch_id; setBatch(b); setGroups(b.groups); setTitle(b.title); setDescription(b.description); setMaterialContext(b.material_context || ""); setCta(b.cta); setCollectionId(b.collection_id || ""); setSettings(b.settings || {});
    setSelectedCounts(b.script_selections ? Object.fromEntries(b.script_selections.map((item) => [item.script_id, String(item.count)]))
      : b.selected_script_id ? { [b.selected_script_id]: String(b.target_count || 1) }
      : b.script_options?.length === 1 ? { [b.script_options[0].candidate_id]: "1" } : {});
    setSoundDirty(false);
    setCount(b.target_count ? String(b.target_count) : b.recommended_count ? String(b.recommended_count) : ""); manualCount.current = b.target_count != null; setDirty(false); setNotice([droppedNotice.current, voiceWarning(b)].filter(Boolean).join(" "));

  }
  async function run(action: () => Promise<void>) {
    setBusy(true); setNotice(""); droppedNotice.current = "";
    try { await action(); } catch (e) { setNotice((e as Error).message); } finally { setBusy(false); }
  }
  useEffect(() => {
    let cancelled = false;
    const owner = draftOwner.current;
    const active = () => !cancelled && mounted.current && owner === draftOwner.current;
    function resource(name: string, read: () => Promise<void>) {
      void read().then(() => {
        if (!cancelled) setResources(previous => ({ ...previous, [name]: "" }));
      }).catch(error => {
        if (!cancelled) setResources(previous => ({ ...previous, [name]: error.message || "读取失败，请重新进入页面重试" }));
      });
    }
    function readResources() {
      // Draft restoration owns the serialized worker first; catalogs follow without locking the editor.
      resource("素材", refreshAssets);
      resource("制作记录", () => refreshBatches());
      resource("素材集", async () => {
        const result = await callBatch<{ collections: Collection[] }>("collections");
        if (!cancelled) setCollections(result.collections);
      });
      const creative = (window.xiaoxiContent as unknown as { creative?: { listAutoMixVoicePersonas: () => Promise<{ ok?: boolean; error?: string; data?: { items: VoiceItem[] } }>; listBrandProfiles: () => Promise<{ ok?: boolean; error?: string; data?: { items: typeof brands } }> } })?.creative;
      resource("声音", async () => {
        const result = await creative?.listAutoMixVoicePersonas();
        if (!result?.ok || !result.data) throw new Error(result?.error || "声音目录暂时不可用");
        if (cancelled) return;
        applyVoices(result.data.items || []);
      });
      resource("品牌", async () => {
        const result = await creative?.listBrandProfiles();
        if (!result?.ok || !result.data) throw new Error(result?.error || "品牌目录暂时不可用");
        if (!cancelled) setBrands(result.data.items || []);
      });
    }
    void (async () => {
      // The previous page may still be saving a newly created batch. Recover its ID first.
      await waitForDraftWrites();
      if (!active()) return;
      // Never replays onto a batch past drafting, keeps the edit through transient
      // failures, and backs it up once a deterministic rejection stops the replay. The
      // edit is replayed whichever batch this page opens, so it is not left behind for
      // the first keystroke here to replace.
      const restore = await restorePendingDraft<Batch>({
        storage: localStorage,
        get: (batchId) => callBatch<Batch>("get", { batch_id: batchId }),
        save: (value) => callBatch<Batch>("save", value),
      });
      if (!active()) return;
      if (restore.kind === "restored" && (!initial?.batchId || restore.batch.batch_id === initial.batchId)) {
        localStorage.setItem("batch-studio-draft-id", restore.batch.batch_id);
        load(restore.batch);
        if (initial && mounted.current) onInitialConsumed?.(initial);
        return;
      }
      const notices = [restoreNotice(restore)];
      let loaded: Batch | null = null;
      if (initial?.batchId) {
        loaded = await callBatch<Batch>("get", { batch_id: initial.batchId });
        if (!active()) return;
        load(loaded);
      }
      else if (initial?.assetIds) {
        setGroups({ opening: [], middle: initial.assetIds, ending: [] }); setCollectionId(initial.collection?.collection_id || ""); setTitle(initial.collection?.name || ""); setBrief({ target_audience: "", expression: initial.collection?.description || "", script_source: initial.collection?.description?.trim() ? "ideas" : "provided" });
        // Saving the carried-in materials at once would push a kept edit into the backup unseen.
        if (carriedAssetsAutosave(restore)) setDirty(true); else notices.push(CARRIED_ASSETS_WAIT);
      }
      else {
        const savedId = localStorage.getItem("batch-studio-draft-id");
        if (savedId) {
          try { const restored = await callBatch<Batch>("get", { batch_id: savedId }); if (!active()) return; if (!restored.archived) load(loaded = restored); }
          catch { notices.push("上次草稿暂时无法读取，可从制作记录重新打开。"); }
        }
      }
      notices.push(loaded ? voiceWarning(loaded) : "");
      if (notices.some(Boolean)) setNotice(notices.filter(Boolean).join(" "));
      // The mounted editor owns this request now. A later visit must restore its
      // saved edits instead of replaying the original material selection.
      if (initial && mounted.current) onInitialConsumed?.(initial);
    })().catch(error => {
      if (!cancelled && mounted.current) setNotice(error.message || "草稿暂时无法恢复，请从制作记录重新打开。");
    }).finally(() => { if (!cancelled && mounted.current) { setRestoring(false); readResources(); } });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; void draftQueue.flush().catch(() => undefined); };
  }, [draftQueue]);
  useEffect(() => {
    if (!running && options.length === 1 && !chosen.length && !dirty) setSelectedCounts({ [options[0].candidate_id]: "1" });
  }, [running, options.length, chosen.length, dirty]);
  useEffect(() => {
    if (!batch?.batch_id || !running) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const id = batch.batch_id;
    let version = `${batch.updated_at}:${batch.task_status}:${batch.progress}`;
    async function poll() {
      try {
        const status = await callBatch<Pick<Batch, "updated_at" | "task_status" | "progress">>("status", { batch_id: id });
        const nextVersion = `${status.updated_at}:${status.task_status}:${status.progress}`;
        // Activity heartbeats and provider-stage messages are stored on the
        // batch, while the task row can keep the same updated_at/progress
        // during one long cloud request. Always refresh the public batch while
        // active so the customer sees the real phase instead of a frozen
        // "processing" label. This is local IPC only; it never submits a new
        // provider request.
        const b = await callBatch<Batch>("get", { batch_id: id });
        if (cancelled || selectedId.current !== id) return;
        version = nextVersion;
        setBatch(b);
        setSettings(b.settings || {});
        if (!manualCount.current && b.recommended_count > 0) setCount(String(b.settings.workflow_version === 2 ? b.target_count || 1 : b.recommended_count));
        if (!activeStatuses.has(b.task_status || "")) { await refreshBatches(); return; }
      } catch (e) { if (!cancelled) setNotice((e as Error).message); }
      if (!cancelled) timer = setTimeout(poll, 1800);
    }
    timer = setTimeout(poll, 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [batch?.batch_id, running]);

  function changeGroups(next: Groups) { setGroups(next); setDirty(true); }
  function changeSoundSettings(next: Batch["settings"]) {
    if (next.voice_persona_id !== settings.voice_persona_id) {
      try { localStorage.setItem(preferredVoiceStorageKey, next.voice_persona_id || ""); }
      catch { setNotice("声音已用于当前批次，但未能记住默认声音，请检查本地存储。"); }
    }
    setSettings(next); setSoundDirty(true);
  }
  function draft() {
    const target = scriptFlow ? 1 : count.trim() ? Number(count) : null;
    if (target !== null && (!Number.isInteger(target) || target < 1 || target > 300)) throw new Error("请填写 1 到 300 的整数。");
    return { ...(selectedId.current ? { batch_id: selectedId.current } : {}), collection_id: collectionId || null, groups, title: title.trim() || "批量创作", description: modern ? "" : description, material_context: materialContext, cta, target_count: target, settings: productionSettings, ...(modern ? { brief_version: 1, ...brief, script_source: suppliedScript ? "provided" : "ideas", script_action: brief.expression.trim() ? (brief.script_action === "expand" ? "expand" : "rewrite") : "generate" } : {}) };
  }
  const suppliedScript = modern && brief.script_source === "provided" && !!brief.expression.trim();
  const productionSettings: Batch["settings"] = modern ? { ...settings, music_mode: settings.music_mode === "none" ? "none" : "auto", music_track_ids: [], video_template: "topic_fixed", strict_visual_review: false, minimum_duration_seconds: suppliedScript ? 0 : Math.max(30, settings.minimum_duration_seconds || 30) } : settings;
  const draftFingerprint = JSON.stringify([groups, title, description, brief, materialContext, cta, count, collectionId, settings]);
  latestFingerprint.current = draftFingerprint;
  useEffect(() => {
    if (!dirty || busy || restoring || running || submitting) return;
    try {
      const value = draft();
      // The batch state this edit starts from, so a later replay can tell whether the batch changed since.
      const base = batch && value.batch_id && batch.batch_id === value.batch_id ? batch.updated_at : undefined;
      draftSlot.write({ draft: value, fingerprint: draftFingerprint, ...(base ? { base_updated_at: base } : {}) }, draftOwner.current);
      draftQueue.enqueue(value, draftFingerprint, draftOwner.current);
    }
    catch (error) { setNotice((error as Error).message); }
  }, [dirty, busy, restoring, running, submitting, draftFingerprint]);
  async function start(action: "recommend" | "samples" | "continue" | "scripts") {
    if (draftQueue.busy()) return;
    draftQueue.cancelPending();
    // The call consumes the trusted click immediately; saving the draft happens
    // in the main process before starting the task, without a renderer timer race.
    setSubmitting(true);
    try { await run(async () => {
      if (modern && action === "scripts" && !brief.target_audience.trim()) throw new Error("请填写这条视频想给谁看。");
      const payload = action === "continue" ? { batch_id: batch?.batch_id } : { draft: draft() };
      const b = await callBatch<Batch>(action, payload);
      draftSlot.started(draftOwner.current);
      localStorage.setItem("batch-studio-draft-id", b.batch_id);
      selectedId.current = b.batch_id; setBatch(b); setDirty(false); setSoundDirty(false);
      setFlowView(null);
      if (action === "scripts") setSelectedCounts({});
      localStorage.setItem("batch-studio-settings", JSON.stringify(settings));
      await refreshBatches();
    }); } finally { setSubmitting(false); }
  }
  async function confirmScript() {
    if (!batch || !countsValid) return;
    setSubmitting(true);
    try { await run(async () => {
      const b = await callBatch<Batch>("confirm", { batch_id: batch.batch_id, settings: productionSettings,
        selections: chosen.map((option) => ({ script_id: option.candidate_id, revision: option.revision, count: Number(selectedCounts[option.candidate_id]) })) });
      setBatch(b); setDirty(false); setSoundDirty(false);
      setFlowView(null);
      localStorage.setItem("batch-studio-settings", JSON.stringify(settings));
      await refreshBatches();
    }); } finally { setSubmitting(false); }
  }
  async function recoverPlanning() {
    // As in start(): the call consumes the trusted click at once, so nothing is awaited
    // before it. The buttons wait for the autosave (disabled while an edit is unsaved)
    // and no queued older edit may land after the retry has started.
    if (!batch || draftQueue.busy()) return;
    draftQueue.cancelPending();
    setSubmitting(true);
    try { await run(async () => {
      const b = await callBatch<Batch>("resolve", {
        batch_id: batch.batch_id,
        user_confirmed_retry: true,
        resolution: "retry_planning",
      });
      selectedId.current = b.batch_id; setBatch(b);
      await refreshBatches();
    }); } finally { setSubmitting(false); }
  }
  // Back to an empty form for a new video (after archiving or giving up on a batch).
  function clearToNewBatch() {
    draftOwner.current += 1; draftQueue.cancelPending();
    localStorage.removeItem("batch-studio-draft-id");
    setFlowView(null); selectedId.current = null; setBatch(null); setGroups(emptyGroups()); setTitle(""); setDescription(""); setBrief(emptyCreativeBrief()); setMaterialContext(""); setCta(""); setCount(""); setCollectionId(""); setSelectedCounts({}); setSoundDirty(false); setDirty(false);
    setSettings({ ...settings, voice_persona_id: voices.find((voice) => voice.voicePersonaId === preferredVoice(settings.voice_persona_id))?.voicePersonaId, workflow_version: 2, music_mode: "auto", music_track_ids: [], minimum_duration_seconds: Math.max(30, settings.minimum_duration_seconds || 30) });
    manualCount.current = false;
  }
  // Field report 09b30c69 (2026-11-18): a voice check ended "结果不明", the batch stopped, and
  // archive, cancel and 新建视频 were all closed. Giving up records it and archives the batch;
  // nothing is submitted again.
  async function abandonBatch() {
    if (!batch || draftQueue.busy()) return;
    draftQueue.cancelPending();
    setSubmitting(true);
    try { await run(async () => {
      await callBatch("abandon", { batch_id: batch.batch_id, user_confirmed: true });
      setAbandonConfirmed(false);
      clearToNewBatch();
      await refreshBatches();
      setNotice("已放弃这条视频，可以直接新建一条。已做好的成片和本地素材都保留。");
    }); } finally { setSubmitting(false); }
  }
  async function recoverVoice() {
    if (!batch || draftQueue.busy()) return;
    draftQueue.cancelPending();
    setSubmitting(true);
    try { await run(async () => {
      const b = await callBatch<Batch>("voice-resolve", {
        batch_id: batch.batch_id,
        user_confirmed_retry: true,
        resolution: "retry_voice",
      });
      selectedId.current = b.batch_id; setBatch(b);
      await refreshBatches();
    }); } finally { setSubmitting(false); }
  }
  async function importTo(group: Group, folder = false) {
    await run(async () => {
      const r = folder ? await window.xiaoxiContent?.library.chooseFolder({ recursive: true }) : await window.xiaoxiContent?.library.chooseFiles();
      if (!r?.ok) { if (r?.code === "CONTENT_DIALOG_CANCELLED") return; throw new Error(r?.error || "导入失败"); }
      const ids = r.data?.items.map((a) => a.assetId) || [];
      changeGroups({ ...groups, [group]: [...new Set([...groups[group], ...ids])] }); await refreshAssets();
    });
  }
  // Files or folders dragged in from another window (user request 2026-11-18).
  async function importDropped(group: Group, files: File[]) {
    if (locked || !files.length) return;
    await run(async () => {
      const library = window.xiaoxiContent?.library as { importDropped?: (files: File[]) => Promise<{ ok: boolean; error?: string; data?: { items: { assetId: string }[]; skippedCount?: number; unreadableFolders?: number } }> } | undefined;
      const r = await library?.importDropped?.(files);
      if (!r?.ok) throw new Error(r?.error || "拖进来的文件没能添加，请换用「添加文件」按钮。");
      const ids = r.data?.items.map((a) => a.assetId) || [];
      changeGroups({ ...groups, [group]: [...new Set([...groups[group], ...ids])] }); await refreshAssets();
      const skipped = Number(r.data?.skippedCount || 0);
      const folders = Number(r.data?.unreadableFolders || 0);
      const parts = [skipped - folders > 0 ? `${skipped - folders} 个文件不是视频或图片` : "", folders ? `${folders} 个文件夹打不开` : ""].filter(Boolean);
      if (parts.length) setNotice(`已添加 ${ids.length} 个素材；${parts.join("，")}，已跳过。`);
    });
  }
  const shownCandidates = [...(batch?.candidates || [])].sort((a, b) => (a.production_index || 0) - (b.production_index || 0)).slice(0, batch?.target_count || batch?.recommended_count || 3);
  const completed = shownCandidates.filter((c) => c.status === "completed").length;
  const pendingJobs = batch?.production_retry_available || (batch?.production_jobs ? batch.production_jobs.some((job) => ["queued", "processing"].includes(job.status)) : completed < (batch?.target_count || 1));
  const automaticVoice = voices.filter(voice => voice.productApproved).sort((a, b) =>
    Number(b.digitalHumanDefault === true) - Number(a.digitalHumanDefault === true)
      || (b.autoSelectPriority || 0) - (a.autoSelectPriority || 0))[0];
  const voiceSummary = settings.voice_persona_id
    ? voices.find(voice => voice.voicePersonaId === settings.voice_persona_id)?.displayName || '已选声音'
    : automaticVoice ? `自动（${automaticVoice.displayName}）` : '自动选择';
  const musicSummary = settings.music_mode === 'none' ? '不加配乐'
    : '自动';
  const continueHint = batch?.production_retry_available
    ? settings.strict_visual_review ? "继续会重新安排未完成作品的镜头并复核画面；已完成作品会保留。" : "继续会按文案顺序重新安排未完成作品的镜头；已完成作品会保留。"
    : "继续会从未完成的步骤接着做；已完成的分析、审核和成片会保留。";
  const continueAction = batch?.script_confirmation && pendingJobs && batch.status !== "outcome_unknown"
    ? <div><p className="batch-hint" role="status">{continueHint}</p><button data-batch-action="continue" disabled={locked || dirty} onClick={() => void start("continue")}>继续未完成作品</button></div>
    : null;
  const editRejected = rejectedEdit && rejectedEdit.owner === draftOwner.current && rejectedEdit.fingerprint === draftFingerprint ? rejectedEdit.message : undefined;
  // A voice this computer cannot use never holds anything here: the engine switches it to
  // one it can and says so in voice_notice (2026-11-17: the batch stopped with its voice
  // setting locked and greyed out, so the customer could do nothing).
  const recoveryHeld = retryHold({ saving, dirty, rejected: editRejected });
  const resumeHeld = "";
  const skippedJobs = batch?.production_jobs?.filter((job) => job.status === "skipped") || [];
  const flowStep = flowView ?? (dirty ? 0 : batch?.archived || batch?.script_confirmation || shownCandidates.length ? 3 : options.length ? 2 : running ? 1 : 0);
  const flowSteps = [
    { step: 0, label: "选择素材", enabled: !running },
    { step: 2, label: "确认文案与画面", enabled: !dirty && (options.length > 0 || running) },
    { step: 3, label: "制作与成片", enabled: Boolean(batch?.script_confirmation || shownCandidates.length || batch?.archived) },
  ];
  const showResults = !visualFlow || flowStep === 3;
  const making = Boolean(batch?.script_confirmation) && (running || paused || submitting || (pendingJobs && !batch?.archived && !["completed", "completed_with_errors", "failed", "cancelled"].includes(batch?.status || "")));
  const mixStep = flowStep === 0 ? 0 : flowStep < 3 ? 1 : making ? 2 : 3;
  const activity = batch?.activity;
  const ended = !running && !submitting && Boolean(batch && (["completed", "completed_with_errors", "failed", "cancelled"].includes(batch.status) || ["failed", "cancelled"].includes(batch.task_status || "")));
  const legacyPercent = activity?.total ? Math.round(((activity.completed || 0) / activity.total) * 100) : null;
  const progressPercent = submitting ? 1 : typeof activity?.overall_percent === "number"
    ? Math.max(0, Math.min(100, Math.round(activity.overall_percent))) : legacyPercent;
  const makingPhase = activity?.phase === "production" || activity?.phase === "finalizing" || activity?.phase === "complete";
  const heartbeatAge = activity?.heartbeat_at ? Math.max(0, Math.floor((now - Date.parse(activity.heartbeat_at)) / 1000)) : null;
  const providerWaiting = Boolean(activity?.provider_waiting);
  const providerElapsed = activity?.provider_started_at
    ? Math.max(0, Math.floor((now - Date.parse(activity.provider_started_at)) / 1000))
    : null;
  const failedState = Boolean(batch && ["failed", "needs_attention", "outcome_unknown", "insufficient_materials", "completed_with_errors"].includes(batch.status));
  const resourceFailures = Object.entries(resources).filter(([, message]) => message && message !== RESOURCE_READING);
  return <div className={`page batch-page${visualFlow ? " is-visual-flow" : ""}`}>
    <header className="batch-page-header"><div /><div className="batch-header-actions"><button type="button" disabled={busy || saving || running || paused} onClick={onOpenMaterials}>我的素材</button><button type="button" onClick={onOpenHistory}>制作记录</button><button disabled={busy || saving || restoring || running} onClick={() => void run(async () => {
      // A paused batch refuses edits, so its unsaved changes are dropped rather than saved (2026-11-18).
      if (paused) draftQueue.cancelPending(); else await draftQueue.flush();
      clearToNewBatch();
    })}><Plus size={15} />新建视频</button></div></header>
    <UsedExample topic="ai-editing" check={async () => Boolean((await callBatch<{ batches: Batch[] }>("list")).batches.length)} />
    {restoring && <p className="batch-hint" role="status">正在恢复上次编辑；可以继续切换页面。</p>}
    {slowResources && <p className="batch-hint" role="status">资料还在读取，不影响继续操作。</p>}
    {resourceFailures.length > 0 && <div className="batch-hint" role="status">{resourceFailures.map(([name, message]) => <p key={name}>{name}：{message}</p>)}</div>}
    {visualFlow && <MixSteps labels={["放素材", "挑文案", "等成片", "看成片"]} current={mixStep} enabled={[flowSteps[0].enabled, flowSteps[1].enabled, flowSteps[2].enabled, flowSteps[2].enabled].map(value => value && !submitting)} onChange={index => setFlowView([0, 2, 3, 3][index])} />}
    <details className="batch-workspace-tools"><summary>当前任务</summary><div className="batch-toolbar"><label>选择任务<select aria-label="当前批次" value={batch?.batch_id || ""} disabled={busy || saving || restoring} onChange={(e) => { const id = e.target.value; if (id) void run(async () => { await draftQueue.flush(); const owner = ++draftOwner.current; const next = await callBatch<Batch>("get", { batch_id: id }); if (mounted.current && owner === draftOwner.current) load(next); }); }}><option value="">新任务</option>{batch?.archived && <option value={batch.batch_id}>{batchLabel(batch)} · 已归档</option>}{batches.map((b) => <option value={b.batch_id} key={b.batch_id}>{batchLabel(b)} · {batchStatus[b.status] || b.status} · {b.completed_count || 0}/{b.target_count || "—"}</option>)}</select></label>{moreBatches && <button disabled={busy || saving} onClick={() => void run(() => refreshBatches(batches.length))}>加载更早记录</button>}
      {batch && !batch.archived && <button disabled={locked || batch.status === "outcome_unknown"} title="仅从批次列表移除，保留本地素材和成片" onClick={() => void run(async () => {
        // An edit still waiting for its save lands before the archive, never after it: a
        // content save would take the batch out of the archive, and its response would
        // select that batch again for the next edit on the cleared form.
        await draftQueue.flush();
        await callBatch("archive", { batch_id: batch.batch_id });
        clearToNewBatch();
        await refreshBatches(); setNotice("批次已归档，可在制作任务的已归档分类查看。本地素材和成片文件保留。");
      })}>归档批次</button>}
    </div>
    </details>
    {notice && <p className="batch-notice" role="alert">{notice}</p>}
    {batch?.music_notice && <p role="status" className="batch-notice">{batch.music_notice}</p>}
    {batch?.archived && <p className="batch-notice" role="status">这是已归档的批次，可查看记录、预览与导出已有成片。</p>}
    {submitting && !batch && <section className="batch-progress" role="status">正在提交素材并启动任务…</section>}
    {batch && (!visualFlow || running || paused || submitting || failedState) && <section className={`batch-progress${failedState ? " is-attention" : ""}`}>
      <MixProgress percent={ended ? (completed ? 100 : progressPercent) : progressPercent} phase={submitting ? "analysis" : activity?.phase} finished={ended && batch.status === "completed"} stopped={!running && !submitting && !ended}
        title={ended ? (batch.status === "completed" ? "本次制作已完成" : "本次任务已结束") : submitting ? "正在提交任务" : activity?.phase_label || (running ? "正在处理" : batchStatus[batch.status] || "处理中")}
        lines={[scriptFlow && !batch.script_confirmation ? `已有 ${options.length} 份文案` : `已做好 ${completed} / ${batch.target_count || "待定"} 条`]}
        rows={[]} hideStages />
      {/* AI 工作台（用户 2026-11-24）：素材理解、编剧、配音、配乐、封面、剪辑各是一个光标，取代原来的阶段条和每条进度行。 */}
      <AgentStage model={mixStageModel({ batch, candidates: shownCandidates, running, submitting, ended, scriptCount: options.length })} label="AI 剪辑组工作台" />
      <div className="batch-progress-content">
        {ended && <p className="batch-progress-message" role="status">{completed ? "已完成的作品可以查看和导出。" : "本次没有产出成片。"}请先查看下方原因，再决定是否调整素材和文案；软件不会自动重试。</p>}
        {!ended && (submitting || activity) && <div className="batch-live-progress">
          <p className="batch-progress-message" role="status" aria-live="polite" aria-atomic="true">{submitting ? "正在保存素材并启动任务…" : activity?.message}</p>
          {providerWaiting && <p className="batch-provider-wait" role="status">云端{activity?.provider_purpose || "审核"}正在返回结果；百分比依据真实完成量暂不变化{providerElapsed !== null ? `，已等待 ${Math.floor(providerElapsed / 60)} 分 ${providerElapsed % 60} 秒` : ""}。</p>}
          <div className="batch-progress-track">{progressPercent !== null ? <progress aria-label={activity?.message || "任务进度"} value={progressPercent} max={100} /> : <progress aria-label="正在等待服务返回结果" />}</div>
          <div className="batch-progress-meta">
            {activity?.item_total ? <span>正在处理第 {activity.item_index || 1}/{activity.item_total} {makingPhase ? "条作品" : "个素材"}{activity.item_name ? ` · ${activity.item_name}` : ""}</span> : activity?.total ? <span>{activity.completed || 0}/{activity.total}</span> : <span>当前阶段会保留已完成结果</span>}
            {!submitting && activity && <span>{totalElapsed > 0 && <>累计 {Math.floor(totalElapsed / 60)} 分 {totalElapsed % 60} 秒 · </>}{running ? "本次已用时" : "本次用时"} {Math.floor(elapsed / 60)} 分 {elapsed % 60} 秒{running && heartbeatAge !== null ? ` · ${heartbeatAge < 15 ? "刚刚更新" : `${heartbeatAge} 秒前更新`}` : ""}</span>}
          </div>
        </div>}
        {failedState && batch.reasons?.[0] && <p className="batch-progress-error" role="alert">{batch.reasons[0]}</p>}
        {batch.status === "outcome_unknown" && <p className="batch-provider-final" role="status">软件已停止继续等待，不会自动重复扣费；最后一次真实进度为 {progressPercent === null ? "未量化" : `${progressPercent}%`}。核对云端记录后，只从这里继续未完成步骤。</p>}
      </div>
      {onOpenDiagnostics && ["failed", "needs_attention", "outcome_unknown", "insufficient_materials", "completed_with_errors"].includes(batch.status) && <button type="button" onClick={() => onOpenDiagnostics({ module: "content_engine", taskId: batch.task_id || batch.batch_id })}>反馈这个问题</button>}
      {batch?.voice_notice && <p className="batch-hint" role="status">{batch.voice_notice}</p>}
      {batch.status === "outcome_unknown" && batch.planning_recovery_available && <div className="batch-planning-recovery">
        <span>原请求结果仍无法确认。请确认是否重试未完成规划；可能产生一次云端费用。{batch.planning_checkpoint ? ` 已保留${batch.planning_checkpoint.stage} ${batch.planning_checkpoint.completed}/${batch.planning_checkpoint.total}。` : ""}{recoveryHeld ? ` ${recoveryHeld}` : ""}</span>
        <button type="button" data-batch-action="resolve" className="batch-primary" disabled={busy || submitting || Boolean(recoveryHeld)} onClick={() => void recoverPlanning()}>确认风险，重试未完成规划</button>
      </div>}
      {batch.voice_recovery_available && <div className="batch-planning-recovery">
        <span>第三方配音或回听没有返回可用回执，系统已保留前面已完成的结果。请先核对对应平台记录，确认这次未生成可用音频后，仅重试未完成的语音步骤。{recoveryHeld ? ` ${recoveryHeld}` : ""}</span>
        <button type="button" data-batch-action="voice-resolve" className="batch-primary" disabled={busy || submitting || Boolean(recoveryHeld)} onClick={() => void recoverVoice()}>确认风险，仅重试未完成配音</button>
      </div>}
      {(paused || (batch.status === "outcome_unknown" && !running)) && !batch.archived && <div className="batch-abandon">
        <span className="batch-abandon-icon" aria-hidden="true">!</span>
        <div><strong>这条视频卡住了？</strong><span>{abandonConfirmed ? "确定放弃吗？已做好的成片会保留，不会重新提交，也不会重复扣费。" : "可以直接放弃，换一条新的接着做。"}</span></div>
        {abandonConfirmed ? <><button type="button" onClick={() => setAbandonConfirmed(false)}>先不放弃</button><button type="button" data-batch-action="abandon" className="batch-primary" disabled={busy || submitting} onClick={() => void abandonBatch()}>确定放弃，新建视频</button></>
          : <button type="button" className="batch-primary" disabled={busy || submitting} onClick={() => setAbandonConfirmed(true)}>放弃这条，新建视频</button>}
      </div>}
      {batch.task_id && (running || paused) && batch.status !== "outcome_unknown" && <>{resumeHeld && <p className="batch-hint" role="status">{resumeHeld}</p>}<button disabled={busy || Boolean(resumeHeld)} title={resumeHeld || undefined} onClick={() => void run(async () => {
        const action = paused ? "resume" : "pause";
        const r = await window.xiaoxiContent?.tasks[action]({ taskId: batch.task_id! });
        if (!r?.ok) throw new Error(r?.error); setBatch(await callBatch<Batch>("get", { batch_id: batch.batch_id }));
      })}>{paused ? "恢复任务" : "暂停"}</button><button disabled={busy} onClick={() => void run(async () => { const r = await window.xiaoxiContent?.tasks.cancel({ taskId: batch.task_id! }); if (!r?.ok) throw new Error(r?.error); setBatch(await callBatch<Batch>("get", { batch_id: batch.batch_id })); })}>取消本批任务</button></>}
      {completed > 0 && <button disabled={busy} onClick={() => void run(async () => { const r = await callBatch<{ canceled: boolean; filename: string; count: number; incomplete: boolean }>("export", { batch_id: batch.batch_id }); if (!r.canceled) setNotice(`已导出 ${r.count} 条至 ${r.filename}${r.incomplete ? "，部分文件不可用，请查看批次清单。" : "，包含视频、封面及发布文案。"}`); })}>导出已完成作品</button>}
    </section>}
    {visualFlow && flowStep === 0 && <fieldset disabled={locked} className="batch-form batch-visual-start">
      <div className="batch-start-layout">
        <div className={!total && assets.some(asset => !asset.archived && asset.availableLocationCount !== 0) ? 'batch-material-start has-library' : 'batch-material-start'}><details className="batch-collection-picker"><summary>使用素材集</summary><select aria-label="从素材集选材" value={collectionId} onChange={(event) => { const collection = collections.find((item) => item.collection_id === event.target.value); setCollectionId(event.target.value); if (collection) { changeGroups({ opening: [], middle: collection.asset_ids, ending: [] }); setBrief({ ...brief, expression: brief.expression || collection.description, script_source: brief.expression ? brief.script_source : collection.description?.trim() ? "ideas" : "provided" }); } }}><option value="">自由选材</option>{collections.map((item) => <option key={item.collection_id} value={item.collection_id}>{item.name}</option>)}</select></details>
        {!total && <div className="batch-library-preview" aria-label="从已有素材开始">{assets.filter(asset => !asset.archived && asset.availableLocationCount !== 0).slice(0, 8).map(asset => <button type="button" key={asset.assetId} onClick={() => changeGroups({ opening: [], middle: [asset.assetId], ending: [] })}><span className="batch-library-thumb"><AssetThumb asset={asset} /><span><Plus size={17} />选用</span></span><span title={asset.displayName}>{asset.displayName}</span></button>)}</div>}
        <BatchMaterialBoard assets={assets} selected={materialIds} onChange={(ids) => changeGroups({ opening: [], middle: ids, ending: [] })} onImport={(folder) => void importTo("middle", folder)} onDropFiles={locked ? undefined : (files) => void importDropped("middle", files)} onBrowse={() => setPicker("middle")} onPreview={setPreview} /></div>
        <div className="batch-brief-rail"><BatchCreativeBrief value={brief} onChange={(value) => { setBrief(value); setDirty(true); }} cta={cta} onCtaChange={(value) => { setCta(value); setDirty(true); }} suggestions={batch?.brief_suggestions} />
          <label className="batch-display-title">视频标题（选填）<input value={settings.display_title || ""} maxLength={30} disabled={!!batch?.script_confirmation} placeholder="不填则每条用文案自己的标题" onChange={(e) => { setSettings({ ...settings, display_title: e.target.value || undefined }); setDirty(true); }} /></label>
          {suppliedScript ? null : <label className="batch-minimum-duration">最短时长（秒）<input aria-label="每条最短时长" type="number" min={30} step={1} value={settings.minimum_duration_seconds || 30} onChange={(e) => { setSettings({ ...settings, minimum_duration_seconds: Number(e.target.value) }); setDirty(true); }} /></label>}
          <p className="batch-hint" role="status">{saving ? "正在保存…" : dirty ? "修改待保存" : batch ? "草稿已保存" : "填写后自动保存"}</p>
        </div>
      </div>
      <footer className="batch-step-action"><span>{!total ? "先选素材，再填写目标客户" : !brief.target_audience.trim() ? "再填写一下，这条视频给谁看" : "已选 " + total + " 个素材 · 先准备一份文案"}</span><button type="button" data-batch-action="scripts" className="batch-primary" disabled={saving || !total || !brief.target_audience.trim()} onClick={() => void start("scripts")}>{suppliedScript ? "使用这份文案" : options.length && !dirty ? "换个方向" : !brief.expression.trim() ? "生成文案" : brief.script_action === "expand" ? "扩写文案" : "改写文案"}<ArrowRight size={17} /></button></footer>
    </fieldset>}
    {visualFlow && flowStep === 1 && !options.length && <section className="batch-flow-empty"><LayoutTemplate size={44} strokeWidth={1.3} /><h2>{running ? "正在准备文案" : "方案暂未生成"}</h2><p>{running ? "准备好后，会自动出现在这里。" : "返回素材，查看并补充创作需求。"}</p>{!running && <button onClick={() => setFlowView(0)}>返回素材</button>}</section>}
    {!visualFlow && <details className="batch-source-details" open={(!shownCandidates.length && !options.length) || dirty}>
    <summary>素材与创作需求 · {total} 个素材{modern && Object.values(batch?.brief_suggestions || {}).some(Boolean) ? " · 有 AI 建议" : ""}</summary>
    <fieldset disabled={locked || (!modern && scriptFlow && !!batch?.script_confirmation)} className="batch-form">
      <div className="batch-brief"><label>素材集<select value={collectionId} onChange={(e) => { const c = collections.find((s) => s.collection_id === e.target.value); setCollectionId(e.target.value); if (c) { setTitle(c.name); setDescription(c.description); changeGroups({ opening: [], middle: c.asset_ids, ending: [] }); } setDirty(true); }}><option value="">自由选材</option>{collections.map((c) => <option value={c.collection_id} key={c.collection_id}>{c.name}</option>)}</select></label><label className="batch-title-input">创作主题<input value={title} maxLength={100} onChange={(e) => { setTitle(e.target.value); setDirty(true); }} placeholder="例如：展示产品的真实使用过程" /></label></div>
      {scriptFlow ? <FileDropZone disabled={locked} onFiles={(files) => void importDropped("middle", files)}><section className="batch-materials" aria-label="本批素材">
        <div className="batch-toolbar"><button type="button" onClick={() => void importTo("middle")}>添加文件</button><button type="button" onClick={() => void importTo("middle", true)}>添加文件夹</button><button type="button" onClick={() => setPicker("middle")}>从我的素材选择</button><span className="batch-hint">不用区分开头、中间和结尾</span></div>
        <div className="batch-material-grid">{materialIds.map((id) => {
          const asset = assets.find((item) => item.assetId === id) || { assetId: id, displayName: "素材暂不可用", mediaKind: "video" as const };
          return <article className="batch-group-asset" key={id}>
            <button type="button" className="batch-preview-button" onClick={() => setPreview(asset)} aria-label={`预览 ${asset.displayName}`}><AssetThumb asset={asset} /></button>
            <span title={asset.displayName}>{asset.displayName}</span>
            <button type="button" aria-label={`移除 ${asset.displayName}`} onClick={() => changeGroups(Object.fromEntries(Object.entries(groups).map(([group, ids]) => [group, ids.filter((value) => value !== id)])) as Groups)}>移除</button>
          </article>;
        })}</div>
        {!total && <p className="batch-empty-materials">添加产品、案例或现场画面，结合原声准备一份讲给客户听的文案。</p>}
        <label className="batch-material-context">这些素材拍的是什么？（选填）<input value={materialContext} maxLength={100} placeholder="例如：往期清洁机器人培训现场" onChange={(e) => { setMaterialContext(e.target.value); setDirty(true); }} /></label>
      </section></FileDropZone> : <div className="batch-groups">{(Object.keys(groupNames) as Group[]).map((group) => <section className="batch-group" key={group} onDragOver={(e) => { if (!locked) e.preventDefault(); }} onDrop={(e) => { e.preventDefault(); if (locked) return; if (hasDraggedFiles(e)) { void importDropped(group, Array.from(e.dataTransfer.files || [])); return; } const id = e.dataTransfer.getData("application/x-xiaoxi-asset"); if (!assets.some((a) => a.assetId === id)) return; changeGroups(Object.fromEntries((Object.keys(groupNames) as Group[]).map((g) => [g, g === group ? [...new Set([...groups[g], id])] : groups[g].filter((v) => v !== id)])) as Groups); }}>
        <header><h2>{groupNames[group]}</h2><span>{groups[group].length} 个素材</span></header>
        <p>{group === "opening" ? "先吸引注意" : group === "middle" ? "展示过程与依据" : "收束内容，引导下一步"}</p>
        <div className="batch-group-assets">{groups[group].map((id) => {
          const a = assets.find((item) => item.assetId === id) || { assetId: id, displayName: "素材暂不可用", mediaKind: "video" as const };
          return <article className="batch-group-asset" key={id} draggable={!locked} onDragStart={(e) => e.dataTransfer.setData("application/x-xiaoxi-asset", id)}>
            <button type="button" className="batch-preview-button" onClick={() => setPreview(a)} aria-label={`预览 ${a.displayName}`}><AssetThumb asset={a} /></button><span title={a.displayName}>{a.displayName}</span>
            <div><select aria-label={`移动 ${a.displayName}`} value={group} onChange={(e) => { const target = e.target.value as Group; changeGroups({ ...groups, [group]: groups[group].filter((v) => v !== id), [target]: [...new Set([...groups[target], id])] }); }}>{(Object.keys(groupNames) as Group[]).map((g) => <option value={g} key={g}>{groupNames[g]}</option>)}</select><button type="button" aria-label={`移除 ${a.displayName}`} onClick={() => changeGroups({ ...groups, [group]: groups[group].filter((v) => v !== id) })}>移除</button></div>
          </article>;
        })}</div>
        {!groups[group].length && <div className="batch-group-empty">可留空，AI 会从其他素材中寻找合适镜头</div>}
        <footer><button onClick={() => void importTo(group)}>添加文件</button><button onClick={() => setPicker(group)}>从仓库选择</button></footer>
      </section>)}</div>}
      {modern && <BatchCreativeBrief value={brief} onChange={(value) => { setBrief(value); setDirty(true); }} cta={cta} onCtaChange={(value) => { setCta(value); setDirty(true); }} suggestions={batch?.brief_suggestions} />}
      <p className="batch-hint">已选 {total} 个素材。AI 先理解画面，再从观众关心的问题出发，准备一份完整文案。</p>
      {!scriptFlow && batch && batch.feasible_count > 0 && <div className="batch-recommendation"><strong>建议生成 {batch.recommended_count} 条</strong><span>{batch.count_is_exact ? "可用方案" : "已找到可用方案"} {batch.feasible_count} 条。推荐值不是最大数量。</span><button disabled={!batch.recommended_count} onClick={() => { setCount(String(batch.recommended_count)); manualCount.current = false; setDirty(true); }}>一键采用推荐</button></div>}
      {batch?.status === "insufficient_materials" && <p className="batch-notice" role="status">素材已读取，但未能完成剪辑方案。{batch.reasons?.[0] || "请补充可用素材后重试。"}</p>}
      {batch?.suggested_brief && <details className="batch-advanced"><summary>AI 从素材提取的主题与资料建议</summary><div className="batch-panel"><strong>{batch.suggested_brief.title}</strong><p>{batch.suggested_brief.description}</p><p>建议引导：{batch.suggested_brief.cta}</p><button onClick={() => {
        const suggestion = batch.suggested_brief!; setTitle(suggestion.title || title); setDescription(suggestion.description || description); setCta(suggestion.cta || cta); setDirty(true); setNotice("建议已填入主题资料，可继续修改；确认后再生成样片。");
      }}>采用建议，继续修改</button>{collectionId && <button onClick={() => void run(async () => {
        const collection = collections.find((c) => c.collection_id === collectionId); if (!collection) return;
        const updated = await callBatch<Collection>("save-collection", { ...collection, description: batch.suggested_brief!.description });
        setCollections(collections.map((c) => c.collection_id === updated.collection_id ? updated : c)); setNotice("AI 提取的资料已保存到素材集，可在我的素材继续修改。");
      })}>将建议资料保存到素材集</button>}</div></details>}
      <details className="batch-advanced"><summary>补充事实资料与品牌{dirty ? " · 有未保存修改" : ""}</summary><div className="batch-panel">
        <label>已确认事实与推广目标<textarea value={description} maxLength={6000} placeholder="填写产品资料、真实案例和推广目标；AI 解说只使用有依据的信息。" onChange={(e) => { setDescription(e.target.value); setDirty(true); }} /></label>
        {!modern && <label>结尾引导<input value={cta} maxLength={300} placeholder="例如：私信了解适用方案" onChange={(e) => { setCta(e.target.value); setDirty(true); }} /></label>}
        <div className="batch-brief">{!scriptFlow && <label>AI 解说声音<select value={settings.voice_persona_id || ""} onChange={(e) => changeSoundSettings({ ...settings, voice_persona_id: e.target.value || undefined })}><option value="">自动选择（推荐）</option>{voices.map((v) => <option key={v.voicePersonaId} value={v.voicePersonaId}>{v.displayName || v.voicePersonaId}</option>)}</select></label>}<label>品牌<select value={settings.brand_profile_id || ""} onChange={(e) => { setSettings({ ...settings, brand_profile_id: e.target.value || undefined }); setDirty(true); }}><option value="">默认品牌</option>{brands.map((b) => <option key={b.brandProfileId} value={b.brandProfileId}>{b.name}</option>)}</select></label></div>
        <p>原视频声音静音，自动选用授权音乐。封面使用真实画面加标题。</p><button onClick={() => void run(async () => { const b = await callBatch<Batch>("save", draft()); load(b); localStorage.setItem("batch-studio-settings", JSON.stringify(settings)); await refreshBatches(); setNotice("批次草稿已保存。"); })}>保存草稿</button>
      </div></details>
      <div className="batch-count-bar">{!scriptFlow && <label>本批生成数量<input aria-label="本批生成数量" type="number" min={1} max={300} step={1} value={count} placeholder="AI 分析后推荐" onChange={(e) => { manualCount.current = true; setCount(e.target.value); setDirty(true); }} /></label>}{suppliedScript ? <span className="batch-hint">视频时长按原文决定</span> : <details className="batch-duration-settings"><summary>视频时长 · 至少 {settings.minimum_duration_seconds || 30} 秒</summary><label>每条最短时长（秒）<input aria-label="每条最短时长" type="number" min={modern ? 30 : 0} step={1} value={settings.minimum_duration_seconds || ""} placeholder="AI 决定" onChange={(e) => { setSettings({ ...settings, minimum_duration_seconds: Number(e.target.value) }); setDirty(true); }} /></label></details>}{scriptFlow ? <button data-batch-action="scripts" className="batch-primary" disabled={!total || (modern && !brief.target_audience.trim())} onClick={() => void start("scripts")}>{options.length ? "换个方向" : "生成一份文案"}</button> : <><button data-batch-action="recommend" disabled={!total} onClick={() => void start("recommend")}>AI 推荐数量</button><button data-batch-action="samples" className="batch-primary" disabled={!total} onClick={() => void start("samples")}>生成／继续样片</button></>}</div>
      <p className="batch-hint">{scriptFlow ? "先比较选题，选中后查看全文。此步骤不会生成配音或视频。" : "当前为旧批次：先做最多 3 条样片，确认后继续整批。"}</p>
    </fieldset>
    </details>}
    {scriptFlow && !!options.length && (!visualFlow || flowStep === 1 || flowStep === 2) && <section className="batch-script-section" aria-label="选择本批文案"><header><div><h2>{modern ? flowStep === 2 ? "确认文案，开始制作" : "哪个方向更合适？" : "选择文案方向与数量"}</h2><p>{modern ? flowStep === 2 ? "读一遍，改到满意再制作。" : "点击一个方案，查看完整文案。" : "可选一到三个方向。每个方向的第一条使用确认正文，后续沿用该方向创作不同内容。"}</p></div>{batch?.script_confirmation && <span className="batch-confirmed-label">已确认 · 共 {batch.target_count} 条</span>}</header>
      {dirty && <p className="batch-notice" role="status">素材或创作需求有修改，请重新生成选题。</p>}
      {modern && brief.script_source !== "provided" && !batch?.script_confirmation && <div className="batch-copy-actions"><span>已有 {options.length} 份文案，可直接选择制作。</span><button type="button" data-batch-action="scripts" disabled={locked || saving || dirty} onClick={() => void start("scripts")}>换个方向</button><small>会新增一份文案，使用已有素材分析。</small></div>}
      {visualFlow && flowStep === 2 && <button className="batch-back-step" disabled={locked} onClick={() => setFlowView(0)}><ArrowLeft size={15} />调整素材与需求</button>}
      {modern ? <BatchTopicChoices options={options} selected={chosen[0]?.candidate_id} locked={locked || dirty} selectionLocked={!!batch?.script_confirmation} onSelect={(id) => { setSelectedCounts({ [id]: "1" }); setFlowView(visualFlow ? 2 : null); }} onEdit={setEditing} assets={assets.filter((asset) => materialIds.includes(asset.assetId))} mode={visualFlow && options.length === 1 ? "review" : "both"} /> : <div className="batch-script-options" role="group" aria-label="可用文案方向">{options.map((option, index) => <article key={option.candidate_id} className={`batch-script-option${selectedCounts[option.candidate_id] !== undefined ? " is-selected" : ""}`}>
        <label className="batch-script-heading"><input type="checkbox" checked={selectedCounts[option.candidate_id] !== undefined} disabled={locked || !!batch?.script_confirmation || dirty} onChange={(e) => { const next = { ...selectedCounts }; if (e.target.checked) next[option.candidate_id] = "1"; else delete next[option.candidate_id]; setSelectedCounts(next); }} /><span>方向 {index + 1} · {option.angle || option.title}</span></label>
        <dl><div><dt>受众</dt><dd>{option.audience || "素材中的使用者"}</dd></div><div><dt>痛点</dt><dd>{option.pain_point || "请阅读正文中的问题"}</dd></div></dl>
        <h3>{option.title}</h3><p className="batch-script-body">{scriptBody(option)}</p><AdLawHint text={option.narration} />
        <label className="batch-direction-count">这个方向做几条<input type="number" min={1} max={300} step={1} aria-label={`方向 ${index + 1} 生成数量`} value={selectedCounts[option.candidate_id] ?? ""} placeholder="先勾选方向" disabled={locked || !!batch?.script_confirmation || dirty || selectedCounts[option.candidate_id] === undefined} onChange={(e) => setSelectedCounts({ ...selectedCounts, [option.candidate_id]: e.target.value })} /><span>条</span></label>
        <footer><small>预计 {Math.round((option.estimated_duration_ms || option.duration_ms || 0) / 1000)} 秒 · 第 {option.revision} 版</small><button disabled={locked} onClick={() => setEditing(option)}>修改正文</button></footer>
      </article>)}</div>}
      {(!visualFlow || flowStep === 2) && <>
      {modern && chosen.length === 1 && <div className="batch-direction-count"><strong>做几条？</strong><MixCount value={selectedCounts[chosen[0].candidate_id] || ""} disabled={locked || !!batch?.script_confirmation || dirty} onChange={(value) => setSelectedCounts({ [chosen[0].candidate_id]: value })} /></div>}
      <p className="batch-hint" aria-label="制作设置摘要">声音：{voiceSummary} · 配乐：{musicSummary} · 网感模板：{settings.caption_style_id === "random" ? "随机" : narrationTemplates.templates.find((item) => item.id === (settings.caption_style_id || "rise_v5"))?.name}</p>
      <details className="batch-advanced"><summary>更多设置</summary><NarrationTemplatePicker allowRandom value={settings.caption_style_id || "tagline_v5"} disabled={locked || !!batch?.script_confirmation} onChange={(caption_style_id) => changeSoundSettings({ ...settings, caption_style_id: caption_style_id as Batch["settings"]["caption_style_id"] })} /><BatchSoundSettings settings={settings} locked={locked || !!batch?.script_confirmation} onChange={changeSoundSettings} refreshToken={catalog} /><label>品牌<select value={settings.brand_profile_id || ""} disabled={locked || !!batch?.script_confirmation} onChange={(event) => changeSoundSettings({ ...settings, brand_profile_id: event.target.value || undefined })}><option value="">默认品牌</option>{brands.map((brand) => <option key={brand.brandProfileId} value={brand.brandProfileId}>{brand.name}</option>)}</select></label>
      {!visualFlow && <p className="batch-hint">先确认完整文案；制作时自动安排并检查镜头，再配音生成视频。</p>}
</details>
      {soundDirty && <p className="batch-hint">制作设置已更新。</p>}
      <div className="batch-script-confirm"><div><p>{chosen.length ? modern ? `制作 ${chosenTotal} 条视频` : `已选 ${chosen.length} 个方向，合计 ${chosenTotal} 条` : modern ? "请先选定一个方案。" : "勾选想做的方向，并填写各自的数量。"}</p><p className="batch-hint">完成后自动保存到成片文件夹。</p>{chosen.length > 0 && !countsValid && <p className="batch-notice" role="alert">每个方向至少 1 条，合计不能超过 300 条。</p>}</div>
        {!batch?.script_confirmation && <button className="batch-primary" data-batch-action="confirm" disabled={locked || saving || dirty || !countsValid} onClick={() => void confirmScript()}>{submitting ? "正在提交…" : `确认文案，开始制作${countsValid ? ` ${chosenTotal} 条` : ""}`}</button>}
        {continueAction}
      </div>
      </>}
    </section>}
    {showResults && batch && completed > 0 && <div className="batch-output-row"><p>{batch.export_ready ? `已自动保存 ${batch.exported_count} 条成片` : "已完成的作品可以保存到成片文件夹"}</p><button disabled={busy} onClick={() => void run(async () => { await callBatch("open-output", { batch_id: batch.batch_id }); setBatch(await callBatch<Batch>("get", { batch_id: batch.batch_id })); })}>打开成片文件夹</button>{batch.export_error && <p className="batch-notice" role="status">视频已制作完成，但保存遇到问题。点击上方按钮可重新保存，无需重新制作。</p>}</div>}
    {showResults && !!skippedJobs.length && <section className="batch-skipped" aria-label="未完成的作品"><h2>有 {skippedJobs.length} 条未能完成</h2><p>{ended ? "本次任务已结束，以下作品没有生成成片。" : "以下作品已跳过，不会阻塞其他作品。"}</p><ul>{skippedJobs.map((job) => <li key={job.production_index}><strong>第 {job.production_index} 条：{job.error || "当前素材未能支持这条作品。"}</strong><p>{/配音.*超过.*时长/.test(job.error || "") ? "下一步：缩短口播文案，或补充符合文案的可用画面，再新建视频。直接重试相同素材与文案仍可能失败。" : /没有得到符合|没有.*候选|素材未能支持/.test(job.error || "") ? "下一步：补充能展示该卖点的素材，或调整创作方向使其符合现有画面，再新建视频。" : "下一步：检查对应素材、文案及上面的错误信息；不清楚原因时可点击“反馈这个问题”，确认后再决定是否重试。"}</p></li>)}</ul><p>调整素材和文案不会自动开始制作；再次生成文案、配音或视频可能计费，请确认后操作。</p></section>}
    {visualFlow && flowStep === 3 && completed > 0 && <MixPlayer videos={shownCandidates.filter(c => c.status === "completed" && c.generated_video_id)} waiting={shownCandidates.map((c, index): MixRow | null => c.status === "completed" ? null : { key: c.candidate_id, label: `第 ${index + 1} 条`, state: ["failed", "skipped"].includes(c.status) ? "failed" : running && activity?.item_index === index + 1 && makingPhase ? "now" : "wait" }).filter((row): row is MixRow => row !== null)} onOpenFolder={batch ? () => void run(async () => { await callBatch("open-output", { batch_id: batch.batch_id }); setBatch(await callBatch<Batch>("get", { batch_id: batch.batch_id })); }) : undefined} />}
    {showResults && !!shownCandidates.length && (!visualFlow || batch?.status === "awaiting_confirmation" || shownCandidates.some((c) => c.error && !c.generated_video_id && c.status !== "rendering")) && <section className="batch-results"><header><div><h2>{batch?.approved || (batch?.target_count || 0) <= 3 ? "本批作品" : "样片与待制作方案"}</h2><p>已完成的作品可立即预览、调整和导出。</p></div>{batch?.status === "awaiting_confirmation" && <button className="batch-primary" data-batch-action="continue" disabled={locked || dirty} onClick={() => void start("continue")}>满意，继续整批（共 {batch.target_count} 条）</button>}</header>
      <div className={`batch-result-grid${shownCandidates.length === 1 ? " is-single" : ""}`}>{shownCandidates.slice(0, visibleCandidates).map((c, index) => <article className="batch-result" key={c.candidate_id}>{c.generated_video_id ? <video controls controlsList="nodownload" preload={shownCandidates.length === 1 ? "metadata" : "none"} poster={shownCandidates.length === 1 ? undefined : videoUrl(c.generated_video_id, "thumbnail")} src={videoUrl(c.generated_video_id)} /> : <div className="batch-result-placeholder"><span>{String(index + 1).padStart(2, "0")}</span><p>{batchStatus[c.status] || "待制作"}</p></div>}<div className="batch-result-body"><h3>{c.title}</h3><p>{c.angle}</p><small>使用 {new Set((c.actual_shots || c.shots).map((s) => s.asset_id)).size} 个原素材 · {(c.actual_shots || c.shots).length} 个镜头 · {c.generated_video_id ? "成片" : "预计"} {((c.duration_ms || c.shots.reduce((n, s) => n + s.source_end_ms - s.source_start_ms, 0)) / 1000).toFixed(1)} 秒</small>{c.music_status === "none" && <p>本条未配乐</p>}{c.error && c.status !== "rendering" && <p className="batch-notice">{c.error}</p>}{shownCandidates.length === 1 && <p className="batch-result-copy">{c.narration}</p>}<details open={!visualFlow && !c.generated_video_id}><summary>{shownCandidates.length === 1 ? "查看镜头安排" : "完整口播与镜头安排"}</summary>{c.review_mode === "follow_script" && <p className="batch-hint">按文案生成，未做画面事实核对</p>}{shownCandidates.length !== 1 && <p>{c.narration}</p>}<AdLawHint text={c.narration} /><ol>{(c.actual_shots || c.shots).map((s) => <li key={s.segment_id}>{s.description || materialLabel(batch, s.asset_id)}（{(s.source_start_ms / 1000).toFixed(1)}–{(s.source_end_ms / 1000).toFixed(1)} 秒）</li>)}</ol></details>{!scriptFlow && <button disabled={locked} onClick={() => setEditing(c)}>调整这一条</button>}{c.generated_video_id && <VideoDownloadButton generatedId={c.generated_video_id} />}</div></article>)}</div>{shownCandidates.length > visibleCandidates && <button onClick={() => setVisibleCandidates(visibleCandidates + 12)}>显示更多作品</button>}
    </section>}
    {visualFlow && flowStep === 3 && !shownCandidates.length && <section className="batch-flow-empty"><Clapperboard size={44} strokeWidth={1.3} /><h2>{batch?.archived ? "这个批次还没有成片" : running ? "视频正在制作中" : "暂时没有成片"}</h2><p>{batch?.archived ? "点击上方“新建视频”开始新的创作。" : ended ? "请按上方未完成原因调整素材或文案，再点击“新建视频”。" : "制作完成后，就可以在这里播放和保存。"}</p></section>}
    {visualFlow && flowStep === 3 && !batch?.archived && !running && continueAction}
    {!visualFlow && !total && <button className="batch-text-button" onClick={onOpenMaterials}>前往我的素材整理素材集 →</button>}
    {picker && <AssetPicker assets={assets} selected={scriptFlow ? materialIds : groups[picker]} onChange={(ids) => changeGroups(scriptFlow ? { opening: [], middle: ids, ending: [] } : { ...groups, [picker]: ids })} onClose={() => setPicker(null)} />}
    {preview && <AssetPreview asset={preview} onClose={() => setPreview(null)} />}
    {!scriptFlow && !!batch?.available_shots.length && <button disabled={locked || dirty} onClick={() => setEditing({ candidate_id: "", title: "", narration: "", angle: "", status: "needs_review", shots: [], revision: 1 })}>添加脚本</button>}
    {editing && batch && <CandidateEditor candidate={editing} batch={batch} onClose={() => setEditing(null)} onSaved={(b) => { setBatch(b); setEditing(null); setNotice(scriptFlow ? "新版本已保存，请阅读正文后重新确认。" : "脚本草稿已保存，可继续制作样片。"); }} />}
  </div>;
}

function CandidateEditor({ candidate, batch, onClose, onSaved }: { candidate: Candidate; batch: Batch; onClose: () => void; onSaved: (b: Batch) => void }) {
  const scriptOption = batch.settings.workflow_version === 2 && batch.script_options?.some((option) => option.candidate_id === candidate.candidate_id);
  const [title, setTitle] = useState(candidate.title);
  const [narration, setNarration] = useState(() => {
    const paragraphs = candidate.phrases?.map((phrase) => phrase.text).join("\n") || "";
    return paragraphs.replace(/\s/g, "") === candidate.narration.replace(/\s/g, "") ? paragraphs : candidate.narration;
  });
  const [shots, setShots] = useState(candidate.shots.map((s) => s.segment_id));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return <div className="batch-modal-backdrop"><section className="batch-modal" role="dialog" aria-modal="true" aria-label="调整这一条"><header><h2>调整这一条</h2><button disabled={busy} onClick={onClose}>关闭</button></header><label>标题<input autoFocus value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} /></label><label>文案正文<textarea value={narration} maxLength={2400} onChange={(e) => setNarration(e.target.value)} /></label><p>可以粘贴完整文案，也可以按意思分段，最多 2400 字。保存后请重新确认；制作会保留正文并匹配真实素材。</p>{!scriptOption && <><h3>镜头顺序</h3>{shots.map((id, index) => <div className="batch-toolbar" key={index}><select aria-label={`镜头 ${index + 1}`} value={id} onChange={(e) => setShots(shots.map((s, i) => i === index ? e.target.value : s))}>{batch.available_shots.map((s) => <option key={s.segment_id} value={s.segment_id}>{s.description} · {(s.source_start_ms / 1000).toFixed(1)}–{(s.source_end_ms / 1000).toFixed(1)} 秒</option>)}</select><button disabled={index === 0} onClick={() => { const next = [...shots]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; setShots(next); }}>上移</button><button disabled={shots.length <= 1} onClick={() => setShots(shots.filter((_, i) => i !== index))}>移除</button></div>)}<button disabled={shots.length >= 40 || !batch.available_shots.some((s) => !shots.includes(s.segment_id))} onClick={() => { const next = batch.available_shots.find((s) => !shots.includes(s.segment_id)); if (next) setShots([...shots, next.segment_id]); }}>添加镜头</button></>}{error && <p role="alert">{error}</p>}<footer><button className="batch-primary" disabled={busy || !title.trim() || !narration.trim()} onClick={async () => { setBusy(true); try { onSaved(await callBatch<Batch>("edit", { batch_id: batch.batch_id, candidate_id: candidate.candidate_id, title, narration, ...(scriptOption ? {} : { shots }) })); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } }}>保存本条修改</button></footer></section></div>;
}

export function BatchFinishedOverview({ onOpen }: { onOpen: (batchId: string) => void }) {
  const [batches, setBatches] = useState<Batch[]>([]);
  const [notice, setNotice] = useState("");
  useEffect(() => { void callBatch<{ batches: Batch[] }>("list").then((r) => setBatches(r.batches)).catch((e) => setNotice(e.message)); }, []);
  return <section className="batch-finished-overview"><h2>按批次管理</h2>{notice && <p>{notice}</p>}<div className="batch-history-list">{batches.filter((b) => (b.completed_count || 0) > 0).map((b) => <article key={b.batch_id}><div><strong>{batchLabel(b)}</strong><p>{b.completed_count} / {b.target_count} 条 · {batchStatus[b.status] || b.status}</p></div><button onClick={() => onOpen(b.batch_id)}>预览与导出批次</button></article>)}</div>{!batches.some((b) => (b.completed_count || 0) > 0) && <p>完成样片后，批次会显示在这里。</p>}</section>;
}
