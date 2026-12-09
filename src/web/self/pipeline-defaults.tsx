import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Code2,
  Compass,
  FlaskConical,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Wrench
} from 'lucide-react';
import { PIPELINE_STAGES, RECOMMENDED_PIPELINE_MODEL, type PipelineStage } from '../../shared/constants';
import { api as defaultApi, cx, thinkingLabel, thinkingLevels, type Item } from '../lib';
import { ErrorNote, Spinner, useWorkspace } from '../ui';
import { buildModelChoices } from '../composer';

type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

interface StageMeta {
  id: PipelineStage;
  step: string;
  title: string;
  access: string;
  description: string;
  icon: React.ComponentType<{ size?: number }>;
}

const STAGE_META: Record<PipelineStage, StageMeta> = {
  research: {
    id: 'research',
    step: '01',
    title: 'Research',
    access: 'Read-only',
    description: 'Maps files, existing patterns, dependencies, and implementation plan.',
    icon: Search
  },
  design: {
    id: 'design',
    step: '02',
    title: 'Design',
    access: 'Read-only',
    description: 'Shapes goals, constraints, alternatives, and acceptance criteria.',
    icon: Compass
  },
  implement: {
    id: 'implement',
    step: '03',
    title: 'Implement',
    access: 'Read-write',
    description: 'Writes code and tests on the candidate change branch.',
    icon: Code2
  },
  test: {
    id: 'test',
    step: '04',
    title: 'Test',
    access: 'Command + AI',
    description: 'Executes repository tests, then assesses recorded output evidence.',
    icon: FlaskConical
  },
  review: {
    id: 'review',
    step: '05',
    title: 'Review',
    access: 'Independent',
    description: 'Audits correctness, security boundaries, regressions, and coverage.',
    icon: ShieldCheck
  },
  address: {
    id: 'address',
    step: '06',
    title: 'Address',
    access: 'Read-write',
    description: 'Resolves review findings and test failures on the change branch.',
    icon: Wrench
  }
};

function normalizeStages(raw: Item | undefined): Record<string, { connectionId: string | null; model: string | null; thinkingLevel: string | null }> {
  const out: Record<string, { connectionId: string | null; model: string | null; thinkingLevel: string | null }> = {};
  for (const stage of PIPELINE_STAGES) {
    const entry = raw?.[stage] || {};
    out[stage] = {
      connectionId: entry.connectionId || null,
      model: entry.model || null,
      thinkingLevel: entry.thinkingLevel || null
    };
  }
  return out;
}

function stagesEqual(a: Item, b: Item): boolean {
  for (const stage of PIPELINE_STAGES) {
    const sa = a[stage] || {};
    const sb = b[stage] || {};
    if ((sa.connectionId || null) !== (sb.connectionId || null)) return false;
    if ((sa.model || null) !== (sb.model || null)) return false;
    if ((sa.thinkingLevel || null) !== (sb.thinkingLevel || null)) return false;
  }
  return true;
}

export function PipelineDefaults({ apiFn = defaultApi }: { apiFn?: ApiFn }) {
  const { state, catalog, me, notify } = useWorkspace();
  const [stages, setStages] = useState<Item>(() => normalizeStages({}));
  const [savedStages, setSavedStages] = useState<Item>(() => normalizeStages({}));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const choices = useMemo(
    () =>
      buildModelChoices(
        (state.connections || []).filter(
          (c: Item) => c.status === 'connected' && (c.ownerId === me?.id || c.shared)
        ),
        catalog || []
      ),
    [state.connections, catalog, me?.id]
  );

  useEffect(() => {
    let alive = true;
    setLoading(true);
    apiFn('/pipeline-stage-defaults')
      .then((res) => {
        if (!alive) return;
        const norm = normalizeStages(res?.stages);
        setStages(norm);
        setSavedStages(norm);
        setError('');
      })
      .catch((e) => {
        if (alive) setError((e as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [apiFn]);

  const dirty = !stagesEqual(stages, savedStages);
  const customizedCount = PIPELINE_STAGES.filter(
    (s) => Boolean(stages[s]?.connectionId || stages[s]?.thinkingLevel)
  ).length;

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const res = await apiFn('/pipeline-stage-defaults', 'PUT', { stages });
      const norm = normalizeStages(res?.stages);
      setStages(norm);
      setSavedStages(norm);
      notify?.('Pipeline stage defaults saved');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const resetAll = () => {
    setStages(normalizeStages({}));
  };

  return (
    <section className="sys-section-card" aria-label="Pipeline stage defaults">
      <div className="sys-section-head">
        <div>
          <h3>
            <SlidersHorizontal size={15} />
            <span>Pipeline Stage Models</span>
            {dirty && <span className="tag tag-accent">Unsaved changes</span>}
          </h3>
          <p>
            Configure per-stage model and thinking defaults for adaptive and fixed change pipelines. Unavailable explicit models block the stage instead of silently substituting. Recommended: {RECOMMENDED_PIPELINE_MODEL.provider} / {RECOMMENDED_PIPELINE_MODEL.model} (validated against the refreshed catalog).
          </p>
        </div>
        <div className="toolbar-actions">
          <span className="tag">
            {customizedCount} customized · {PIPELINE_STAGES.length - customizedCount} inheriting
          </span>
        </div>
      </div>

      <div className="sys-precedence" aria-label="Model resolution precedence">
        <span className="muted-meta">Resolution order:</span>
        <span className="sys-precedence-step">1. Per-pipeline stage override</span>
        <ArrowRight size={11} className="muted" />
        <span className="sys-precedence-step current">2. Global stage default (below)</span>
        <ArrowRight size={11} className="muted" />
        <span className="sys-precedence-step">3. Pipeline model</span>
        <ArrowRight size={11} className="muted" />
        <span className="sys-precedence-step">4. Repository default</span>
      </div>

      <ErrorNote>{error}</ErrorNote>

      {loading ? (
        <div className="muted-meta" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 0' }}>
          <Spinner />
          <span>Loading stage defaults…</span>
        </div>
      ) : (
        <div className="sys-stage-grid">
          {PIPELINE_STAGES.map((stage) => {
            const meta = STAGE_META[stage];
            const Icon = meta.icon;
            const current = stages[stage] || { connectionId: null, model: null, thinkingLevel: null };
            const hasModel = Boolean(current.connectionId && current.model);
            const hasThinking = Boolean(current.thinkingLevel);
            const customized = hasModel || hasThinking;
            const unavailable =
              hasModel &&
              !choices.some(
                (c) => c.connectionId === current.connectionId && c.model === current.model
              );
            const modelValue = hasModel
              ? JSON.stringify([current.connectionId, current.model])
              : '';

            return (
              <div
                key={stage}
                className={cx('sys-stage-card', customized && 'customized')}
                data-stage={stage}
              >
                <div className="sys-stage-head">
                  <div className="sys-stage-id">
                    <span className="sys-stage-num">{meta.step}</span>
                    <Icon size={14} />
                    <strong>{meta.title}</strong>
                  </div>
                  <span className={cx('tag', unavailable && 'tone-bad-text')}>
                    {unavailable ? 'Unavailable' : meta.access}
                  </span>
                </div>

                <p className="sys-stage-desc">{meta.description}</p>

                <div className="sys-stage-controls">
                  <select
                    aria-label={`${meta.title} model`}
                    value={modelValue}
                    disabled={saving}
                    onChange={(e) => {
                      const v = e.target.value ? JSON.parse(e.target.value) : [];
                      setStages((prev) => ({
                        ...prev,
                        [stage]: {
                          ...prev[stage],
                          connectionId: v[0] || null,
                          model: v[1] || null
                        }
                      }));
                    }}
                  >
                    <option value="">Inherit pipeline / repo</option>
                    {unavailable && (
                      <option value={JSON.stringify([current.connectionId, current.model])}>
                        Unavailable: {current.model}
                      </option>
                    )}
                    {choices.map((c) => (
                      <option
                        key={c.value}
                        value={JSON.stringify([c.connectionId, c.model])}
                      >
                        {c.label} · {c.hint}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label={`${meta.title} thinking effort`}
                    value={current.thinkingLevel || ''}
                    disabled={saving}
                    onChange={(e) => {
                      const val = e.target.value || null;
                      setStages((prev) => ({
                        ...prev,
                        [stage]: {
                          ...prev[stage],
                          thinkingLevel: val
                        }
                      }));
                    }}
                  >
                    <option value="">Effort: Inherit</option>
                    {thinkingLevels.map((t) => (
                      <option key={t} value={t}>
                        Effort: {thinkingLabel[t] || t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="sys-pipeline-foot">
        <span className="muted-meta">
          {dirty ? 'You have unsaved stage default changes.' : 'Stage defaults are up to date.'}
        </span>
        <div className="toolbar-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving || loading || customizedCount === 0}
            onClick={resetAll}
          >
            Reset all to inherit
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={saving || loading || !dirty}
            onClick={() => void save()}
          >
            {saving && <Spinner size={12} />}
            <span>Save stage defaults</span>
          </button>
        </div>
      </div>
    </section>
  );
}
