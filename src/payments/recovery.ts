export type RecoverableAuthorization={status:string;resultCode:string|null;history:{note?:string}[]};
export function recoverInterruptedAuthorization(p:RecoverableAuthorization,onChange:()=>void):boolean {
  if(p.status!=="Processing"||p.history.at(-1)?.note!=="authorization in progress")return false;
  p.resultCode="manual_review";p.status="Failed";p.history.push({note:"interrupted authorization requires manual review"});onChange();return true;
}
