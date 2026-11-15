import { get,canProject,canOperate } from './store.js';

/** Reload account and project membership on every access, including inside write locks. */
export function projectAccess(userId:string,projectId:string,write=false){
 const user=get('users',userId),project=get('projects',projectId);
 if(!user||user.disabled||!project||!(write?canOperate(user,projectId):canProject(user,projectId)))throw Error('Project access denied');
 return {user,project};
}
