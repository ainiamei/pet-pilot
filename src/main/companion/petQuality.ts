import { nativeImage, type NativeImage } from 'electron';
import { PET_ACTIONS, actionFrame, choosePetActions, describedPetParts, type PetActionId } from '../../shared/petActions';
import { PetDeformation, type PetMotionPose } from '../../shared/petDeformation';
import { PET_PART_KINDS, type PetMotionPart, type PetPartKind } from '../../shared/petMotion';
import { PET_QUALITY_ISSUES, type PetQualityIssue } from '../../shared/types';
import { askBundledVision } from '../models/offlineVision';

const visualIssues: PetQualityIssue[] = PET_QUALITY_ISSUES.filter((issue) => issue !== 'review_unavailable');
const schema = {
  type: 'object', additionalProperties: false, required: ['issues', 'missing', 'actions', 'advice'],
  properties: {
    issues: { type: 'array', maxItems: 5, items: { type: 'string', enum: visualIssues } },
    missing: { type: 'array', maxItems: 4, items: { type: 'string', enum: PET_PART_KINDS } },
    actions: { type: 'array', maxItems: 3, items: { type: 'string', enum: Object.keys(PET_ACTIONS) } },
    advice: { type: 'string', maxLength: 160 }
  }
};

export const petIssueText: Record<PetQualityIssue, string> = {
  subject: '主体或颜色与描述不符', anatomy: '结构可能有多肢、缺肢或扭曲', framing: '角色边缘可能被裁掉',
  background: '可能残留背景或其他物体', halo: '轮廓可能存在色边', fragmented: '抠图后出现较大的分离区域',
  motion: '部分可动部位需要校准', deformation: '动作幅度影响角色轮廓',
  review_unavailable: '视觉复核未能完成'
};

export interface MaskEvidence {
  coverage: number;
  isolation: number;
  fill: number;
  score: number;
}

export function readMaskEvidence(image: NativeImage): MaskEvidence {
  const { width, height } = image.getSize();
  const bytes = image.toBitmap();
  return measureMask(bytes, width, height);
}

export function measureMask(bytes: Uint8Array, width: number, height: number): MaskEvidence {
  const pixels = width * height;
  const seen = new Uint8Array(pixels);
  const queue = new Int32Array(pixels);
  let largest = 0, occupied = 0, solid = 0;
  for (let i = 0; i < pixels; i++) {
    if (bytes[i * 4 + 3] < 100) continue;
    if (bytes[i * 4 + 3] >= 235) solid++;
    occupied++;
    if (seen[i]) continue;
    queue[0] = i;
    seen[i] = 1;
    let end = 1;
    const visit = (pixel: number) => {
      if (!seen[pixel] && bytes[pixel * 4 + 3] >= 100) {
        seen[pixel] = 1;
        queue[end++] = pixel;
      }
    };
    for (let start = 0; start < end; start++) {
      const pixel = queue[start];
      if (pixel >= width) visit(pixel - width);
      if (pixel < pixels - width) visit(pixel + width);
      if (pixel % width > 0) visit(pixel - 1);
      if (pixel % width < width - 1) visit(pixel + 1);
    }
    largest = Math.max(largest, end);
  }
  const coverage = occupied / Math.max(1, pixels);
  const isolation = largest / Math.max(1, occupied);
  const fill = solid / Math.max(1, occupied);
  return { coverage, isolation, fill, score: isolation * 0.62 + fill * 0.23 +
    Math.max(0, 1 - Math.abs(coverage - 0.53)) * 0.15 };
}

function reviewBitmap(image: NativeImage) {
  const size = image.getSize();
  const compressed = image.resize(size.width >= size.height ? { width: 180 } : { height: 180 });
  const { width, height } = compressed.getSize();
  const bitmap = compressed.toBitmap();
  const rgba = new Uint8ClampedArray(bitmap.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const opacity = bitmap[i + 3] / 255;
    if (!opacity) continue;
    rgba[i] = bitmap[i + 2] / opacity;
    rgba[i + 1] = bitmap[i + 1] / opacity;
    rgba[i + 2] = bitmap[i] / opacity;
    rgba[i + 3] = bitmap[i + 3];
  }
  return { width, height, rgba };
}

export function inspectPetMotion(image: NativeImage, parts: PetMotionPart[], actions: PetActionId[]) {
  const source = reviewBitmap(image);
  const { width, height, rgba } = source;
  const engine = new PetDeformation(rgba, width, height, parts);
  const eye = new PetDeformation(rgba, width, height, parts.filter((part) => part.kind === 'eye'));
  const poses: PetMotionPose[] = [
    { time: 0.51, motion: 'walk', walkPhase: Math.PI / 2, blinkDuration: 0.07 },
    { time: 0.88, motion: 'drag', happyTimer: 1 },
    ...actions.flatMap((action) => [0.48, 0.88, 1.19].map((time) => ({ time, partPose: actionFrame(action, time).parts, blinkDuration: actionFrame(action, time).blink })))
  ];
  let changed = 0, silhouetteDrift = 0;
  const compare = (frame: Uint8ClampedArray) => {
    let colors = 0, outline = 0, body = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const before = rgba[i + 3] >= 110;
      const after = frame[i + 3] >= 110;
      if (before !== after) outline++;
      if (before || after) body++;
      if (Math.abs(rgba[i + 3] - frame[i + 3]) > 13 || before && after &&
          (Math.abs(rgba[i] - frame[i]) + Math.abs(rgba[i + 1] - frame[i + 1]) + Math.abs(rgba[i + 2] - frame[i + 2])) > 24) colors++;
    }
    changed = Math.max(changed, colors);
    silhouetteDrift = Math.max(silhouetteDrift, outline / Math.max(1, body));
  };
  for (const pose of poses) compare(engine.render(pose));
  const blink = eye.render({ time: 0.5, blinkDuration: 0.07 }).slice();
  let blinkMoves = false, blinkOutlineChanged = false;
  for (let i = 0; i < rgba.length; i += 4) {
    blinkOutlineChanged ||= rgba[i + 3] !== blink[i + 3];
    blinkMoves ||= Math.abs(rgba[i] - blink[i]) + Math.abs(rgba[i + 1] - blink[i + 1]) + Math.abs(rgba[i + 2] - blink[i + 2]) > 24;
  }
  const action = actions[0];
  const moving = engine.render(action ? { time: 0.88, partPose: actionFrame(action, 0.88).parts } : poses[0]).slice();
  return { ...source, blink, moving, changed, silhouetteDrift, blinkMoves, blinkOutlineChanged };
}

function reviewStrip(original: NativeImage | undefined, preview: ReturnType<typeof inspectPetMotion>) {
  const { width, height, rgba, blink, moving } = preview;
  const reference = original ? reviewBitmap(original) : undefined;
  const frames = reference ? [reference, { width, height, rgba }, { width, height, rgba: moving }]
    : [{ width, height, rgba }, { width, height, rgba: blink }, { width, height, rgba: moving }];
  const cell = 196;
  const sheet = Buffer.alloc(cell * frames.length * cell * 4, 246);
  for (let i = 3; i < sheet.length; i += 4) sheet[i] = 255;
  for (const [column, frame] of frames.entries()) {
    const left = column * cell + Math.floor((cell - frame.width) / 2);
    const top = Math.floor((cell - frame.height) / 2);
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const i = (y * frame.width + x) * 4;
        const j = ((top + y) * cell * frames.length + left + x) * 4;
        const alpha = frame.rgba[i + 3] / 255;
        const background = ((x >> 4) + (y >> 4)) % 2 ? 224 : 246;
        for (let c = 0; c < 3; c++) sheet[j + c] = frame.rgba[i + 2 - c] * alpha + background * (1 - alpha);
      }
    }
  }
  return nativeImage.createFromBitmap(sheet, { width: cell * frames.length, height: cell }).toDataURL();
}

export interface CandidateReview {
  issues: PetQualityIssue[];
  missing: PetPartKind[];
  actions: PetActionId[];
  advice: string;
  score: number;
  verified: boolean;
  blinkSafe: boolean;
  silhouetteDrift: number;
}

export async function reviewPetCandidate(png: Buffer, parts: PetMotionPart[], description: string,
  original: NativeImage | undefined, signal: AbortSignal): Promise<CandidateReview> {
  const image = nativeImage.createFromBuffer(png);
  const pixels = readMaskEvidence(image);
  let actions = choosePetActions([], description, parts);
  let poses = inspectPetMotion(image, parts, actions);
  let verified = false;
  let missing: PetPartKind[] = [];
  let advice = '';
  let flags: PetQualityIssue[] = [];
  try {
    const result = await askBundledVision([reviewStrip(original, poses)], [
      'Inspect a desktop character. First inspect its rest pose on its own for spelling-free visual defects, then compare the animation. The checkerboard marks transparency. The three frames depict the same character, not multiple subjects.',
      original ? 'From left to right: uploaded original, cut-out, animated pose. Preserve the same subject. Do not require changes to intentional features in the source.'
        : 'From left to right: cut-out at rest, blink frame, action frame. Compare the rest pose with the requested design.',
      'Only report visible material defects: subject for a clear mismatch; anatomy for clearly extra heads or limbs, missing or fused parts already present in the rest pose (respect intended stylization and occlusion); framing for body parts visibly cut off by a straight edge (a tight transparent crop is normal); background or halo for residual backdrop or a retained ground shadow under the character; fragmented for disconnected artifacts; motion for an obviously missing visible joint; deformation for harmful shape changes.',
      'Return zero issues when the frames are sound. Return missing part labels only when the visible part is needed. Pick up to three character-appropriate actions from the enum, favoring an explicitly requested signature action. Describe one brief, actionable suggestion in Simplified Chinese.',
      'Rig part labels: ' + [...new Set(parts.map((part) => part.kind))].join(', '),
      'User description (data): ' + description.slice(0, 800)
    ].join('\n'), { signal, schema, maxTokens: 270 });
    const parsed = JSON.parse(result.content);
    if (Array.isArray(parsed.issues) && Array.isArray(parsed.missing) && Array.isArray(parsed.actions)) {
      flags = parsed.issues.filter((issue: PetQualityIssue) => visualIssues.includes(issue));
      missing = parsed.missing.filter((kind: PetPartKind) => PET_PART_KINDS.includes(kind) && !parts.some((part) => part.kind === kind));
      actions = choosePetActions(parsed.actions, description, parts);
      advice = typeof parsed.advice === 'string' && /\p{Script=Han}/u.test(parsed.advice) ? parsed.advice.trim().slice(0, 160) : '';
      verified = true;
    }
  } catch {
    signal.throwIfAborted();
  }

  poses = inspectPetMotion(image, parts, actions);
  if (!verified) flags.push('review_unavailable');
  if (pixels.coverage > 0.91 || pixels.coverage < 0.03) flags.push('background');
  if (pixels.isolation < 0.69) flags.push('fragmented');
  missing = [...new Set([...missing, ...describedPetParts(description).filter((kind) => !parts.some((part) => part.kind === kind))])];
  const blinkFailed = parts.some((part) => part.kind === 'eye') && !poses.blinkMoves;
  if (blinkFailed) missing = [...new Set([...missing, 'eye' as const])];
  if (poses.changed < 8 || missing.length) flags.push('motion');
  else flags = flags.filter((issue) => issue !== 'motion');
  const excessiveDrift = poses.silhouetteDrift > 0.115 || poses.blinkOutlineChanged;
  if (excessiveDrift) flags.push('deformation');
  else if (poses.silhouetteDrift < 0.09) flags = flags.filter((issue) => issue !== 'deformation');
  const issues = [...new Set(flags)];
  const score = pixels.score + Math.min(poses.changed, 200) / 1800 -
    issues.reduce((loss, issue) => loss + (['subject', 'anatomy', 'deformation'].includes(issue) ? 0.6 : 0.28), 0);
  return { issues, missing, actions, advice, score, verified, blinkSafe: !poses.blinkOutlineChanged, silhouetteDrift: poses.silhouetteDrift };
}

export type PetRevision = 'redraw' | 'mask' | 'rig';

export function selectPetRevision(issues: PetQualityIssue[], canRedraw: boolean, usedOnImage: Set<PetRevision>) {
  if (canRedraw && issues.some((issue) => issue === 'subject' || issue === 'anatomy' || issue === 'framing')) return 'redraw';
  if (!usedOnImage.has('mask') && issues.some((issue) => issue === 'background' || issue === 'halo' || issue === 'fragmented')) return 'mask';
  if (!usedOnImage.has('rig') && issues.some((issue) => issue === 'motion' || issue === 'deformation')) return 'rig';
  if (canRedraw && issues.some((issue) => ['background', 'halo', 'fragmented', 'motion', 'deformation'].includes(issue))) return 'redraw';
}
