import * as fs from 'node:fs';
import * as path from 'node:path';

export function assertTaskPath(workspace: string, candidate: string) {
  const lexicalRoot = path.resolve(workspace);
  const root = fs.realpathSync(workspace);
  const boundary = (target: string) => {
    const relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('隔离任务只可处理本次任务目录中的文件。');
    }
  };
  const lexicalTarget = path.resolve(lexicalRoot, candidate);
  // The chooser may return /var/... while the guarded output directory was
  // resolved to /private/var/... . Both spellings must pass the same boundary.
  const base = lexicalTarget === root || lexicalTarget.startsWith(root + path.sep) ? root : lexicalRoot;
  const lexicalRelative = path.relative(base, lexicalTarget);
  let current = path.resolve(root, lexicalRelative);
  if (path.isAbsolute(lexicalRelative)) throw new Error('隔离任务只可处理本次任务目录中的文件。');
  boundary(current);
  while (!fs.existsSync(current)) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error('隔离任务路径不能使用悬空符号链接。');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    current = path.dirname(current);
  }
  boundary(fs.realpathSync(current));
}
