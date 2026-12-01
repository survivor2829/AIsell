import { useEffect, useState } from "react";
import { ArrowRight, Globe2, MapPin, Search, Settings2 } from "lucide-react";
import { appearanceStyle, type RoleAppearance } from "./role-appearance";
import { MapAcquisitionPanel } from './MapAcquisitionPanel';
import { AcquisitionPage } from './AcquisitionPage';
import { GeoPanel } from './GeoPanel';
import { ExampleBanner } from './VideoExamples';
import "./BusinessAssistantPage.css";

// GEO first under 精准获客 (user 2026-11-07).
export const BUSINESS_MODULES = {
  "business-geo": {
    label: "GEO推广", icon: Globe2, available: true,
    title: "让有需求的客户更容易了解您",
    description: "客户在豆包这些 AI 里问问题时，让他们更容易看到你。"
  },
  "business-map": {
    label: "地图获客", icon: MapPin, available: true,
    title: "找到附近值得联系的企业",
    description: "找到附近企业，查资料、留线索、接着跟进。"
  },
  "business-keyword": {
    label: "关键词获客", icon: Search, available: true,
    title: "从同行视频的评论里找到想买的人",
    description: "按关键词搜视频、读评论，把问价、想买、要联系方式的人整理成线索。"
  }
} as const;
export type BusinessModule = keyof typeof BUSINESS_MODULES;
export function isBusinessModule(key: string): key is BusinessModule {
  return Object.prototype.hasOwnProperty.call(BUSINESS_MODULES, key);
}

export function BusinessAssistantPage({ module, appearance, onPersonalize, onOpenModule }: {
  module?: BusinessModule;
  appearance: RoleAppearance;
  onPersonalize: () => void;
  onOpenModule: (module: BusinessModule) => void;
}) {
  const current = module ? BUSINESS_MODULES[module] : undefined;
  return <section className="page business-assistant-page" style={appearanceStyle(appearance, true)}>
    <header className="business-page-head"><div />
      <button type="button" className="business-personalize" onClick={onPersonalize}><Settings2 size={16} />形象与名字</button>
    </header>
    {!current && <nav className="business-module-nav" aria-label="精准获客功能">{Object.entries(BUSINESS_MODULES).map(([key, item]) => {
      const Icon = item.icon;
      return <button type="button" key={key} aria-label={`打开${item.label}`} onClick={() => onOpenModule(key as BusinessModule)}><Icon size={27} /><span><strong>{item.label}{!item.available && <small className="business-stage">待开放</small>}</strong><span>{item.description}</span></span><ArrowRight size={18} /></button>;
    })}</nav>}
    {/* Each module opens with its recorded example under the title, like the other modules (user 2026-11-09). */}
    {module && module !== "business-keyword" && <ExampleBanner key={module} topic={module} />}
    {module === "business-keyword" && <KeywordExample />}
    {module === "business-map" && <MapAcquisitionPanel />}
    {module === "business-keyword" && <AcquisitionPage />}
    {module === "business-geo" && <GeoPanel />}
  </section>;
}

// Someone who has already searched knows the feature: the demo opens folded for them (user 2026-12-01).
function KeywordExample() {
  const [used, setUsed] = useState<boolean>();
  useEffect(() => {
    let active = true;
    const api = window.xiaoxiSocialAcquisition;
    void (api ? api.status() : Promise.resolve(undefined)).then((result) => { if (active) setUsed(Boolean(result?.state?.tasks.length || result?.state?.leads.length)); }, () => { if (active) setUsed(false); });
    return () => { active = false; };
  }, []);
  return used === undefined ? null : <ExampleBanner topic="business-keyword" folded={used} />;
}
