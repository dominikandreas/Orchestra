export declare const FINGERPRINT_VERSION: number;

export interface ReleaseMetadata {
  version?: string;
  tag?: string;
  sha: string;
  builtAt?: string;
  repo?: string;
  minBunVersion?: string;
}

export declare function usesBun(dir: string): boolean;
export declare function releaseFingerprintSync(dir: string, options?: { includePublic?: boolean }): string;
export declare function releaseFingerprint(dir: string, options?: { includePublic?: boolean }): Promise<string>;
export declare function readReleaseMetadataSync(dir: string): ReleaseMetadata | undefined;
export declare function readReleaseMetadata(dir: string): Promise<ReleaseMetadata | undefined>;
