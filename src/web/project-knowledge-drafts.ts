// Knowledge draft/model types, constants, and storage helpers for the project
// knowledge panel (Phase 3B M3d split out of project-knowledge.tsx). The panel
// component itself stays in ./project-knowledge.tsx, which re-exports the public
// names below so existing import paths keep working.
export type KnowledgeFile = { path: string; content?: string };
export type Draft = { content: string; saved: string; revision?: string };
export type Drafts = Map<string, Draft>;
export type Selection = { kind: 'canonical'; path: string } | { kind: 'memory'; path: string } | null;

export type HistoryEntry = { revision: string; created: string; message: string };
export type RevisionSnapshot = {
  projectId: string;
  revision: string;
  metadata: { name: string; description: string; knowledge: string; files?: Record<string, string> };
};

export const MAX_MEMORY_BYTES = 65536;
export const draftStorageKey = 'orchestra:project-knowledge-drafts';

export function restoreKnowledgeDrafts(): Drafts {
  try {
    const entries = JSON.parse(sessionStorage.getItem(draftStorageKey) || '[]');
    return new Map(
      entries.filter(
        (e: any) =>
          Array.isArray(e) &&
          typeof e[0] === 'string' &&
          typeof e[1]?.content === 'string' &&
          typeof e[1]?.saved === 'string'
      )
    );
  } catch {
    return new Map();
  }
}

export const validRelativePath = (path: string) =>
  Boolean(path) &&
  !path.startsWith('/') &&
  !path.includes('\\') &&
  !path.split('/').some((p) => !p || p === '.' || p === '..');
