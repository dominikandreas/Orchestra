import { hash, redact, type Row } from './store.js';
import { summarizeComment } from './protocol.js';
import { projectKnowledge } from './project-metadata.js';

export const DEFAULT_KNOWLEDGE_LIMIT = 16_000;
export const DEFAULT_TOOL_KNOWLEDGE_LIMIT = 32_000;
export const DEFAULT_FEEDBACK_LIMIT = 10_000;
export const DEFAULT_JOB_DIFF_LIMIT = 24_000;
export const DEFAULT_INSPECT_DIFF_LIMIT = 16_000;
export const DEFAULT_PIPELINE_CONTEXT_LIMIT = 14_000;
export const DEFAULT_CHECK_LOG_TAIL = 6_000;
export const DEFAULT_TERMINAL_OUTPUT_LIMIT = 16_000;
export const DEFAULT_RECORD_SLICE_LIMIT = 16_000;


export function truncateText(
 text: string,
 maxChars: number,
 options: { fromTail?: boolean; hint?: string } = {}
): { text: string; truncated: boolean; totalLength: number } {
 const totalLength = text.length;
 if (maxChars <= 0) return { text: '', truncated: totalLength > 0, totalLength };
 if (totalLength <= maxChars) return { text, truncated: false, totalLength };
 const omitted = totalLength - maxChars;
 const hint = options.hint ? `; ${options.hint}` : '';
 if (options.fromTail) {
  return {
   text: `[... omitted ${omitted} earlier chars of ${totalLength}${hint} ...]\n${text.slice(-maxChars)}`,
   truncated: true,
   totalLength
  };
 }
 return {
  text: `${text.slice(0, maxChars)}\n[... truncated; showing ${maxChars} of ${totalLength} chars${hint} ...]`,
  truncated: true,
  totalLength
 };
}

export function previewText(text: unknown, maxChars = 300): string | undefined {
 if (typeof text !== 'string') return undefined;
 const trimmed = text.trim();
 if (!trimmed) return undefined;
 return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

export function summarizeImagesForAgent(images: any[] | undefined): any[] | undefined {
 if (!Array.isArray(images)) return images;
 return images.map((img) => {
  if (!img || typeof img !== 'object') return img;
  const { data: _data, url: _url, ...meta } = img;
  const omittedBase64Bytes = typeof img.data === 'string' ? img.data.length : undefined;
  return omittedBase64Bytes !== undefined ? { ...meta, omittedBase64Bytes } : meta;
 });
}

export function summarizeCommentForAgent(comment: Row): Record<string, any> {
 const base = summarizeComment(comment);
 if (base.images !== undefined) base.images = summarizeImagesForAgent(base.images);
 return base;
}

function isTrivialDefaultKnowledge(path: string, content: string): boolean {
 const trimmed = content.trim();
 return !trimmed || (path === 'knowledge.md' && trimmed === '# Project knowledge');
}

export function formatKnowledgeFiles(
 files: Array<{ path: string; content?: string }>,
 options: { maxChars?: number; project?: { name?: string; description?: string }; skipIfEmptyDefault?: boolean } = {}
): string {
 const maxChars = options.maxChars ?? DEFAULT_KNOWLEDGE_LIMIT;
 const skipEmpty = options.skipIfEmptyDefault !== false;
 const sections: string[] = [];

 const desc = options.project?.description?.trim();
 const sorted = [...files]
  .filter((f) => typeof f.content === 'string')
  .filter((f) => !skipEmpty || !isTrivialDefaultKnowledge(f.path, f.content!))
  .sort((a, b) => (a.path === 'knowledge.md' ? -1 : b.path === 'knowledge.md' ? 1 : a.path.localeCompare(b.path)));

 if (!sorted.length && !desc) return '';

 if (options.project?.name || desc) {
  const headerParts: string[] = [];
  if (options.project?.name) headerParts.push(`Project: ${options.project.name}`);
  if (desc) headerParts.push(`Description: ${desc}`);
  if (headerParts.length) sections.push(headerParts.join('\n'));
 }

 let used = sections.join('\n\n').length;
 const skipped: string[] = [];

 for (const file of sorted) {
  const heading = `### ${file.path}\n`;
  const content = file.content!.trim();
  const entry = `${heading}${content}`;
  const separator = sections.length ? 2 : 0;
  if (used + separator + entry.length <= maxChars) {
   sections.push(entry);
   used += separator + entry.length;
  } else {
   const remaining = maxChars - used - separator - heading.length - 120;
   if (remaining > 200) {
    sections.push(`${heading}${truncateText(content, remaining).text}`);
    used = maxChars;
   } else {
    skipped.push(`${file.path} (${content.length} chars)`);
   }
  }
 }

 if (skipped.length) {
  sections.push(`Omitted knowledge files (exceeded ${maxChars} char budget): ${skipped.join(', ')}`);
 }

 return sections.join('\n\n');
}

export async function formatProjectKnowledgeToolResult(
 project: { id: string; name?: string; description?: string },
 options: { path?: string; includeContent?: boolean; maxTotalChars?: number } = {}
) {
 if (options.path !== undefined) {
  const single = await projectKnowledge(project, { path: options.path });
  const maxSingle = options.maxTotalChars ?? DEFAULT_TOOL_KNOWLEDGE_LIMIT;
  if (single.content.length > maxSingle) {
   const sliced = truncateText(single.content, maxSingle);
   return { ...single, content: sliced.text, truncated: true, totalLength: sliced.totalLength };
  }
  return single;
 }
 if (options.includeContent === false) {
  return projectKnowledge(project, { includeContent: false });
 }
 const full = await projectKnowledge(project);
 const maxTotal = options.maxTotalChars ?? DEFAULT_TOOL_KNOWLEDGE_LIMIT;
 const totalChars = full.files.reduce((sum, f) => sum + (f.content?.length || 0), 0);
 if (totalChars <= maxTotal) return full;

 const sorted = [...full.files].sort((a, b) =>
  a.path === 'knowledge.md' ? -1 : b.path === 'knowledge.md' ? 1 : a.path.localeCompare(b.path)
 );
 let used = 0;
 const files = sorted.map((f) => {
  const content = f.content || '';
  if (used + content.length <= maxTotal) {
   used += content.length;
   return f;
  }
  const remaining = Math.max(0, maxTotal - used);
  if (remaining > 400) {
   used = maxTotal;
   return {
    path: f.path,
    content: truncateText(content, remaining, { hint: 'call project_knowledge with path to read full file' }).text,
    size: content.length,
    truncated: true
   };
  }
  return {
   path: f.path,
   size: content.length,
   truncated: true,
   note: 'Content omitted due to size budget; call project_knowledge with this path to read.'
  };
 });
 return { projectId: full.projectId, revision: full.revision, files, truncated: true, totalChars };
}

export function formatPromptsAndSkills(
 resources: Row[],
 options: {
  hasSkillTool?: boolean;
  includeSkillsInlineMaxChars?: number;
  totalSkillBudgetChars?: number;
  maxPromptChars?: number;
 } = {}
): { promptSection: string; skillSection: string; indexedSkills: Row[] } {
 const active = resources.filter((r) => r.active && r.kind !== 'extension');
 const prompts = active.filter((r) => r.kind !== 'skill');
 const skills = active.filter((r) => r.kind === 'skill');

 const maxPromptChars = options.maxPromptChars ?? 16_000;
 let promptBudget = maxPromptChars;
 const promptParts: string[] = [];
 for (const p of prompts) {
  if (promptBudget <= 0) break;
  const body = String(p.content || '');
  const bounded = body.length > promptBudget ? truncateText(body, promptBudget).text : body;
  promptBudget -= bounded.length;
  promptParts.push(`Instruction "${p.name}":\n${bounded}`);
 }

 const inlineMax = options.includeSkillsInlineMaxChars ?? 0;
 let totalSkillBudget = options.totalSkillBudgetChars ?? 0;
 const inlineSkills: string[] = [];
 const indexedSkills: Row[] = [];

 for (const s of skills) {
  const body = String(s.content || '');
  if (inlineMax > 0 && body.length <= inlineMax && body.length <= totalSkillBudget) {
   totalSkillBudget -= body.length;
   inlineSkills.push(`Skill "${s.name}":\n${body}`);
  } else {
   indexedSkills.push(s);
  }
 }

 const skillParts: string[] = [...inlineSkills];
 if (indexedSkills.length) {
  const indexLines = indexedSkills.map((s) => {
   const desc = previewText(s.description, 140) || previewText(String(s.content || '').replace(/\s+/g, ' '), 120) || 'No description';
   const scope = s.projectId ? 'project' : 'global';
   return `- "${s.name}" (${scope}): ${desc}`;
  });
  const hint = options.hasSkillTool
   ? 'Active skills (call use_skill with the skill name when relevant to load full instructions):'
   : 'Active skills:';
  skillParts.push(`${hint}\n${indexLines.join('\n')}`);
 }

 return {
  promptSection: promptParts.join('\n\n'),
  skillSection: skillParts.join('\n\n'),
  indexedSkills
 };
}

export function sortActiveFirstNewest(rows: Row[], activeStatuses: string[]): Row[] {
 const activeSet = new Set(activeStatuses);
 return [...rows].sort((a, b) => {
  const aAct = activeSet.has(a.status) ? 0 : 1;
  const bAct = activeSet.has(b.status) ? 0 : 1;
  if (aAct !== bAct) return aAct - bAct;
  return String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || ''));
 });
}

export function formatWorkspaceMemorySections(
 session: Row,
 memory: Array<{ path: string; content: string; revision: string; missing?: boolean }>
): { effectiveIdentity: string; memoryBlock: string } {
 const identityEntry = memory.find((f) => f.path.endsWith('/IDENTITY.md'));
 const effectiveIdentity = String(redact(identityEntry && !identityEntry.missing ? identityEntry.content : session.identity));

 const populatedSections: string[] = [];
 const emptyPaths: string[] = [];

 for (const f of memory) {
  // Avoid duplicating session.identity when IDENTITY.md is not an on-disk override.
  if (f.path.endsWith('/IDENTITY.md')) {
   if (!f.missing && f.content && f.content !== session.identity) {
    populatedSections.push(`### ${f.path} (rev: ${f.revision})\n${String(redact(f.content))}`);
   }
   continue;
  }
  if (!f.content) {
   emptyPaths.push(f.path);
  } else {
   populatedSections.push(`### ${f.path} (rev: ${f.revision})\n${String(redact(f.content))}`);
  }
 }

 const memoryParts: string[] = [];
 if (populatedSections.length) memoryParts.push(populatedSections.join('\n\n'));
 if (emptyPaths.length) memoryParts.push(`Empty memory files (rev: ${hash('')}): ${emptyPaths.join(', ')}`);

 return { effectiveIdentity, memoryBlock: memoryParts.join('\n\n') };
}
