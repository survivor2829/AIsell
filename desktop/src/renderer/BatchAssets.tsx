import { useEffect, useState } from "react";
import { Asset, Collection, assetUrl, callBatch } from "./batch-studio-api";
import "./BatchCreativePage.css";

export function AssetThumb({ asset }: { asset: Asset }) {
  const [broken, setBroken] = useState(false);
  return broken ? <span className="batch-thumb-fallback">{asset.mediaKind === "video" ? "视频" : "图片"}</span>
    : <img loading="lazy" src={assetUrl(asset.assetId)} alt="" onError={() => setBroken(true)} />;
}
export function AssetPreview({ asset, onClose }: { asset: Asset; onClose: () => void }) {
  const [error, setError] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return <div className="batch-modal-backdrop" onClick={onClose}><section role="dialog" aria-modal="true" aria-label={asset.displayName} className="batch-modal" onClick={(e) => e.stopPropagation()}>
    <header><h2>{asset.displayName}</h2><button autoFocus onClick={onClose}>关闭预览</button></header>
    {error ? <p role="alert">预览暂不可用，请检查原文件和媒体组件。首次视频预览需要生成兼容版本。</p>
      : asset.mediaKind === "video" ? <video controls autoPlay src={assetUrl(asset.assetId, "preview")} onError={() => setError(true)} />
        : <img src={assetUrl(asset.assetId, "preview")} alt={asset.displayName} onError={() => setError(true)} />}
  </section></div>;
}
export function AssetPicker({ assets, selected, onChange, onClose }: { assets: Asset[]; selected: string[]; onChange: (ids: string[]) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<Asset | null>(null);
  const [visible, setVisible] = useState(60);
  const filtered = assets.filter((a) => a.displayName.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  return <div className="batch-modal-backdrop"><section role="dialog" aria-modal="true" aria-label="从我的素材选择" className="batch-modal batch-picker">
    <header><h2>从我的素材选择</h2><button autoFocus onClick={onClose}>完成选择（{selected.length}）</button></header>
    <input aria-label="搜索素材" placeholder="搜索素材名称" value={query} onChange={(e) => { setQuery(e.target.value); setVisible(60); }} />
    <div className="batch-asset-grid">{filtered.slice(0, visible).map((a) => <article className={`batch-asset ${selected.includes(a.assetId) ? "is-selected" : ""}`} key={a.assetId}>
      <button className="batch-preview-button" onClick={() => setPreview(a)} aria-label={`预览 ${a.displayName}`}><AssetThumb asset={a} /></button>
      <label><input type="checkbox" checked={selected.includes(a.assetId)} onChange={(e) => onChange(e.target.checked ? [...selected, a.assetId] : selected.filter((id) => id !== a.assetId))} />{a.displayName}</label>
    </article>)}</div>
    {!filtered.length && <p className="batch-empty">没有找到素材，请先添加文件。</p>}
    {filtered.length > visible && <button onClick={() => setVisible(visible + 60)}>显示更多</button>}
  </section>{preview && <AssetPreview asset={preview} onClose={() => setPreview(null)} />}</div>;
}

export function MaterialsCollectionsPage({ onCreate, embedded = false, onOpenFinished }: {
  onCreate: (ids: string[], collection?: Collection) => void;
  embedded?: boolean;
  onOpenFinished?: () => void;
}) {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [collectionId, setCollectionId] = useState("");
  const [mediaFilter, setMediaFilter] = useState<"all" | "image" | "video">("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState(false);
  const [choosingMembers, setChoosingMembers] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Asset | null>(null);
  const [visible, setVisible] = useState(60);
  async function refresh() {
    const [library, sets] = await Promise.allSettled([
      window.xiaoxiContent?.library.list({ limit: 500 }),
      callBatch<{ collections: Collection[] }>("collections")
    ]);
    if (library.status === "rejected" || !library.value?.ok) {
      throw new Error(library.status === "rejected" ? library.reason?.message : library.value?.error || "读取素材失败");
    }
    const items = library.value.data?.items as Asset[] || [];
    setAssets(items);
    setSelected((ids) => ids.filter((id) => items.some((a) => a.assetId === id)));
    if (sets.status === "fulfilled") setCollections(sets.value.collections);
    else setNotice("素材已读取，但素材集暂不可用：" + (sets.reason?.message || "请稍后重试"));
  }
  async function removeAssets(ids: string[]) {
    await run(async () => {
      const removed = new Set<string>();
      const failed: string[] = [];
      for (const assetId of [...new Set(ids)]) {
        try {
          const result = await window.xiaoxiContent?.library.archive({ assetId });
          if (!result?.ok) throw new Error(result?.error || "移除失败");
          removed.add(assetId);
        } catch (e) { failed.push((e as Error).message); }
      }
      setAssets((items) => items.filter((a) => !removed.has(a.assetId)));
      setSelected((items) => items.filter((id) => !removed.has(id)));
      setPreview((a) => a && removed.has(a.assetId) ? null : a);
      setNotice(`已从我的素材移除 ${removed.size} 个素材，本地原文件保留。${failed.length ? `另有 ${failed.length} 个未移除：${failed[0]}` : ""}`);
    });
  }
  useEffect(() => { void refresh().catch((e) => setNotice(e.message)); }, []);
  async function run(action: () => Promise<void>) { setBusy(true); setNotice(""); try { await action(); } catch (e) { setNotice((e as Error).message); } finally { setBusy(false); } }
  const selectCollection = (nextId: string) => {
    const c = collections.find((item) => item.collection_id === nextId);
    setCollectionId(nextId);
    setSelected([]);
    setName(c?.name || "");
    setDescription(c?.description || "");
    setVisible(60);
    setEditing(false);
  };
  const activeCollection = collections.find((c) => c.collection_id === collectionId);
  const collectionScoped = assets.filter((a) => !collectionId || activeCollection?.asset_ids.includes(a.assetId));
  const imageCount = collectionScoped.filter((a) => a.mediaKind === "image").length;
  const videoCount = collectionScoped.filter((a) => a.mediaKind === "video").length;
  const filtered = collectionScoped.filter((a) =>
    (mediaFilter === "all" || a.mediaKind === mediaFilter)
    && a.displayName.toLocaleLowerCase().includes(query.toLocaleLowerCase())
  );
  const collection = activeCollection && { ...activeCollection, asset_ids: activeCollection.asset_ids.filter((id) => assets.some((a) => a.assetId === id)) };
  return <div className={embedded ? "batch-page mat-page is-embedded" : "page batch-page mat-page"}>
    <header className="mat-header">
      <div>
        <h1>{embedded ? "产品与创作素材库" : "我的素材库"}</h1>
        <p>产品详情图导出后按商品标题自动归类到对应素材集；生成的成片统一保存在「成片中心」。</p>
      </div>
      <div className="mat-header-actions">
        {onOpenFinished && <button type="button" onClick={onOpenFinished}>前往成片中心</button>}
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const r = await window.xiaoxiContent?.library.chooseFolder?.({ recursive: true });
          if (!r?.ok && r?.code !== "CONTENT_DIALOG_CANCELLED") throw new Error(r?.error);
          await refresh();
        })}>导入文件夹</button>
        <button type="button" disabled={busy} className="batch-primary" onClick={() => void run(async () => {
          const r = await window.xiaoxiContent?.library.chooseFiles(); if (!r?.ok && r?.code !== "CONTENT_DIALOG_CANCELLED") throw new Error(r?.error); await refresh();
        })}>添加素材</button>
      </div>
    </header>
    {notice && <p role="status" className="batch-notice">{notice}</p>}

    <div className="mat-hub">
      <aside className="mat-sidebar" aria-label="产品与素材集分类">
        <button type="button" className={`mat-col-btn${collectionId === "" ? " is-active" : ""}`} onClick={() => selectCollection("")}>
          <span>全部素材</span>
          <small>{assets.length}</small>
        </button>
        <div className="mat-sidebar-title">按产品 / 专题归类</div>
        <div className="mat-col-list">
          {collections.map((c) => {
            const count = c.asset_ids.filter((id) => assets.some((a) => a.assetId === id)).length;
            return <button
              key={c.collection_id}
              type="button"
              className={`mat-col-btn${collectionId === c.collection_id ? " is-active" : ""}`}
              onClick={() => selectCollection(c.collection_id)}
            >
              <span title={c.name}>{c.name}</span>
              <small>{count}</small>
            </button>;
          })}
          {!collections.length && <p className="mat-sidebar-empty">生成或导出产品详情图后，会自动按商品标题建立归档集。</p>}
        </div>
        <button type="button" className="mat-new-col-btn" onClick={() => { setCollectionId(""); setName(""); setDescription(""); setEditing(true); }}>+ 新建素材集</button>
      </aside>

      <div className="mat-content">
        {collection && <section className="mat-collection-banner">
          <div>
            <strong>{collection.name}</strong>
            <p>{collection.description || "该产品/专题素材集中共包含 " + collection.asset_ids.length + " 项素材。"}</p>
          </div>
          <div className="mat-banner-actions">
            <button type="button" disabled={busy} onClick={() => { setEditing(!editing); setName(collection.name); setDescription(collection.description || ""); }}>编辑信息</button>
            <button type="button" disabled={busy} onClick={() => { setSelected(collection.asset_ids); setChoosingMembers(true); }}>调整成员</button>
          </div>
        </section>}

        {editing && <section className="batch-panel"><h2>{collectionId ? "编辑素材集" : "新建素材集"}</h2><label>名称<input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} /></label><label>产品资料与创作目标<textarea value={description} maxLength={6000} onChange={(e) => setDescription(e.target.value)} placeholder="产品名称、已确认事实、推广目标。这里的说明会用于生成解说。" /></label><p>原文件保持原位，同一素材可属于多个素材集。{selected.length ? `本次加入 ${selected.length} 个已选素材。` : "保存已有素材引用。"}</p><div className="batch-toolbar"><button disabled={busy || !name.trim()} className="batch-primary" onClick={() => void run(async () => {
          const c = await callBatch<Collection>("save-collection", { ...(collectionId ? { collection_id: collectionId } : {}), name, description, asset_ids: collection ? collection.asset_ids : selected });
          await refresh(); setCollectionId(c.collection_id); setEditing(false); setNotice("素材集已保存。");
        })}>保存素材集</button><button onClick={() => setEditing(false)}>取消</button></div>
          {collection && <div className="batch-collection-members">{collection.asset_ids.map((id) => <button key={id} disabled={busy} onClick={() => void run(async () => { await callBatch("save-collection", { ...collection, asset_ids: collection.asset_ids.filter((v) => v !== id) }); await refresh(); })}>移出 {assets.find((a) => a.assetId === id)?.displayName || "素材"}</button>)}</div>}
        </section>}

        <div className="mat-filter-bar">
          <div className="mat-chips" role="group" aria-label="按媒体类型筛选">
            {([
              ["all", `全部 (${collectionScoped.length})`],
              ["image", `图片 (${imageCount})`],
              ["video", `视频 (${videoCount})`],
            ] as const).map(([key, label]) => (
              <button key={key} type="button" className={`mat-chip${mediaFilter === key ? " is-active" : ""}`} aria-pressed={mediaFilter === key} onClick={() => { setMediaFilter(key); setVisible(60); }}>{label}</button>
            ))}
          </div>
          <div className="mat-search-row">
            <input aria-label="搜索素材" placeholder="搜索素材名称" value={query} onChange={(e) => { setQuery(e.target.value); setVisible(60); }} />
            <button type="button" disabled={busy} onClick={() => void run(refresh)}>刷新</button>
          </div>
        </div>

        <div className="mat-selection-bar">
          <label><input type="checkbox" checked={filtered.length > 0 && filtered.every((a) => selected.includes(a.assetId))} onChange={(e) => setSelected(e.target.checked ? [...new Set([...selected, ...filtered.map((a) => a.assetId)])] : selected.filter((id) => !filtered.some((a) => a.assetId === id)))} />全选当前结果</label>
          <span className="batch-remove-hint">已选 {selected.length} 个（移除仅影响索引，不删本地原文件）</span>
          <div className="mat-selection-actions">
            <button type="button" disabled={busy || !selected.length} onClick={() => void removeAssets(selected)}>移除所选{selected.length ? `（${selected.length}）` : ""}</button>
            <button type="button" disabled={!selected.length && !collection?.asset_ids.length} className="batch-primary" onClick={() => onCreate(selected.length ? selected : collection?.asset_ids || [], collection)}>{embedded ? "用于线索视频混剪" : "用于批量创作"}</button>
          </div>
        </div>

        <div className="mat-grid">{filtered.slice(0, visible).map((a) => <article key={a.assetId} className={`mat-card${selected.includes(a.assetId) ? " is-selected" : ""}`}>
          <button type="button" className="mat-card-media" onClick={() => setPreview(a)} aria-label={`预览 ${a.displayName}`}>
            <AssetThumb asset={a} />
            <span className={`mat-kind-badge is-${a.mediaKind}`}>{a.mediaKind === "video" ? "视频" : "图片"}</span>
          </button>
          <div className="mat-card-body">
            <label title={a.displayName}><input type="checkbox" disabled={!a.availableLocationCount} checked={selected.includes(a.assetId)} onChange={(e) => setSelected(e.target.checked ? [...selected, a.assetId] : selected.filter((id) => id !== a.assetId))} /><span>{a.displayName}</span></label>
            <button type="button" className="mat-card-remove" disabled={busy} aria-label={`从我的素材移除 ${a.displayName}`} onClick={() => void removeAssets([a.assetId])}>移除</button>
          </div>
        </article>)}</div>
        {!filtered.length && <div className="batch-empty">{query || mediaFilter !== "all" ? "当前筛选下没有匹配素材。" : "添加图片或实拍视频，或导出产品详情图后将自动同步到这里。"}</div>}
        {filtered.length > visible && <button type="button" onClick={() => setVisible(visible + 60)}>显示更多素材</button>}
      </div>
    </div>
    {preview && <AssetPreview asset={preview} onClose={() => setPreview(null)} />}
    {choosingMembers && collection && <AssetPicker assets={assets} selected={selected} onChange={setSelected} onClose={() => { setChoosingMembers(false); void run(async () => { await callBatch("save-collection", { ...collection, asset_ids: selected }); await refresh(); setNotice("素材集成员已更新。"); }); }} />}
  </div>;
}
