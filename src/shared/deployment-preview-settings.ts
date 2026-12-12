export const MAX_PREVIEW_BASE_ORIGIN_LENGTH = 256;

export type DeploymentPreviewSettings = {
  savedBaseOrigin: string | null;
  effective:
    | { mode: 'origin'; source: 'settings' | 'environment'; baseOrigin: string }
    | { mode: 'invalid'; source: 'settings' | 'environment'; error: string }
    | { mode: 'unconfigured'; source: 'none' };
};
