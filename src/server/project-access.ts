import { httpError } from './http-error.js';
import { get,canProject,canOperate } from './store.js';

/** Reload account and project membership on every access, including inside write locks. */
export function projectAccess(userId:string,projectId:string,write=false){
 const user=get('users',userId),project=get('projects',projectId);
 if(!project)throw httpError(404,'Project not found');
 if(!user||user.disabled||!(write?canOperate(user,projectId):canProject(user,projectId)))throw httpError(403,'Project access denied');
 return {user,project};
}
