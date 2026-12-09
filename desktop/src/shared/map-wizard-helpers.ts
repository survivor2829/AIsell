export type MapPopularCity = {
  label: string;
  province: string;
  city: string;
};

export type MapIndustryPreset = {
  id: string;
  label: string;
  device: string;
  keywords: string;
  description: string;
};

export type MapRegionNode = {
  name: string;
  cities?: Array<{ name: string; districts?: string[] }>;
};

export type MatchedRegion = {
  province: string;
  city: string;
};

export const POPULAR_CITIES: MapPopularCity[] = [
  { label: "上海", province: "上海市", city: "上海市" },
  { label: "北京", province: "北京市", city: "北京市" },
  { label: "杭州", province: "浙江省", city: "杭州市" },
  { label: "苏州", province: "江苏省", city: "苏州市" },
  { label: "深圳", province: "广东省", city: "深圳市" },
  { label: "广州", province: "广东省", city: "广州市" },
  { label: "成都", province: "四川省", city: "成都市" },
  { label: "武汉", province: "湖北省", city: "武汉市" },
  { label: "南京", province: "江苏省", city: "南京市" },
  { label: "重庆", province: "重庆市", city: "重庆市" },
];

export const INDUSTRY_PRESETS: MapIndustryPreset[] = [
  {
    id: "property",
    label: "物业园区",
    device: "清洁设备",
    keywords: "物业公司、写字楼物业、产业园",
    description: "适合商业楼宇、产业园区与大型小区物管采购",
  },
  {
    id: "factory",
    label: "工厂车间",
    device: "工业清洁设备",
    keywords: "制造工厂、工业园、物流仓储",
    description: "适合厂房保洁、仓储物流与工业园区负责人",
  },
  {
    id: "hotel",
    label: "酒店商超",
    device: "商用洗地机",
    keywords: "酒店管理、购物中心、连锁商超",
    description: "适合星级酒店、商业综合体与大卖场后勤部",
  },
  {
    id: "sanitation",
    label: "保洁环卫",
    device: "扫地机",
    keywords: "保洁公司、环卫工程、市政服务",
    description: "适合专业保洁外包公司与市政环卫项目方",
  },
];

function stripProvinceSuffix(name: string): string {
  return String(name || "").replace(/(?:特别行政区|壮族自治区|回族自治区|维吾尔自治区|自治区|省|市)$/, "");
}

function stripCitySuffix(name: string): string {
  return String(name || "").replace(/(?:自治州|地区|市|盟)$/, "");
}

/**
 * Match a free-text location string (e.g. "杭州" or "江苏省苏州市") to a
 * `{ province, city }` pair from map-regions.json.
 */
export function matchRegionFromText(rawText: string, regions: MapRegionNode[]): MatchedRegion | null {
  const text = String(rawText || "").trim();
  if (!text || !Array.isArray(regions)) return null;

  for (const province of regions) {
    const cities = Array.isArray(province?.cities) ? province.cities : [];
    for (const city of cities) {
      const fullCity = String(city?.name || "").trim();
      if (!fullCity) continue;
      const shortCity = stripCitySuffix(fullCity);
      if (text.includes(fullCity) || (shortCity.length >= 2 && text.includes(shortCity))) {
        return { province: String(province.name || ""), city: fullCity };
      }
    }
  }

  for (const province of regions) {
    const fullProvince = String(province?.name || "").trim();
    if (!fullProvince) continue;
    const shortProvince = stripProvinceSuffix(fullProvince);
    if (text.includes(fullProvince) || (shortProvince.length >= 2 && text.includes(shortProvince))) {
      const firstCity = province.cities?.[0]?.name || "";
      return { province: fullProvince, city: String(firstCity) };
    }
  }

  return null;
}
