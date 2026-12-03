import { useEffect, useRef } from 'react';
import type { AppSkillDefinition } from '../../../shared/types';
import { WorkbenchIcon, type WorkbenchIconName } from '../WorkbenchIcon';

export const composerCommands = [
  { id: 'goal', title: '设置会话目标', hint: '记住这次会话要交付什么', icon: 'tasks', tail: ' ' },
  { id: 'skill', title: '使用技能', hint: '为下一条任务选择技能', icon: 'app_skills', tail: ' ' },
  { id: 'search', title: '联网搜索', hint: '搜索公开网页', icon: 'globe', tail: ' ' },
  { id: 'image', title: '本地文生图', hint: '输入画面描述，生成 PNG', icon: 'compose', tail: ' ' },
  { id: 'research', title: '深度研究', hint: '核验网页证据并生成研报', icon: 'globe', tail: ' ' },
  { id: 'compact', title: '压缩上下文', hint: '保留会话要点', icon: 'memory_cron', tail: '' },
  { id: 'brief', title: '打开晨间简报', hint: '读取 macOS 日历、提醒事项和备忘录', icon: 'sun', tail: '' },
  { id: 'new', title: '新建会话', hint: '开始一段独立会话', icon: 'compose', tail: '' }
] as const;

export type ComposerChoice = { id: string; title: string; hint: string; icon: WorkbenchIconName; insert: string; skill?: boolean };

export function commandChoices(prompt: string, skills: AppSkillDefinition[], macOS: boolean): ComposerChoice[] {
  const match = prompt.match(/^\/([a-z]*)$/i);
  if (match) return composerCommands.filter((item) => item.id.startsWith(match[1].toLowerCase()) && (item.id !== 'brief' || macOS))
    .map((item) => ({ ...item, icon: item.icon as WorkbenchIconName, insert: '/' + item.id + item.tail }));
  const skill = prompt.match(/^\/skill\s+([^\n]*)$/i);
  if (!skill) return [];
  const query = skill[1].trim().toLowerCase();
  return skills.filter((item) => item.id.toLowerCase().includes(query) || item.appName.toLowerCase().includes(query))
    .slice(0, 8).map((item) => ({ id: item.id, title: item.appName, hint: '添加到下一条任务', icon: 'app_skills' as WorkbenchIconName,
      insert: '', skill: true }));
}

export function ComposerCommands({ choices, selected, choose }: {
  choices: ComposerChoice[];
  selected: number;
  choose: (item: ComposerChoice) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  if (!choices.length) return null;
  return (
    <div ref={list} className="composer-commands" id="composer-commands" role="listbox" aria-label="聊天命令">
      {choices.map((item, index) => (
        <div key={item.id} id={`composer-command-${index}`} role="option" aria-selected={index === selected}
          className="composer-command" onMouseDown={(event) => event.preventDefault()} onClick={() => choose(item)}>
          <WorkbenchIcon name={item.icon} />
          <span><b>{item.title}</b><small>{item.hint}</small></span>
          {!item.skill && <code>/{item.id}</code>}
        </div>
      ))}
    </div>
  );
}
