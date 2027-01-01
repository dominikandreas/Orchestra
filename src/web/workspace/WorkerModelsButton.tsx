import { readWorkerDefault, saveWorkerDefault } from './worker-defaults';
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib';
import { ErrorNote, Field, Modal, Spinner } from '../ui';
import { workerPresets, type WorkerConnection, type WorkerSettings } from '../../shared/worker-models';

type AutoSettings = Extract<WorkerSettings, {mode:'auto'}>;
const defaultAuto: AutoSettings = { mode:'auto', preset:'balanced', pool:{kind:'all'} };
const roles = ['implementation', 'review'] as const;

type Props = { endpoint: string; userId?: string; projectId: string };

export function WorkerModelsButton(props: Props & { onOpen?: () => void; hidden?: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    {!props.hidden && <button type="button" className="btn btn-sm" aria-haspopup="dialog" onClick={() => { setOpen(true); props.onOpen?.(); }}>Worker models</button>}
    {open && createPortal(<WorkerModelsDialog key={props.endpoint} {...props} close={() => setOpen(false)} />, document.body)}
  </>;
}

function WorkerModelsDialog({endpoint,userId,projectId,close}:Props & {close:()=>void}) {
  const [catalog,setCatalog] = useState<WorkerConnection[] | null>(null);
  const [mode,setMode] = useState<WorkerSettings['mode']>('inherit');
  const [settings,setSettings] = useState(defaultAuto);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  useEffect(() => {
    let live = true;
    void api(endpoint).then((data: {newConversation?: boolean; settings: WorkerSettings; connections: WorkerConnection[]}) => {
      if (!live) return;
      setCatalog(data.connections);
      const initial = data.newConversation ? readWorkerDefault(userId, projectId) ?? data.settings : data.settings;
      setMode(initial.mode);
      if (initial.mode === 'auto') setSettings(initial);
    }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [endpoint, userId, projectId]);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const value: WorkerSettings = mode === 'auto' ? settings : {mode:'inherit'};
      await api(endpoint, 'PUT', value);
      if (userId && !saveWorkerDefault(userId, projectId, value)) {
        setError('Saved for this chat, but the device default could not be updated.');
      } else close();
    }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const ids = settings.pool.kind === 'subset' ? settings.pool.connectionIds : null;
  const options = (catalog ?? []).filter(c => ids === null || ids.includes(c.id)).flatMap(c =>
    c.models.map(m => ({ label:`${c.name || c.provider} · ${m.name || m.id}`, pair:{connectionId:c.id,model:m.id} })));
  const pinKey = (pair: {connectionId: string;model: string}) => JSON.stringify([pair.connectionId,pair.model]);
  return <Modal title="Worker models" onClose={() => { if (!busy) close(); }} footer={
    <button type="button" className="btn btn-primary" disabled={catalog === null || busy || (mode === 'auto' && ids?.length === 0)} onClick={() => void save()}>{busy ? <Spinner/> : 'Save worker settings'}</button>
  }>
    <p>These settings apply to new jobs and pipelines delegated from this chat. They don’t change the architect model above the chat or the policy of an existing run.</p>
    <p>Saving also sets the default for new chats in this project on this device. Save Inherit to clear it.</p>
    <ErrorNote>{error}</ErrorNote>
    {catalog === null ? (!error && <Spinner />) : <>
      <Field label="Routing mode"><select value={mode} disabled={busy} onChange={e=>setMode(e.target.value === 'auto' ? 'auto' : 'inherit')}>
        <option value="inherit">Inherit (current behavior)</option><option value="auto">Auto (route by role)</option>
      </select></Field>
      {mode === 'auto' && <fieldset disabled={busy}>
        <Field label="Preference" hint="Presets guide selection; they don’t guarantee price, speed, or quality.">
          <select value={settings.preset} onChange={e=>setSettings({...settings,preset:e.target.value as AutoSettings['preset']})}>
            {Object.entries(workerPresets).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select>
        </Field>
        <Field label="Allowed connections" hint="Only connections available to the job’s project can be used."><select value={settings.pool.kind} onChange={e=>setSettings({...settings,pool:e.target.value === 'all' ? {kind:'all'} : {kind:'subset',connectionIds:[]}})}>
          <option value="all">All project-available connections</option><option value="subset">Only selected connections</option>
        </select></Field>
        {ids && [...new Set([...catalog.map(c=>c.id),...ids])].map(id=><Field key={id} inline label={catalog.find(c=>c.id===id)?.name || `Unavailable (${id})`}>
          <input type="checkbox" checked={ids.includes(id)} onChange={e=>setSettings({...settings,pool:{kind:'subset',connectionIds:e.target.checked ? [...ids,id] : ids.filter(value=>value!==id)}})} />
        </Field>)}
        {roles.map(role=>{
          const pin = settings.pins?.[role];
          const key = pin ? pinKey(pin) : '';
          return <Field key={role} label={role === 'implementation' ? 'Implementation model pin' : 'Review model pin'}>
            <select value={key} onChange={e=>{
              const pair = options.find(o=>pinKey(o.pair)===e.target.value)?.pair;
              setSettings({...settings,pins:{...settings.pins,[role]:pair}});
            }}>
              <option value="">No pin — select automatically</option>
              {pin && !options.some(o=>pinKey(o.pair)===key) && <option value={key}>Unavailable: {pin.connectionId} / {pin.model}</option>}
              {options.map(o=><option key={pinKey(o.pair)} value={pinKey(o.pair)}>{o.label}</option>)}
            </select>
          </Field>;
        })}
        <small>A pin is required for its role once set. If it becomes unavailable, that job pauses rather than using another model.</small>
      </fieldset>}
    </>}
  </Modal>;
}
