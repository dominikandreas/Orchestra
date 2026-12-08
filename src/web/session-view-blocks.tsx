import React,{useState,useEffect,useRef} from 'react';
import { AlertCircle, Brain, Check, ChevronDown, Terminal } from 'lucide-react';
import { cx } from './lib';
import { Spinner } from './ui';
import { isSubagent, SubagentCard, formatToolData } from './subagent';
function ThinkingBlockBase({
 text,
 isLive=false,
 defaultOpen
}:{
 text:string,
 isLive?:boolean,
 defaultOpen?:boolean
}){
 const [userOpen,setUserOpen]=useState<boolean|null>(null);
 const scrollRef=useRef<HTMLDivElement>(null);
 const isAtBottomRef=useRef<boolean>(true);
 const isOpen = userOpen !== null ? userOpen : (defaultOpen !== undefined ? defaultOpen : isLive);

 const handleScroll = () => {
  if (!scrollRef.current) return;
  const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
  isAtBottomRef.current = scrollHeight - scrollTop - clientHeight <= 30;
 };

 const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
  if (e.deltaY < 0) {
   isAtBottomRef.current = false;
  }
 };

 useEffect(()=>{
  if(isLive && isOpen && scrollRef.current && isAtBottomRef.current){
   scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }
 },[text,isLive,isOpen]);

 return (
  <details
   className={cx('trace-thinking',isLive&&'trace-thinking-live')}
   open={isOpen}
   onToggle={e=>{
    const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
    setUserOpen(nextOpen);
    if(nextOpen){
     isAtBottomRef.current = true;
     if(scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
   }}
  >
   <summary>
    <Brain size={13} className={isLive?'pulse-icon tone-warn-text':''}/>
    <span className="trace-thinking-title">{isLive?'Reasoning…':'Reasoning'}</span>
    <span className="trace-meta">
     {isLive&&<span className="live-dot-mini" title="Streaming reasoning deltas"/>}
     {text.length.toLocaleString()} chars
    </span>
   </summary>
   <div className="trace-thinking-body" ref={scrollRef} onScroll={handleScroll} onWheel={handleWheel}>
    <div className="trace-thinking-stream">
     {text}
     {isLive&&<span className="streaming-cursor"/>}
    </div>
   </div>
  </details>
 );
}

function DiffBlockBase({diff}:{diff?:string}){
 if(!diff||!diff.trim())return <div className="diff-empty">No diff changes between these revisions.</div>;
 const lines=diff.split('\n');
 return (
  <pre className="diff-code">
   {lines.map((line,i)=>{
    const cls=
     line.startsWith('+++')||line.startsWith('---')||line.startsWith('diff --git')?'diff-meta':
     line.startsWith('@@')?'diff-hunk':
     line.startsWith('+')?'diff-add':
     line.startsWith('-')?'diff-del':'';
    return <div key={i} className={cls}>{line||' '}</div>;
   })}
  </pre>
 );
}

function SessionToolItemBase({tool,isRunning}:{tool:any,isRunning:boolean}){
 if(isSubagent(tool.name,tool.args)){
  return (
   <SubagentCard
    tool={tool}
    isRunning={!tool.result&&isRunning}
    formatToolData={formatToolData}
   />
  );
 }
 const summaryArg=tool.args?.command||tool.args?.cmd||tool.args?.Path||tool.args?.path||tool.args?.name||'';
 return (
  <details className="trace-tool" open={!tool.result&&isRunning}>
   <summary>
    {tool.result!==undefined?(
     tool.isError?<AlertCircle size={13} className="tone-bad-text"/>:<Check size={13} className="tone-ok-text"/>
    ):(
     <Spinner size={13}/>
    )}
    <span className="trace-tool-name">{tool.name}</span>
    {summaryArg&&<code className="trace-tool-arg">{String(summaryArg).slice(0,95)}</code>}
    {tool.durationMs?<span className="trace-meta">{(tool.durationMs/1000).toFixed(1)}s</span>:null}
   </summary>
   <div className="trace-tool-body">
    {tool.args&&Object.keys(tool.args).length>0&&(
     <div>
      <div className="trace-section-label">Input</div>
      <pre>{formatToolData(tool.args)}</pre>
     </div>
    )}
    {tool.partialUpdate&&!tool.result&&(
     <div>
      <div className="trace-section-label">Live output</div>
      <pre>{formatToolData(tool.partialUpdate)}</pre>
     </div>
    )}
    {tool.result!==undefined&&(
     <div>
      <div className={cx('trace-section-label',tool.isError&&'tone-bad-text')}>{tool.isError?'Error':'Output'}</div>
      <pre>{formatToolData(tool.result)}</pre>
     </div>
    )}
   </div>
  </details>
 );
}

function SessionToolListBase({tools,isRunning}:{tools:any[],isRunning:boolean}){
 const items=tools.map((tool,idx)=>(
  <SessionToolItem key={tool.toolCallId||idx} tool={tool} isRunning={isRunning}/>
 ));
 if(tools.length<=2){
  return (
   <div className="trace-tools-list" style={{display:'flex',flexDirection:'column',gap:6,margin:'6px 0'}}>
    {items}
   </div>
  );
 }
 return (
  <details className="assistant-tools-disclosure" open={isRunning?true:undefined}>
   <summary className="assistant-tools-summary">
    <Terminal size={12}/>
    <span>Used {tools.length} tools ({tools.map(t=>t.name).filter((v,i,a)=>a.indexOf(v)===i).join(', ')})</span>
    <ChevronDown size={11} className="disclosure-chevron"/>
   </summary>
   <div className="assistant-tools-list">
    {items}
   </div>
  </details>
 );
}

// Memoized wrappers: these render inside hot lists that re-render on every SSE
// state update; props are primitives/strings, so shallow compare skips unchanged
// subtrees. Internal state (ThinkingBlock open/scroll) is unaffected by memo.
export const ThinkingBlock = React.memo(ThinkingBlockBase);
export const DiffBlock = React.memo(DiffBlockBase);
const SessionToolItem = React.memo(SessionToolItemBase);
export const SessionToolList = React.memo(SessionToolListBase);
