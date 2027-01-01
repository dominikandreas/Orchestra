import { usePopover } from './usePopover';
import React from 'react';
import { AlertCircle, Brain, ChevronDown, Cpu, Loader2, RefreshCw } from 'lucide-react';
import { thinkingLabel, thinkingLevels } from '../lib';
import type {
  ThinkingLevel,
  WorkspaceConnectionChoice,
  WorkspaceModelChoice
} from './types';

export interface ModelSelectionProps {
  project: string;
  providerChoices: WorkspaceConnectionChoice[];
  connectionState: string;
  connection: string;
  onConnectionChange: (nextConnection: string) => void;
  validModels: WorkspaceModelChoice[];
  modelState: string;
  modelError: string;
  model: string;
  onModelChange: (nextModel: string) => void;
  validModel: boolean;
  thinkingLevel: ThinkingLevel;
  onThinkingLevelChange: (nextThinkingLevel: ThinkingLevel) => void;
  onRetryDiscovery: () => void;
}

interface ModelThinkingPickersProps extends ModelSelectionProps {
  variant: 'launchpad' | 'composer' | 'sidebar';
  disabled?: boolean;
}

export function ModelThinkingPickers({
  variant,
  disabled = false,
  project,
  providerChoices,
  connectionState,
  connection,
  onConnectionChange,
  validModels,
  modelState,
  modelError,
  model,
  onModelChange,
  validModel,
  thinkingLevel,
  onThinkingLevelChange,
  onRetryDiscovery
}: ModelThinkingPickersProps) {
  const {root, open: expanded, setOpen: setExpanded} = usePopover();
  const panelId = React.useId();
  const selectedModel = validModels.find((m) => m.id === model);
  const canRetry =
    connectionState === 'error' || modelState === 'error' || modelState === 'empty';
  const nonReasoningWarning =
    validModel && selectedModel?.reasoning === false && thinkingLevel !== 'off';

  const providerLabel =
    variant === 'sidebar' ? 'New conversation provider' : 'Model connection';
  const modelLabel = variant === 'sidebar' ? 'New conversation model' : 'Model';
  const thinkingAriaLabel =
    variant === 'sidebar' ? 'New conversation thinking effort' : 'Thinking effort';

  const formatModelOption = (m: WorkspaceModelChoice) =>
    m.reasoning ? `${m.name || m.id} (reasoning)` : m.name || m.id;

  const reasoningHint = nonReasoningWarning && (
    <small className="ws-discovery-note ws-model-hint">
      <Brain size={12} aria-hidden="true" />
      Selected model does not advertise reasoning; thinking effort applies to reasoning-capable
      models.
    </small>
  );
  const notices = (
    <div className="ws-composer-notices">
      {connectionState === 'loading' && (
        <small className="ws-discovery-note">
          <Loader2 size={12} className="spin" aria-hidden="true" />
          Loading connections…
        </small>
      )}
      {connectionState === 'error' && (
        <small role="alert" className="ws-discovery-error">
          <AlertCircle size={12} aria-hidden="true" />
          Could not load project connections. Retry or check project access.
        </small>
      )}
      {modelState === 'loading' && (
        <small className="ws-discovery-note">
          <Loader2 size={12} className="spin" aria-hidden="true" />
          Loading workspace models…
        </small>
      )}
      {modelState === 'empty' && (
        <small className="ws-discovery-note">
          No network models are available for this connection in the isolated workspace runtime.
          Check the provider configuration.
        </small>
      )}
      {modelState === 'error' && (
        <small role="alert" className="ws-discovery-error">
          <AlertCircle size={12} aria-hidden="true" />
          {modelError}
        </small>
      )}
      {variant !== 'composer' && reasoningHint}
      {variant !== 'sidebar' && connectionState !== 'loading' && !validModel && (
        <p className="chat-composer-hint">
          {connectionState === 'empty'
            ? 'No connected providers are available to this project. Connect a provider and select a model to send a message. '
            : 'Connect a provider and select a model to send a message. '}
          <a href={`/settings?project=${encodeURIComponent(project)}`}>
            Open connection settings
          </a>
        </p>
      )}
    </div>
  );

  if (variant === 'sidebar') {
    return (
      <div className="ws-sidebar-model-stack">
        <label>
          Provider
          <select
            aria-label={providerLabel}
            value={connection}
            disabled={disabled}
            onChange={(e) => onConnectionChange(e.target.value)}
          >
            <option value="">Choose connected provider</option>
            {providerChoices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>

        <label>
          Model
          <select
            aria-label={modelLabel}
            value={model}
            disabled={disabled}
            onChange={(e) => onModelChange(e.target.value)}
          >
            <option value="">Choose model</option>
            {validModels.map((m) => (
              <option key={m.id} value={m.id}>
                {formatModelOption(m)}
              </option>
            ))}
          </select>
        </label>

        <label>
          Thinking effort
          <select
            aria-label={thinkingAriaLabel}
            value={thinkingLevel}
            disabled={disabled}
            onChange={(e) => onThinkingLevelChange(e.target.value as ThinkingLevel)}
          >
            {thinkingLevels.map((v) => (
              <option key={v} value={v}>
                {thinkingLabel[v]}
              </option>
            ))}
          </select>
        </label>

        {canRetry && (
          <button
            type="button"
            className="btn btn-sm ws-retry-btn"
            onClick={onRetryDiscovery}
          >
            <RefreshCw size={12} aria-hidden="true" />
            Retry model discovery
          </button>
        )}
        {notices}
      </div>
    );
  }

  if (variant === 'launchpad') {
    return (
      <div className="ws-launchpad-models">
        <div className="ws-quickstart-model-grid">
          <label className="ws-quickstart-field">
            <span className="ws-quickstart-field-label">
              <Cpu size={12} aria-hidden="true" />
              Provider
            </span>
            <select
              aria-label={providerLabel}
              value={connection}
              disabled={disabled}
              onChange={(e) => onConnectionChange(e.target.value)}
            >
              <option value="">Choose connected provider</option>
              {providerChoices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>

          <label className="ws-quickstart-field">
            <span className="ws-quickstart-field-label">Model</span>
            <select
              aria-label={modelLabel}
              value={model}
              disabled={disabled}
              onChange={(e) => onModelChange(e.target.value)}
            >
              <option value="">Choose model</option>
              {validModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {formatModelOption(m)}
                </option>
              ))}
            </select>
          </label>

          <label className="ws-quickstart-field">
            <span className="ws-quickstart-field-label">
              <Brain size={12} aria-hidden="true" />
              Thinking effort
            </span>
            <select
              aria-label={thinkingAriaLabel}
              value={thinkingLevel}
              disabled={disabled}
              onChange={(e) => onThinkingLevelChange(e.target.value as ThinkingLevel)}
            >
              {thinkingLevels.map((v) => (
                <option key={v} value={v}>
                  {thinkingLabel[v]}
                </option>
              ))}
            </select>
          </label>
        </div>

        {(canRetry ||
          connectionState === 'loading' ||
          connectionState === 'error' ||
          modelState === 'loading' ||
          modelState === 'empty' ||
          modelState === 'error' ||
          nonReasoningWarning ||
          (connectionState !== 'loading' && !validModel)) && (
          <div className="ws-launchpad-model-meta">
            {notices}
            {canRetry && (
              <button
                type="button"
                className="btn btn-sm ws-retry-btn"
                onClick={onRetryDiscovery}
              >
                <RefreshCw size={12} aria-hidden="true" />
                Retry model discovery
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div ref={root} className="ws-composer-top">
        <button type="button" className="ws-model-summary" aria-expanded={expanded}
          aria-controls={panelId} onClick={() => setExpanded(!expanded)}>
          <Cpu size={13} aria-hidden="true" />
          <span>{providerChoices.find(c => c.id === connection)?.name || 'Provider'} · {selectedModel?.name || selectedModel?.id || (modelState === 'loading' ? model : '') || 'Choose model'} · {thinkingLabel[thinkingLevel] || thinkingLevel}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
        <div className="ws-floating ws-model-panel" id={panelId} hidden={!expanded}>
          <div className="ws-model-pickers">
            <span className="ws-picker-group ws-picker-models">
              <Cpu size={13} className="ws-model-icon" aria-hidden="true" />
              <select
                aria-label={providerLabel}
                value={connection}
                disabled={disabled}
                onChange={(e) => onConnectionChange(e.target.value)}
              >
                <option value="">Choose connected provider</option>
                {providerChoices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>

              <select
                aria-label={modelLabel}
                value={model}
                disabled={disabled}
                onChange={(e) => onModelChange(e.target.value)}
              >
                <option value="">Choose model</option>
                {validModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {formatModelOption(m)}
                  </option>
                ))}
              </select>
            </span>

            <span className="ws-picker-group ws-picker-thinking">
              <Brain size={13} className="ws-model-icon ws-thinking-icon" aria-hidden="true" />
              <select
                aria-label={thinkingAriaLabel}
                className="ws-thinking-select"
                value={thinkingLevel}
                disabled={disabled}
                title={`Thinking effort: ${thinkingLabel[thinkingLevel] || thinkingLevel}`}
                onChange={(e) => onThinkingLevelChange(e.target.value as ThinkingLevel)}
              >
                {thinkingLevels.map((v) => (
                  <option key={v} value={v}>
                    Thinking: {thinkingLabel[v]}
                  </option>
                ))}
              </select>
            </span>
          </div>
          {expanded && reasoningHint}
        </div>
      </div>
      {canRetry && (
        <button
          type="button"
          className="btn btn-sm ws-retry-btn"
          onClick={onRetryDiscovery}
        >
          <RefreshCw size={12} aria-hidden="true" />
          Retry model discovery
        </button>
      )}
      {(canRetry || !validModel || connectionState === 'loading' || modelState === 'loading') && notices}
    </>
  );
}
