export interface BLink { label: string; url: string }
export interface BItem {
  devId?: number; headline: string; what: string; why: string; next: string;
  agency?: string; market?: string; value?: string; links: BLink[]; priority: number;
  verification: string; license: string; sourceIds: string[]; kind: string; removed?: boolean; commentary?: string;
}
export interface BSection {
  id: string; title: string; intro?: string; items?: BItem[]; bullets?: { text: string; devIds?: number[]; removed?: boolean }[];
  table?: { headers: string[]; rows: string[][]; devIds?: (number | null)[] }; removed?: boolean; commentary?: string;
}
export interface BriefingContent {
  meta: { kind: 'daily' | 'weekly'; title: string; periodStart: string; periodEnd: string; generatedAt: string; profile: 'neutral' | 'company'; company?: string; editionNote?: string };
  sections: BSection[];
  caveats: string[];
  sourcesNote: string;
  stats: Record<string, number | string>;
}
