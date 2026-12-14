// Keep the existing private-message codes so both ends can read earlier wishes.
export const wishes = [
  { kind:'hug', text:'🫂 给你一个抱抱', name:'送一个抱抱', label:'抱抱', alt:'橘猫和白猫互相抱紧，尾巴轻轻摇晃' },
  { kind:'kiss', text:'😘 亲亲你', name:'亲亲你', label:'亲亲', alt:'橘猫轻轻亲了一下白猫的脸颊' },
  { kind:'letter', text:'💌 想你了', name:'想你了', label:'想你了', alt:'两只小猫从一封心形封口的信里探出头' },
  { kind:'shy', text:'😳 害羞啦', name:'害羞啦', label:'害羞啦', alt:'橘猫捧来一朵小花，白猫害羞地捂住脸' },
] as const;
export type Wish = typeof wishes[number];

export function wishFor(body: string | null, policy?: string, origin = 'human') {
  if (!body || policy !== 'human-only' || origin !== 'human') return;
  return wishes.find(w => w.text === body);
}
