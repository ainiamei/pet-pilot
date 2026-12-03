import type { ControlledBrowserTab } from '../../../shared/types';

export interface ResearchSelection {
  reviewPlan: boolean;
  includeKnowledge: boolean;
  tabIds: string[];
}

export function ResearchOptionsPanel({ selection, tabs, onChange, plan, onPlan, onApprove, onCancel }: {
  selection: ResearchSelection;
  tabs: ControlledBrowserTab[];
  onChange: (value: ResearchSelection) => void;
  plan?: string;
  onPlan: (value: string) => void;
  onApprove: () => void;
  onCancel: () => void;
}) {
  return <details className="research-options" open={plan !== undefined || undefined}>
    <summary>研究范围与提纲</summary>
    <div className="research-option-row">
      <label><input type="checkbox" checked={selection.reviewPlan} onChange={(event) => onChange({
        ...selection, reviewPlan: event.target.checked })} /> 先确认公开检索提纲</label>
      <label><input type="checkbox" checked={selection.includeKnowledge} onChange={(event) => onChange({
        ...selection, includeKnowledge: event.target.checked })} /> 联合本地知识库</label>
    </div>
    {tabs.length > 0 && <fieldset>
      <legend>读取指定的已打开网页</legend>
      {tabs.map((tab) => <label key={tab.id}><input type="checkbox" checked={selection.tabIds.includes(tab.id)}
        disabled={tab.loading || (!selection.tabIds.includes(tab.id) && selection.tabIds.length >= 6)} onChange={(event) => onChange({
          ...selection, tabIds: event.target.checked ? [...selection.tabIds, tab.id] : selection.tabIds.filter((id) => id !== tab.id)
        })} /> {tab.title || new URL(tab.url).hostname}</label>)}
    </fieldset>}
    {(selection.includeKnowledge || selection.tabIds.length > 0) && <p className="settings-hint">所选资料会提供给当前配置的模型，用于提取研究证据。</p>}
    {plan !== undefined && <div className="research-plan">
      <label className="form-field">公开检索子问题（每行一条，最多六条）
        <textarea rows={5} value={plan} onChange={(event) => onPlan(event.target.value)} />
      </label>
      <button type="button" className="btn btn-ghost" onClick={onCancel}>取消</button>
      <button type="button" className="btn btn-primary" disabled={!plan.trim()} onClick={onApprove}>确认并开始研究</button>
    </div>}
  </details>;
}
