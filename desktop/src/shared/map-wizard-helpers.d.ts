declare module "*map-wizard-helpers.cjs" {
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

  export const POPULAR_CITIES: MapPopularCity[];
  export const INDUSTRY_PRESETS: MapIndustryPreset[];
  export function matchRegionFromText(rawText: string, regions: MapRegionNode[]): MatchedRegion | null;
}
