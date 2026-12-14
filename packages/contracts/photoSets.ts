export const SET_LIMIT=24, SET_PHOTO_LIMIT=120, SET_NAME_LIMIT=32;
export type PhotoSet={id:string;name:string;photoIds:string[];coverId:string|null};
export type PhotoSets={revision:number;items:PhotoSet[]};
export type SetChange={revision:number}&({action:'create'|'update';item:PhotoSet}|{action:'remove';id:string});

const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const version=(n:number)=>Number.isSafeInteger(n)&&n>=0;
export function validPhotoSet(value:unknown):value is PhotoSet{
  if(!value||typeof value!=='object'||Object.keys(value).length!==4)return false;
  const {id,name,photoIds,coverId}=value as PhotoSet;
  return uuid(id)&&typeof name==='string'&&name.length>0&&name===name.trim()&&name.length<=SET_NAME_LIMIT&&
    !/[\x00-\x1f\ud800-\udfff]/u.test(name)&&Array.isArray(photoIds)&&photoIds.length<=SET_PHOTO_LIMIT&&
    photoIds.every(uuid)&&new Set(photoIds).size===photoIds.length&&
    (!photoIds.length?coverId===null:uuid(coverId)&&photoIds.includes(coverId));
}
export function validPhotoSets(value:unknown):value is PhotoSets{
  if(!value||typeof value!=='object'||Object.keys(value).length!==2)return false;
  const {revision,items}=value as PhotoSets;
  return version(revision)&&Array.isArray(items)&&items.length<=SET_LIMIT&&(!items.length||revision>0)&&
    items.every(validPhotoSet)&&new Set(items.map(item=>item.id)).size===items.length&&
    new Set(items.map(item=>item.name)).size===items.length;
}
export function validSetChange(value:unknown):value is SetChange{
  if(!value||typeof value!=='object'||Object.keys(value).length!==3)return false;
  const change=value as SetChange;
  if(!version(change.revision))return false;
  return change.action==='remove'?uuid(change.id):
    (change.action==='create'||change.action==='update')&&validPhotoSet(change.item);
}
export function appliedChange(state:PhotoSets,change:SetChange){
  if(state.revision!==change.revision+1)return false;
  if(change.action==='remove')return !state.items.some(item=>item.id===change.id);
  const saved=state.items.find(item=>item.id===change.item.id);
  return saved?.name===change.item.name&&saved.coverId===change.item.coverId&&
    JSON.stringify(saved.photoIds)===JSON.stringify(change.item.photoIds);
}
