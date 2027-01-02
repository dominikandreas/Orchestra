export declare const REQUIRED_RELEASE_ENTRIES: string[];
export declare function sha256File(filePath: string): Promise<string>;
export declare function buildRelease(options: {
  rootDir?: string;
  outDir?: string;
  tag: string;
  version?: string;
  sha: string;
  repo?: string;
  minBunVersion?: string;
  builtAt?: string;
}): Promise<{
  assetName: string;
  assetSha256: string;
  tarballPath: string;
  sumsPath: string;
  manifestPath: string;
  metadata: Record<string, any>;
  manifest: Record<string, any>;
}>;
