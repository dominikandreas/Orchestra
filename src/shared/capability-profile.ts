export const capabilityProfiles = ['observer', 'steward', 'orchestrator'] as const;
export type CapabilityProfile = typeof capabilityProfiles[number];
