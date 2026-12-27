import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createJsdomEnv } from './helpers/jsdom-react.js';
import { quickStartConversation } from '../src/web/activity.js';
import { postWithWorkerDefault, readWorkerDefault, saveWorkerDefault } from '../src/web/workspace/worker-defaults.js';
import type { WorkerSettings } from '../src/shared/worker-models.js';

const settings: WorkerSettings = {
  mode: 'auto', preset: 'economical', pool: { kind: 'subset', connectionIds: ['a', 'b'] },
  pins: { implementation: {connectionId: 'a', model: 'one'}, review: {connectionId: 'b', model: 'two'} }
};

test('worker defaults round trip by user/project; strict schema, reset and blocked storage', () => {
  const env = createJsdomEnv({url: 'http://localhost'});
  try {
    assert.ok(saveWorkerDefault('u.p', 'q', settings));
    const key = localStorage.key(0)!;
    assert.match(key, /workerModels\.v1\./);
    assert.deepEqual(readWorkerDefault('u.p', 'q'), settings);
    for (const [user, project] of [['u','p.q'], ['u.p','p'], ['other','q'], ['', 'q']]) {
      assert.equal(readWorkerDefault(user, project), undefined);
    }
    assert.ok(saveWorkerDefault('u.p', 'q', {mode: 'inherit'}));
    assert.equal(localStorage.getItem(key), null);
    localStorage.setItem(key.replace('.v1.', '.v2.'), JSON.stringify(settings));
    assert.equal(readWorkerDefault('u.p', 'q'), undefined);
    for (const raw of ['{', 'null', JSON.stringify({...settings, token: 'bad'}),
      JSON.stringify({...settings, pool: {kind:'subset', connectionIds:[]}}),
      JSON.stringify({...settings, pool: {kind:'subset', connectionIds:['a','a']}})]) {
      localStorage.setItem(key, raw);
      assert.equal(readWorkerDefault('u.p', 'q'), undefined);
    }
    const blocked = () => { throw Error('blocked'); };
    Object.assign(env.dom.window.Storage.prototype, {getItem: blocked, setItem: blocked, removeItem: blocked});
    assert.equal(readWorkerDefault('u.p', 'q'), undefined);
    assert.equal(saveWorkerDefault('u.p', 'q', settings), false);
    assert.equal(saveWorkerDefault('u.p', 'q', {mode:'inherit'}), false);
  } finally { env.close(); }
});

test('quick start sends the full default before the first message; stale restrictions need confirmation', async () => {
  const env = createJsdomEnv({url: 'http://localhost'});
  try {
    saveWorkerDefault('u', 'p', settings);
    const posts: unknown[] = [];
    await quickStartConversation({userId:'u', projectId:'p', prompt:'start', api: async (path, method, data) => {
      if (method === 'POST') { posts.push([path, data.workerModels]); return {id:'chat'}; }
      return path.endsWith('/connections') ? [{id:'a'}] : {models:[{id:'one'}]};
    }});
    assert.deepEqual(posts, [['/workspace/projects/p/sessions', settings], ['/workspace/sessions/chat/messages', undefined]]);
    const attempts: unknown[] = [];
    const create = () => postWithWorkerDefault('u','p', async defaults => {
      attempts.push(defaults);
      if (defaults.workerModels) throw Object.assign(Error('Saved worker defaults are unavailable.'), {status:400});
    });
    window.confirm = () => false;
    await assert.rejects(create);
    assert.deepEqual(readWorkerDefault('u','p'), settings);
    window.confirm = () => true;
    await assert.rejects(() => postWithWorkerDefault('u','p', async () => { throw Error('network'); }));
    await create();
    assert.deepEqual(attempts, [{workerModels: settings}, {workerModels: settings}, {}]);
    assert.equal(readWorkerDefault('u','p'), undefined);
  } finally { env.close(); }
});
