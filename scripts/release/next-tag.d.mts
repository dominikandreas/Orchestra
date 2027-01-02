export declare function parseMajorMinor(version: string): { major: number; minor: number };
export declare function validateTag(tag: string): string;
export declare function computeNextTag(options?: {
  tags?: string[];
  packageVersion?: string;
  customTag?: string;
}): { tag: string; version: string };
