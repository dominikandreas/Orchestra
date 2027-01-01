import React from 'react';
import { Modal } from '../ui';
import { UsageBar } from './ProviderUsageCard';
import { ProviderUsagePanel } from './ProviderUsagePanel';

interface Props {
  projectId: string;
  connectionId?: string;
  canCompact?: boolean;
  used: number;
  capacity: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  onClose: () => void;
  onCompact: () => void;
  compacting?: boolean;
}
const count = (n: number) => n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n);

export function ContextUsageSheet(props: Props) {
  const { used, capacity, input, output, cacheRead, cacheWrite } = props;
  const percent = capacity > 0 ? Math.min(100, Math.round(100 * used / capacity)) : 0;
  return <Modal title="Context window" onClose={props.onClose} size="sm">
    <div className="usage-context">
      <div>
        {capacity > 0 ? <>
        <div className="usage-row"><strong>{percent}% used</strong><span className="usage-end">{count(used)} / {count(capacity)} tokens</span></div>
        <UsageBar label="Context window" percent={percent} />
        </> : <p>No context used yet</p>}
        <small>Input {count(input)} · Output {count(output)} · Cache read {count(cacheRead)} · Cache write {count(cacheWrite)}</small>
      </div>
      <button className="btn" type="button" disabled={props.compacting || props.canCompact === false} onClick={props.onCompact}>Compact conversation</button>
      <ProviderUsagePanel connectionId={props.connectionId} projectId={props.projectId} />
      <a href="/settings?tab=usage">View all plan usage</a>
    </div>
  </Modal>;
}
