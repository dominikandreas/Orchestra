import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import { Check, Copy, ImageOff } from 'lucide-react';

/**
 * Normalize LaTeX \(...\) and \[...\] delimiters outside fenced code blocks
 * (backtick or tilde, closed or unclosed during streaming) and inline code spans
 * so KaTeX renders standard math syntax cleanly without mangling code.
 */
function normalizeMath(raw: string): string {
  if (!raw) return '';
  const codePattern = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)/g;
  const parts = raw.split(codePattern);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(/\\\[([\s\S]*?)\\\]/g, (_, body) => `$$${body}$$`)
        .replace(/\\\(([\s\S]*?)\\\)/g, (_, body) => `$${body}$`);
    })
    .join('');
}

function safeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/\\')) return undefined;
  if (/^(https?:|mailto:|#|\/)/i.test(trimmed)) return trimmed;
  return undefined;
}

function extractCodeText(node: any): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractCodeText).join('');
  if (node.props?.children !== undefined) return extractCodeText(node.props.children);
  return '';
}

function WorkspaceCodeBlock({ className, children }: { className?: string; children: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  const match = /language-([\w-]+)/.exec(className || '');
  const lang = match?.[1] || 'text';
  const codeText = extractCodeText(children).replace(/\n$/, '');

  const onCopy = async () => {
    try {
      await navigator.clipboard?.writeText(codeText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  };

  return (
    <div className="ws-code-block">
      <div className="ws-code-header">
        <span className="ws-code-lang">{lang}</span>
        <button type="button" className="ws-code-copy" onClick={onCopy} title="Copy code">
          {copied ? (
            <>
              <Check size={12} />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy size={12} />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className={className}>
        <code>{children}</code>
      </pre>
    </div>
  );
}

export function WorkspaceMarkdown({
  children,
  className = ''
}: {
  children?: string | null;
  className?: string;
}) {
  const content = normalizeMath(children || '');
  if (!content.trim()) return null;

  return (
    <div className={`ws-md ${className}`.trim()}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: false, maxSize: 20 }], rehypeHighlight]}
        components={{
          // SECURITY: Never render <img> tags or trigger remote requests from untrusted markdown.
          img({ alt }: any) {
            return (
              <span className="ws-blocked-img" title="Remote images are blocked in untrusted output">
                <ImageOff size={12} aria-hidden="true" />
                [Image: {alt || 'image'}]
              </span>
            );
          },
          pre({ children: preChildren }: any) {
            const child: any = Array.isArray(preChildren) ? preChildren[0] : preChildren;
            const cls = child?.props?.className || '';
            const inner = child?.props?.children ?? preChildren;
            return <WorkspaceCodeBlock className={cls}>{inner}</WorkspaceCodeBlock>;
          },
          a({ href, children: linkChildren }: any) {
            const clean = safeHref(href);
            if (!clean) return <span className="ws-unsafe-link">{linkChildren}</span>;
            return (
              <a href={clean} target="_blank" rel="noopener noreferrer">
                {linkChildren}
              </a>
            );
          },
          table({ children: tableChildren }: any) {
            return (
              <div className="ws-table-wrap">
                <table>{tableChildren}</table>
              </div>
            );
          }
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
