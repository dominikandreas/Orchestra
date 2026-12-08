/**
 * Phase 3 M4 — CSS token unification guard tests.
 *
 * Ensures:
 * 1. Both theme blocks (`:root, [data-theme="dark"]` and `[data-theme="light"]`)
 *    in `style.css` and `workspace-tokens.css` define the exact same custom-property set.
 * 2. Consolidated raw color and radius literals do not regress outside custom-property
 *    definitions and `.hljs` syntax-highlighting overrides.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function collectCssFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectCssFiles(full));
    } else if (entry.name.endsWith('.css')) {
      results.push(full);
    }
  }
  return results.sort();
}

function extractThemeTokens(css: string): { dark: string[]; light: string[] } {
  const extract = (pattern: RegExp, label: string): string[] => {
    const match = css.match(pattern);
    assert.ok(match, `Missing ${label} block`);
    const tokens = [...match[1].matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1]);
    return tokens.sort();
  };
  return {
    dark: extract(/:root,\s*\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/, 'dark theme'),
    light: extract(/\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/, 'light theme')
  };
}

test('style.css defines identical custom property sets in both dark and light theme blocks', () => {
  const css = readFileSync(join(process.cwd(), 'src/web/style.css'), 'utf8');
  const { dark, light } = extractThemeTokens(css);
  assert.deepEqual(light, dark);
  assert.ok(dark.includes('--bad-line'));
  assert.ok(dark.includes('--radius-sm'));
  assert.ok(dark.includes('--font-mono'));
});

test('workspace-tokens.css defines identical custom property sets in both dark and light theme blocks', () => {
  const css = readFileSync(join(process.cwd(), 'src/web/workspace/workspace-tokens.css'), 'utf8');
  const { dark, light } = extractThemeTokens(css);
  assert.deepEqual(light, dark);
  assert.ok(dark.includes('--ws-terminal-fg'));
  assert.ok(dark.includes('--ws-approve-bg'));
});

test('consolidated raw color and radius literals do not regress outside token definitions and hljs overrides', () => {
  const files = collectCssFiles(join(process.cwd(), 'src/web'));
  assert.ok(files.length >= 10, 'Expected CSS files in src/web');

  const forbiddenColors: Array<[string, RegExp]> = [
    ['rgba(239, 68, 68, 0.35)', /rgba\(\s*239\s*,\s*68\s*,\s*68\s*,\s*0\.35\s*\)/i],
    ['rgba(239, 68, 68, 0.4)', /rgba\(\s*239\s*,\s*68\s*,\s*68\s*,\s*0\.4\s*\)/i],
    ['rgba(239, 68, 68, 0.22)', /rgba\(\s*239\s*,\s*68\s*,\s*68\s*,\s*0\.22\s*\)/i],
    ['rgba(245, 158, 11, 0.35)', /rgba\(\s*245\s*,\s*158\s*,\s*11\s*,\s*0\.35\s*\)/i],
    ['rgba(245, 158, 11, 0.4)', /rgba\(\s*245\s*,\s*158\s*,\s*11\s*,\s*0\.4\s*\)/i],
    ['rgba(245, 158, 11, 0.45)', /rgba\(\s*245\s*,\s*158\s*,\s*11\s*,\s*0\.45\s*\)/i],
    ['rgba(245, 158, 11, 0.14)', /rgba\(\s*245\s*,\s*158\s*,\s*11\s*,\s*0\.14\s*\)/i],
    ['rgba(245, 158, 11, 0.16)', /rgba\(\s*245\s*,\s*158\s*,\s*11\s*,\s*0\.16\s*\)/i],
    ['rgba(96, 165, 250, 0.35)', /rgba\(\s*96\s*,\s*165\s*,\s*250\s*,\s*0\.35\s*\)/i],
    ['rgba(46, 204, 113, 0.3)', /rgba\(\s*46\s*,\s*204\s*,\s*113\s*,\s*0\.3\s*\)/i],
    ['rgba(94, 106, 210, 0.35)', /rgba\(\s*94\s*,\s*106\s*,\s*210\s*,\s*0\.35\s*\)/i],
    ['rgba(94, 106, 210, 0.45)', /rgba\(\s*94\s*,\s*106\s*,\s*210\s*,\s*0\.45\s*\)/i],
    ['rgba(0, 0, 0, 0.55)', /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\.55\s*\)/i],
    ['rgba(255, 255, 255, 0.14)', /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.14\s*\)/i],
    ['rgba(255, 255, 255, 0.06)', /rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.06\s*\)/i],
    ['#090b10', /#090b10\b/i],
    ['#d7deea', /#d7deea\b/i],
    ['#e2e8f0', /#e2e8f0\b/i],
    ['#94a3b8', /#94a3b8\b/i],
    ['#cbd5e1', /#cbd5e1\b/i],
    ['#f8fafc', /#f8fafc\b/i],
    ['#fff', /#fff\b/i],
    ['#ffffff', /#ffffff\b/i]
  ];

  const violations: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (line.includes('.hljs') || /^\s*--[a-z0-9-]+:/.test(line)) return;
      for (const [label, pattern] of forbiddenColors) {
        if (pattern.test(line)) {
          violations.push(`${file}:${idx + 1} raw color ${label}`);
        }
      }
      if (/border-radius:\s*(?:4|6|8|10|999)px(?=[;\s}])/.test(line)) {
        violations.push(`${file}:${idx + 1} raw standalone border-radius literal`);
      }
    });
  }

  assert.deepEqual(violations, []);
});
