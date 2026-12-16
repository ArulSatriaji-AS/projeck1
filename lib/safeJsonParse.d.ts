export function normalizeLooseJson(raw: string): string;
export function repairTruncatedJson(raw: string): any;
export function safeJsonParse<T = any>(rawText: string | undefined | null, fallback?: any): T;
export const safeParseJson: typeof safeJsonParse;
export const safeParseGeminiJson: typeof safeJsonParse;
export default safeJsonParse;
