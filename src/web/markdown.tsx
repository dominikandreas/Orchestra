import React, { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import { Check, Copy, ImageOff } from 'lucide-react';

export interface CodeBlockClassNames {
  block: string;
  header: string;
  lang: string;
  copy: string;
}

export interface SafeMarkdownProps {
  children?: string | null;
  className?: string;
  rootClass: string;
  codeBlockClassNames: CodeBlockClassNames;
  blockedImgClass?: string;
  unsafeLinkClass?: string;
  tableWrapClass?: string;
}

/**
 * Normalize LaTeX \(...\) and \[...\] delimiters outside fenced code blocks
 * (backtick or tilde, closed or unclosed during streaming) and inline code spans
 * so KaTeX renders standard math syntax cleanly without mangling code.
 */
export function normalizeMath(raw: string): string {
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

/** Validate a markdown link href, rejecting control chars, protocol-relative URLs, and active schemes. */
export function safeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (
    !trimmed ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    /^\/%5c/i.test(trimmed)
  ) {
    return undefined;
  }
  if (/^(https?:|mailto:|#|\/)/i.test(trimmed)) return trimmed;
  return undefined;
}

/** Recursively extract plain text from React code children for clipboard copy. */
export function extractCodeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractCodeText).join('');
  if (React.isValidElement(node) && (node.props as any)?.children !== undefined) {
    return extractCodeText((node.props as any).children);
  }
  return '';
}

function SafeCodeBlock({
  className,
  children,
  classes
}: {
  className?: string;
  children: React.ReactNode;
  classes: CodeBlockClassNames;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const match = /language-([\w-]+)/.exec(className || '');
  const lang = match?.[1] || 'text';
  const codeText = extractCodeText(children).replace(/\n$/, '');

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const onCopy = async () => {
    try {
      await navigator.clipboard?.writeText(codeText);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  };

  return (
    <div className={classes.block}>
      <div className={classes.header}>
        <span className={classes.lang}>{lang}</span>
        <button type="button" className={classes.copy} onClick={onCopy} title="Copy code">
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

/** Hardened Markdown renderer shared by standard and workspace views. */
function SafeMarkdownBase({
  children,
  className = '',
  rootClass,
  codeBlockClassNames,
  blockedImgClass,
  unsafeLinkClass,
  tableWrapClass
}: SafeMarkdownProps) {
  const content = normalizeMath(children || '');
  if (!content.trim()) return null;

  return (
    <div className={`${rootClass} ${className}`.trim()}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: false, maxSize: 20 }], rehypeHighlight]}
        components={{
          // SECURITY: Never render <img> tags or trigger remote requests from untrusted markdown.
          img({ alt }: any) {
            return (
              <span className={blockedImgClass} title="Remote images are blocked in untrusted output">
                <ImageOff size={12} aria-hidden="true" />
                [Image: {alt || 'image'}]
              </span>
            );
          },
          pre({ children: preChildren }: any) {
            const child: any = Array.isArray(preChildren) ? preChildren[0] : preChildren;
            const cls = child?.props?.className || '';
            const inner = child?.props?.children ?? preChildren;
            return (
              <SafeCodeBlock className={cls} classes={codeBlockClassNames}>
                {inner}
              </SafeCodeBlock>
            );
          },
          a({ href, children: linkChildren }: any) {
            const clean = safeHref(href);
            if (!clean) return <span className={unsafeLinkClass}>{linkChildren}</span>;
            const isExternal = /^https?:/i.test(clean);
            return (
              <a
                href={clean}
                target={isExternal ? '_blank' : undefined}
                rel={isExternal ? 'noopener noreferrer' : undefined}
              >
                {linkChildren}
              </a>
            );
          },
          ...(tableWrapClass
            ? {
                table({ children: tableChildren }: any) {
                  return (
                    <div className={tableWrapClass}>
                      <table>{tableChildren}</table>
                    </div>
                  );
                }
              }
            : {})
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

const STANDARD_CODE_BLOCK_CLASSES: CodeBlockClassNames = {
  block: 'code-block',
  header: 'code-block-bar',
  lang: 'code-lang',
  copy: 'code-copy'
};

/** Standard hardened Markdown view using `.md` and `.code-block` classes. */
function MarkdownBase({ children, className = '' }: { children?: string | null; className?: string }) {
  return (
    <SafeMarkdown
      className={className}
      rootClass="md"
      codeBlockClassNames={STANDARD_CODE_BLOCK_CLASSES}
      blockedImgClass="md-blocked-img"
      unsafeLinkClass="md-unsafe-link"
    >
      {children}
    </SafeMarkdown>
  );
}

// Memoized wrappers: props are strings plus module-level constant class-name
// objects, so React.memo's shallow compare skips re-rendering the (expensive)
// Markdown/KaTeX/highlight tree when a parent re-renders with identical content
// (e.g. on unrelated SSE state updates).
export const SafeMarkdown = React.memo(SafeMarkdownBase);
export const Markdown = React.memo(MarkdownBase);
