import React from 'react';
import { useState, useEffect } from 'react';
import { GitBranch, RotateCw } from 'lucide-react';
import { api, type Item } from '../lib';
import { ErrorNote, Field, useSubmit } from '../ui';

export function WelcomeScreen({onLogin}:{onLogin:(u:Item)=>void}){
 const [secret]=useState(()=>location.hash.slice(1));
 const [tokenVal,setTokenVal]=useState('');
 const [name,setName]=useState('');
 const {busy,error,submit}=useSubmit();

 useEffect(()=>{
  if(secret)history.replaceState(null,'',location.pathname);
 },[secret]);

 return (
  <div className="auth-screen">
   <form
    className="card padded auth-card stack-md"
    onSubmit={e=>{
     e.preventDefault();
     void submit(async()=>{
      const res=await api('/redeem','POST',{token:secret||tokenVal.trim(),name:name.trim()});
      localStorage.setItem('relay.device',res.token);
      onLogin(res.user);
     });
    }}
   >
    <div className="auth-brand">
     <span className="brand-mark"><GitBranch size={18}/></span>
     <div>
      <h1>Orchestra</h1>
      <p className="muted">Sign in with a device invitation token.</p>
     </div>
    </div>
    <ErrorNote>{error}</ErrorNote>
    {!secret&&(
     <Field label="Invitation token">
      <input required value={tokenVal} onChange={e=>setTokenVal(e.target.value)} placeholder="Paste invitation token…"/>
     </Field>
    )}
    <Field label="Display name">
     <input required value={name} onChange={e=>setName(e.target.value)} placeholder="Your name"/>
    </Field>
    <button type="submit" className="btn btn-primary" disabled={busy}>
     {busy&&<RotateCw size={13} className="spin"/>}
     <span>Continue</span>
    </button>
   </form>
  </div>
 );
}
