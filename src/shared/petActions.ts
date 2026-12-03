import type { PetMotionPart } from './petMotion';

export const PET_ACTIONS = {
  wave: '挥手', salute: '敬礼', walk: '踏步', pounce: '扑跃', wag: '摇尾',
  flutter: '振翅', sway: '摇曳', bloom: '舒展叶片', stretch: '伸懒腰', perk: '竖耳倾听', look: '俏皮眨眼', transform: '变身'
} as const;
export type PetActionId = keyof typeof PET_ACTIONS;
const actionIds = Object.keys(PET_ACTIONS) as PetActionId[];
const requestedActions: Record<PetActionId, RegExp> = {
  transform: /变身|魔法少女|美少女战士|\btransform(?:ation)?\b|magical girl|sailor moon/i,
  wave: /挥手|招手|\bwave(?:s|d|ing)?\b/i, salute: /敬礼|salute/i,
  walk: /踏步|走路|行走|\bwalk(?:ing|s)?\b/i, pounce: /扑跃|扑跳|pounc/i,
  wag: /摇尾|摆尾|wag.{0,12}tail/i, flutter: /展翅|振翅|扇翅|flap.{0,12}wing|flutter/i,
  sway: /摇曳|摆动叶|\bsway(?:ing|s)?\b/i, bloom: /舒展叶|开花|\bbloom(?:ing|s)?\b/i,
  stretch: /伸懒腰|\bstretch(?:ing|es)?\b/i, perk: /竖耳|耳朵动|perk.{0,12}ear/i,
  look: /眨眼|眨眨眼|wink|blink/i
};

export function parsePetActions(raw: unknown): PetActionId[] {
  return Array.isArray(raw) ? [...new Set(raw.filter((id): id is PetActionId => actionIds.includes(id)))].slice(0, 4) : [];
}

export function choosePetActions(raw: unknown, description: string, parts: PetMotionPart[]) {
  const kinds = new Set(parts.map((part) => part.kind));
  if (!kinds.size) return [];
  const plant = kinds.has('leaf') && !kinds.has('leg') && !kinds.has('arm');
  const supports = (action: PetActionId): boolean => {
    switch (action) {
      case 'wave': case 'salute': return kinds.has('arm');
      case 'walk': case 'pounce': return kinds.has('leg');
      case 'wag': return kinds.has('tail');
      case 'flutter': return kinds.has('wing');
      case 'sway': case 'bloom': return kinds.has('leaf');
      case 'transform': return !plant;
      case 'stretch': return !plant && (kinds.has('arm') || kinds.has('leg'));
      case 'perk': return kinds.has('ear');
      case 'look': return kinds.has('eye');
    }
  };
  const defaults: PetActionId[] = plant ? ['sway', 'bloom'] : kinds.has('tail')
    ? ['wag', 'pounce', 'stretch', 'perk', 'look'] : ['wave', 'walk', 'flutter', 'perk', 'look'];
  const explicit = (Object.keys(requestedActions) as PetActionId[]).filter((action) => requestedActions[action].test(description));
  const chosen = [...explicit, ...parsePetActions(raw), ...defaults];
  return [...new Set(chosen.filter(supports))].slice(0, 3);
}

export function describedPetParts(description: string): PetMotionPart['kind'][] {
  const wanted: Partial<Record<PetMotionPart['kind'], RegExp>> = {
    eye: /眼睛|眨眼|睁眼|\beyes?\b|blink/i, tail: /尾巴|摇尾|猫尾|摆尾|\btail\b/i,
    arm: /前爪|手臂|挥手|敬礼|\barms?\b|front paws?/i,
    leg: /腿部|后爪|行走|踏步|\blegs?\b|hind paws?/i,
    wing: /翅膀|展翅|振翅|\bwings?\b/i, leaf: /叶片|舒展叶|\bleaves\b|\bleaf\b/i,
    ear: /竖耳|耳朵会动|ears?.{0,8}(?:perk|twitch)/i
  };
  const positive = description.split(/[，。；,.!！;]+/).filter((phrase) =>
    !/无尾|不要|没有|不露出|不显示|\b(?:no|without|hide|hidden)\b/i.test(phrase)).join(' ');
  return (Object.entries(wanted) as [PetMotionPart['kind'], RegExp][])
    .filter(([, pattern]) => pattern.test(positive)).map(([kind]) => kind);
}

export function actionFrame(action: PetActionId, seconds: number) {
  const duration = action === 'transform' ? 2.5 : action === 'bloom' ? 2.1 : 1.55;
  const t = Math.max(0, Math.min(1, seconds / duration));
  const arc = Math.sin(t * Math.PI);
  const beat = Math.sin(t * 4 * Math.PI) * arc;
  const result = { duration, lift: 0, angle: 0, scaleY: 1, glow: 0, blink: 0,
    parts: {} as Partial<Record<PetMotionPart['kind'], number>> };
  switch (action) {
    case 'transform': {
      const rise = Math.max(0, Math.sin(Math.PI * (t - 0.12) / 0.88));
      result.lift = 12 * rise;
      result.angle = 0.16 * Math.sin(t * 2 * Math.PI);
      result.glow = (t > 0.13 ? rise : 0) * 0.85;
      result.scaleY = 1 - 0.035 * Math.sin(Math.PI * Math.min(1, t / 0.3)) + 0.025 * rise;
      result.parts = { arm: -0.9 * rise, leg: 0.3 * rise };
      break;
    }
    case 'wave': result.parts = { arm: -0.55 * arc - beat * 0.53 }; break;
    case 'salute': result.parts = { arm: -0.92 * arc }; break;
    case 'walk': result.parts = { arm: beat * 0.7, leg: beat * -0.9 }; result.lift = 3 * Math.abs(beat); break;
    case 'wag': result.parts = { tail: beat * 0.8 }; break;
    case 'sway': result.parts = { leaf: beat * 0.5 }; break;
    case 'bloom': result.parts = { leaf: -0.82 * arc }; break;
    case 'flutter': result.parts = { wing: beat * 0.85 }; result.lift = 6 * arc; break;
    case 'pounce': result.parts = { arm: -0.75 * arc, leg: 0.8 * arc }; result.lift = 14 * arc; break;
    case 'stretch': result.parts = { arm: -0.8 * arc, leg: 0.25 * arc }; result.scaleY = 1 + 0.05 * arc; break;
    case 'perk': result.parts = { ear: 0.45 * beat + 0.23 * arc }; result.angle = -0.06 * arc; break;
    case 'look':
      result.angle = 0.11 * Math.sin(t * 2 * Math.PI) * arc;
      result.blink = Math.max(0, 0.14 - Math.abs(seconds - 0.72));
      break;
  }
  return result;
}
