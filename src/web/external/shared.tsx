import React from 'react';
import { shortHash, type Item } from '../lib';
import { CopyButton, type Workspace } from '../ui';
export type Props = Partial<Pick<Workspace, 'modal' | 'close' | 'notify'>> & {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  deployments: Item[];
  repos: Item[];
  jobs: Item[];
  admin: boolean;
  refresh: () => Promise<void>;
  openJob: (id: string) => void;
  initialDeploymentId?: string;
  initialOperationId?: string;
  userId?: string;
  onSelectTarget?: (deployment: string, operation?: string) => void;
  onAnalyzeInChat?: (deployment: Item, operation: Item, excerpt: string) => void | Promise<void>;
};
export type Target = Props & {
  d: Item;
  base: string;
  approved: boolean;
  busy: boolean;
  reload: () => Promise<void>;
  run: (task: () => Promise<unknown>) => Promise<void>;
  ask: (title: string, body: React.ReactNode, action: string, task: () => Promise<any>) => void;
  remove: () => void;
};
export function Hash({ value }: { value?: string }) {
  return value ? (
    <span className="ext-hash">
      <code title={value}>{shortHash(value)}</code>
      <CopyButton text={value} />
    </span>
  ) : (
    <>—</>
  );
}
export function Timeout() {
  return (
    <label className="field">
      One-time timeout (seconds)
      <input name="timeoutSeconds" type="number" placeholder="Default" min={30} max={7200} />
    </label>
  );
}
export function timeoutData(form: HTMLFormElement) {
  const value = form.elements.namedItem('timeoutSeconds') as HTMLInputElement | null;
  return value?.value ? { timeoutSeconds: value.valueAsNumber } : {};
}
export function Changes({ commits = [], stats }: { commits?: Item[]; stats?: Item }) {
  return (
    <>
      {stats && (
        <p>
          {stats.filesChanged} files · +{stats.insertions} −{stats.deletions}
        </p>
      )}
      {commits.map((c) => (
        <p key={c.sha}>
          <Hash value={c.sha} /> {c.title} · {c.author}
        </p>
      ))}
    </>
  );
}
export const write = (o: Item) => ['deploy', 'rollback'].includes(o.operation);
export const active = (status: string) => ['ready', 'running', 'queued', 'cancelling', 'starting'].includes(status);
