import React, { useEffect, useState } from 'react';
import { Bot, Pin, Terminal } from 'lucide-react';
import type { ConnectionUsageSnapshot } from '../../shared/provider-usage';
import { formatResetCountdown, formatUpdatedAgo, pinnedBuckets, savePins } from './usage-format';
import './usage.css';

export function UsageBar({ label, percent }: { label: string; percent: number }) {
  return <div className="usage-bar" role="progressbar" aria-label={label} aria-valuenow={percent}>
    <div data-tone={percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : 'ok'} style={{ width: `${percent}%` }} />
  </div>;
}

interface Props {
  snapshot: ConnectionUsageSnapshot;
  compact?: boolean;
  busy?: boolean;
  onRefresh: () => void;
}

export function ProviderUsageCard({ snapshot: s, compact, busy, onRefresh }: Props) {
  const [now, setNow] = useState(Date.now);
  const [pins, setPins] = useState(() => pinnedBuckets(s.connectionId));
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  function toggle(id: string) {
    const next = pins.includes(id) ? pins.filter(p => p !== id) : [...pins, id];
    savePins(s.connectionId, next);
    setPins(next);
  }
  const plan = s.planType || ({ cli: 'CLI', oauth_codex: 'Codex', oauth_chatgpt: 'ChatGPT', api_key: 'API key', unknown: '' })[s.authKind ?? 'unknown'];
  const Icon = s.provider === 'agy' ? Terminal : Bot;
  const buckets = [...s.buckets].sort((a, b) => Number(pins.includes(b.id)) - Number(pins.includes(a.id)));
  const credits = s.credits;
  const stats = s.activity;
  return <article className={`usage-card${compact ? ' usage-compact' : ''}`}>
    <header className="usage-row">
      <Icon aria-hidden size={19} />
      <div className="usage-title"><strong>{s.connectionName}</strong><small>{s.displayName}{s.accountLabel && ` · ${s.accountLabel}`}</small></div>
      {plan && <span className="usage-pill">{plan}</span>}
      <button type="button" className="icon-btn" aria-label={`Refresh ${s.connectionName}`} onClick={onRefresh} disabled={busy}>↻</button>
    </header>
    {buckets.map(b => {
      const remaining = b.resetAfterSeconds == null ? null : b.resetAfterSeconds - (now - Date.parse(s.fetchedAt)) / 1000;
      return <div key={b.id} title={b.description}>
        <div className="usage-row"><strong>{b.label}</strong>
          {!compact && <button className="icon-btn" type="button" aria-label={`Pin ${b.label}`} aria-pressed={pins.includes(b.id)} onClick={() => toggle(b.id)}><Pin size={13} /></button>}
          <span className="usage-end">{b.usedPercent === null ? 'Unknown' : `${b.usedPercent}% used`}</span>
        </div>
        {b.usedPercent !== null && <UsageBar label={b.label} percent={b.usedPercent} />}
        <small>{b.limitReached && 'Limit reached · '}{formatResetCountdown(b.resetAt, remaining, now)}</small>
      </div>;
    })}
    {credits && <div className="usage-row">Credits <strong className="usage-end">{credits.unlimited ? 'Unlimited' : credits.balance ?? (credits.hasCredits ? 'Available' : 'None')}{credits.overageLimitReached && ' · Overage limit reached'}</strong></div>}
    {stats && s.source === 'orchestra_activity' && <div>
      <strong>Orchestra activity</strong>
      <p>5h · {stats.window5hTokens.toLocaleString()} tokens · {stats.window5hTurns} turns/jobs</p>
      <p>7d · {stats.window7dTokens.toLocaleString()} tokens · {stats.window7dTurns} turns/jobs</p>
    </div>}
    {s.status === 'unsupported' && <small>Plan usage unavailable for this provider.</small>}
    {s.note && <small>{s.note}</small>}
    {s.externalUsageUrl && <a href={s.externalUsageUrl} target="_blank" rel="noopener noreferrer">View provider usage ↗</a>}
    {s.error && <div role="alert">{s.error} <button type="button" onClick={onRefresh} disabled={busy}>Retry</button></div>}
    <small>{busy ? 'Updating…' : `Updated ${formatUpdatedAgo(s.fetchedAt, now)}`}</small>
  </article>;
}
