import React from 'react';
import { SafeMarkdown, type CodeBlockClassNames } from '../markdown';

const WORKSPACE_CODE_BLOCK_CLASSES: CodeBlockClassNames = {
  block: 'ws-code-block',
  header: 'ws-code-header',
  lang: 'ws-code-lang',
  copy: 'ws-code-copy'
};

/** Workspace-styled hardened Markdown view using `.ws-md` and `.ws-code-block` classes. */
export const WorkspaceMarkdown = React.memo(function WorkspaceMarkdown({
  children,
  className = ''
}: {
  children?: string | null;
  className?: string;
}) {
  return (
    <SafeMarkdown
      className={className}
      rootClass="ws-md"
      codeBlockClassNames={WORKSPACE_CODE_BLOCK_CLASSES}
      blockedImgClass="ws-blocked-img"
      unsafeLinkClass="ws-unsafe-link"
      tableWrapClass="ws-table-wrap"
    >
      {children}
    </SafeMarkdown>
  );
});
