import type { PetMotionPart } from '../../shared/petMotion';
import { PetDeformation, type PetMotionPose } from '../../shared/petDeformation';

export class PetMotionPlayer {
  readonly canvas = document.createElement('canvas');
  private readonly context: CanvasRenderingContext2D;
  private readonly frame: ImageData;
  private readonly motion: PetDeformation;
  private lastTime = -1;

  constructor(image: HTMLImageElement, parts: PetMotionPart[]) {
    const scale = Math.min(1, 180 / Math.max(image.naturalWidth, image.naturalHeight));
    const width = this.canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = this.canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    this.context = this.canvas.getContext('2d', { willReadFrequently: true })!;
    this.context.drawImage(image, 0, 0, width, height);
    this.frame = this.context.getImageData(0, 0, width, height);
    this.motion = new PetDeformation(this.frame.data.slice(), width, height, parts);
  }

  render(pose: PetMotionPose) {
    const frameNumber = Math.floor(pose.time * 24);
    if (frameNumber !== this.lastTime) {
      this.lastTime = frameNumber;
      this.frame.data.set(this.motion.render(pose));
      this.context.putImageData(this.frame, 0, 0);
    }
    return this.canvas;
  }
}
