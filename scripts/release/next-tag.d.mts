export declare function getCalVerPrefix(date?: Date | string | number): { year: number; month: number };
export declare function validateTag(tag: string): string;
export declare function computeNextTag(options?: {
  tags?: string[];
  date?: Date | string | number;
  customTag?: string;
  packageVersion?: string;
}): { tag: string; version: string };
