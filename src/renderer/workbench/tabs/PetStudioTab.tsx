import { useEffect, useRef, useState } from 'react';
import type { CustomPetDraft, CustomPetProgress, PetQualityIssue } from '../../../shared/types';
import PetMotionEditor from './PetMotionEditor';
import { PET_ACTIONS, parsePetActions } from '../../../shared/petActions';
import { preparePetUpload } from './petUpload';
import type { WorkbenchState } from '../useWorkbenchState';

const progressLabel: Record<CustomPetProgress['stage'], string> = {
  preparing: '正在准备绘图提示词',
  drawing: '正在加载绘图模型',
  cutout: '正在分离角色轮廓',
  motion: '正在识别可动部位并编排动作',
  review: '正在复核成图、轮廓和实际动作帧',
  repair: '正在按复核结果优化'
};

const issueText: Record<PetQualityIssue, string> = {
  subject: '主体或配色', anatomy: '角色结构', framing: '角色完整性', background: '背景残留',
  halo: '轮廓色边', fragmented: '轮廓碎片', motion: '动作部位', deformation: '动作变形',
  review_unavailable: '视觉复核暂未完成'
};
const preparation = ['准备输入', '绘制角色', '分离轮廓', '编排动作', '复核成品'] as const;
const stageOrder = ['preparing', 'drawing', 'cutout', 'motion', 'review'] as const;

function PetReview({ quality }: { quality: NonNullable<CustomPetDraft['quality']> }) {
  return <details className="pet-review" open={quality.status === 'needs_review'}>
    <summary>{quality.status === 'passed' ? '质量复核通过' : '有待确认的细节'} · {quality.attempts} 轮检查</summary>
    {quality.issues.length > 0 && <p>{quality.issues.map((issue) => issueText[issue]).join('、')}</p>}
    {quality.advice && <p>{quality.advice}</p>}
    {quality.revisions.length > 0 && <ul>{quality.revisions.map((revision, index) =>
      <li key={index}>{revision}</li>)}</ul>}
  </details>;
}

function PetGenerationProgress({ startedAt, source, progress, cancelling }: {
  startedAt: number; source: 'generated' | 'imported'; progress?: CustomPetProgress; cancelling?: boolean;
}) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const update = () => setSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const sampling = progress?.sampling;
  const title = cancelling ? '正在取消生成' : sampling ? `正在绘图 · 第 ${sampling.step} / ${sampling.total} 步`
    : progress?.revision || (source === 'imported' && progress?.stage === 'preparing' ? '正在读取参考图'
      : progressLabel[progress?.stage ?? 'preparing']);
  const elapsed = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  const current = progress?.stage === 'repair' ? 4 : stageOrder.indexOf(progress?.stage ?? 'preparing');
  return <div className="pet-generation-progress" data-stage={progress?.stage ?? 'preparing'}>
    <ol className="pet-generation-plan" aria-label="制作步骤">
      {preparation.map((step, index) => (source === 'generated' || index !== 1) &&
        <li key={step} aria-current={index === current ? 'step' : undefined} data-done={index < current}>{step}</li>)}
    </ol>
    <div className="pet-generation-label">
      <span role="status">{title}</span>
      <time dateTime={`PT${seconds}S`} aria-hidden="true">已用 {elapsed}</time>
    </div>
    <progress max={sampling?.total ?? 1} value={sampling?.step} aria-label="本地宠物生成进度" />
  </div>;
}

export default function PetStudioTab({ model }: { model: WorkbenchState }) {
  const {
    builtinChars, diyCanvasRef, diyDraft, flashBanner, setDiyDraft, setSettings, setSpriteDraft,
    settings, spriteDraft, petCreation, setPetCreation,
  } = model;
  const [removingBackground, setRemovingBackground] = useState(false);
  const [motionDraft, setMotionDraft] = useState<CustomPetDraft>();
  const [motionBusy, setMotionBusy] = useState(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  if (!settings) return null;

  const { prompt, name, draft, status, request, error, notice } = petCreation;
  const busy = status !== 'idle';
  const visible = settings.pet.visible !== false;
  const reviewPending = draft?.quality?.status === 'needs_review';
  const legacyPet = settings.pet.customCharacters.find((character) =>
    character.id === settings.pet.currentCharacter && typeof character.spriteUrl === 'string' &&
    character.spriteUrl.startsWith('petpilot-pet://') && character.cutout !== true);
  const selectedGenerated = settings.pet.customCharacters.find((character) =>
    character.id === settings.pet.currentCharacter && character.cutout === true &&
    typeof character.spriteUrl === 'string' && character.spriteUrl.startsWith('petpilot-pet://'));
  const editMotion = async () => {
    if (typeof selectedGenerated?.id !== 'string') return;
    setMotionBusy(true);
    try {
      setMotionDraft(await window.pilotAPI.editSavedPetMotion(selectedGenerated.id));
    } catch (failure) {
      flashBanner((failure as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, ''));
    } finally {
      setMotionBusy(false);
    }
  };
  const saveMotion = async () => {
    if (!motionDraft) return;
    setMotionBusy(true);
    try {
      setSettings(await window.pilotAPI.updateSavedPetMotion(motionDraft.id, motionDraft.motion));
      setMotionDraft(undefined);
      flashBanner('桌面宠物的动画已更新。');
    } catch (failure) {
      flashBanner((failure as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, ''));
    } finally {
      setMotionBusy(false);
    }
  };
  const removeBackground = async () => {
    if (typeof legacyPet?.id !== 'string') return;
    setRemovingBackground(true);
    try {
      setSettings(await window.pilotAPI.removeSavedPetBackground(legacyPet.id));
      flashBanner('已沿角色轮廓去除背景。');
    } catch (failure) {
      const message = (failure as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      flashBanner(message);
    } finally {
      setRemovingBackground(false);
    }
  };
  const makePet = async (file?: File) => {
    const id = crypto.randomUUID();
    const source = file ? 'imported' : 'generated';
    setPetCreation((previous) => ({ ...previous, status: 'generating', error: undefined, notice: undefined,
      request: { id, startedAt: Date.now(), source } }));
    try {
      const next = file ? await window.pilotAPI.importCustomPet(await preparePetUpload(file), prompt, id)
        : await window.pilotAPI.generateCustomPet(prompt, id);
      setPetCreation((previous) => previous.request?.id === id
        ? { ...previous, draft: next, request: undefined, status: 'idle',
          name: file && !previous.name ? file.name.replace(/\.[^.]+$/, '').slice(0, 30) : previous.name } : previous);
    } catch (failure) {
      const message = (failure as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      const cancelled = message === '已取消生成。';
      setPetCreation((previous) => previous.request?.id === id
        ? { ...previous, request: undefined, status: 'idle', ...(cancelled ? { notice: message } : { error: message }) } : previous);
    }
  };

  const cancelGeneration = async () => {
    if (!request) return;
    setPetCreation((previous) => previous.request?.id === request.id
      ? { ...previous, request: { ...previous.request, cancelling: true } } : previous);
    try {
      await window.pilotAPI.cancelCustomPet(request.id);
    } catch {
      setPetCreation((previous) => previous.request?.id === request.id
        ? { ...previous, request: { ...previous.request, cancelling: false }, error: '暂时无法取消，请重试。' } : previous);
    }
  };

  const savePet = async (activate: boolean) => {
    if (!draft) return;
    setPetCreation((previous) => ({ ...previous, status: 'saving', error: undefined }));
    try {
      setSettings(await window.pilotAPI.saveCustomPet(draft.id, name, activate, draft.motion));
      setPetCreation((previous) => ({ ...previous, draft: undefined, name: '', status: 'idle' }));
      flashBanner(activate ? '宠物已保存并显示在桌面。' : '宠物已保存。');
    } catch (failure) {
      const message = (failure as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      setPetCreation((previous) => ({ ...previous, status: 'idle', error: message }));
    }
  };

  return (
    <div className="page-scroll">
      <div className="panel-card">
        <div className="pet-studio-heading">
          <h3>桌面宠物</h3>
          <label>
            <input type="checkbox" checked={visible} onChange={async (event) => {
              try {
                setSettings(await window.pilotAPI.updateSettings({ pet: { visible: event.target.checked } }));
              } catch {
                flashBanner('无法更新宠物显示状态，请重试。');
              }
            }} />
            显示桌面宠物
          </label>
        </div>
        <div className="char-grid">
          {[...builtinChars, ...(settings.pet.customCharacters || [])].map((c: any) => (
            <button
              type="button"
              key={c.id}
              aria-pressed={settings.pet.currentCharacter === c.id}
              className={`char-tile ${settings.pet.currentCharacter === c.id ? 'active' : ''}`}
              onClick={async () => {
                const next = await window.pilotAPI.updateSettings({
                  pet: { currentCharacter: c.id }
                });
                setSettings(next);
              }}
            >
              {typeof c.spriteUrl === 'string' && c.spriteUrl.startsWith('petpilot-pet://')
                ? <img className="pet-char-thumbnail" src={c.spriteUrl} alt="" loading="lazy" />
                : <span style={{ fontSize: 22 }} aria-hidden="true">{c.emoji || '🐾'}</span>}
              <span className="pet-char-description">
                <strong>{c.name}</strong>
                <span>
                  {c.subtitle || (c.type === 'sprite' ? '像素精灵图集' : '自定义萌宠')}
                </span>
              </span>
            </button>
          ))}
        </div>
        {selectedGenerated && !motionDraft && <button type="button" className="btn pet-remove-background"
          disabled={motionBusy || busy} onClick={editMotion}>
          {motionBusy ? '正在识别可动部位…' : Array.isArray(selectedGenerated.motion) ? '调整当前宠物动画' : '为当前宠物生成动画'}
        </button>}
        {selectedGenerated && visible && parsePetActions(selectedGenerated.actions).length > 0 &&
          <div className="pet-creator-actions" aria-label="在桌面播放角色动作">
            {parsePetActions(selectedGenerated.actions).map((action) => <button type="button" className="btn" key={action}
              onClick={() => void window.pilotAPI.playPetAction(action)}>{PET_ACTIONS[action]}</button>)}
          </div>}
        {motionDraft && <div className="pet-saved-motion">
          <PetMotionEditor key={motionDraft.id} src={motionDraft.previewUrl} parts={motionDraft.motion} actions={motionDraft.actions}
            onChange={(motion) => setMotionDraft({ ...motionDraft, motion })} />
          <div className="pet-creator-actions">
            <button type="button" className="btn" disabled={motionBusy} onClick={() => setMotionDraft(undefined)}>取消</button>
            <button type="button" className="btn btn-primary" disabled={motionBusy} onClick={saveMotion}>保存动画</button>
          </div>
        </div>}
        {legacyPet && <button type="button" className="btn pet-remove-background"
          disabled={removingBackground} onClick={removeBackground}>
          {removingBackground ? '正在去除背景…' : '去除当前宠物的背景'}
        </button>}
      </div>

      <section className="panel-card" aria-labelledby="generate-pet-heading">
        <h3 id="generate-pet-heading">离线制作宠物</h3>
        <div className="pet-creator">
          <div>
            <div className="form-field">
              <label htmlFor="custom-pet-prompt">描述角色和想要的动作</label>
              <textarea id="custom-pet-prompt" rows={4} maxLength={600}
                value={prompt} disabled={busy}
                placeholder="例如，戴围巾的小猫，平时摇尾巴，互动时扑跃"
                onChange={(event) => {
                  const value = event.target.value;
                  setPetCreation((previous) => ({ ...previous, prompt: value }));
                }}
              />
            </div>
            <div className="pet-creator-actions">
              <button type="button" className="btn btn-primary" disabled={busy || motionBusy || !prompt.trim()} onClick={() => void makePet()}>
                {status === 'generating' && request?.source === 'generated' ? '正在生成…' : draft?.source === 'generated' ? '重新生成' : '生成宠物'}
              </button>
              <button type="button" className="btn" disabled={busy || motionBusy} onClick={() => uploadInput.current?.click()}>
                上传图片
              </button>
              <input type="file" id="custom-pet-upload" aria-label="上传本地宠物图片" ref={uploadInput} hidden
                accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file && !busy && !motionBusy) void makePet(file);
                }} />
              {request && <button type="button" className="btn" disabled={request.cancelling || request.source === 'imported' && !request.progress} onClick={cancelGeneration}>
                取消生成
              </button>}
            </div>
            {request ? <PetGenerationProgress {...request} />
              : <p className="pet-creator-hint" role="status">{notice || '支持 PNG、JPG、WebP。上传时可只描述动作，图片在本机处理。'}</p>}
            {error && <p className="pet-creator-error" role="alert">{error}</p>}
          </div>
          {draft && <div className="pet-creator-preview">
            <PetMotionEditor key={draft.id} src={draft.previewUrl} parts={draft.motion} actions={draft.actions}
              onChange={(motion) => setPetCreation((previous) => ({ ...previous, draft: { ...draft, motion } }))} />
            {draft.quality && <PetReview quality={draft.quality} />}
            <div className="form-field">
              <label htmlFor="custom-pet-name">宠物名称</label>
              <input type="text" id="custom-pet-name" value={name} maxLength={30} disabled={busy}
                onChange={(event) => {
                  const value = event.target.value;
                  setPetCreation((previous) => ({ ...previous, name: value }));
                }}
              />
            </div>
            <div className="pet-creator-actions">
              <button type="button" className="btn" disabled={busy || !name.trim()} onClick={() => void savePet(false)}>
                {reviewPending ? '保存待确认稿' : '保存'}
              </button>
              <button type="button" id="custom-pet-save-and-use" className="btn btn-primary" disabled={busy || !name.trim()}
                onClick={() => void savePet(true)}>
                {reviewPending ? '使用当前预览' : '保存并使用'}
              </button>
            </div>
          </div>}
        </div>
      </section>

      <div className="panel-card">
        <h3>行为与提示</h3>
        <div className="grid-3" style={{ marginTop: 12 }}>
          <div className="form-field">
            <label>日常待机行为模式</label>
            <select
              value={settings.pet.behaviorMode}
              onChange={async (e) => {
                const next = await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, behaviorMode: e.target.value as any }
                });
                setSettings(next);
              }}
            >
              <option value="roam">🚶 自由溜达</option>
              <option value="chase">🖱️ 跟随鼠标</option>
              <option value="coding">💻 专注番茄钟陪工</option>
              <option value="sleep">💤 安静趴睡</option>
              <option value="pin">📌 原地悬停驻留</option>
            </select>
          </div>
          <div className="form-field">
            <label>宠物语音播报汇报</label>
            <select
              value={settings.pet.voiceSpeakEnabled ? 'on' : 'off'}
              onChange={async (e) => {
                const next = await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, voiceSpeakEnabled: e.target.value === 'on' }
                });
                setSettings(next);
              }}
            >
              <option value="off">🔇 仅气泡文字汇报</option>
              <option value="on">🔊 开启萌音 TTS 播报结论</option>
            </select>
          </div>
          <div className="form-field">
            <label>伴敲手速同步</label>
            <select
              value={settings.pet.keySyncEnabled ? 'on' : 'off'}
              onChange={async (e) => {
                const next = await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, keySyncEnabled: e.target.value === 'on' }
                });
                setSettings(next);
              }}
            >
              <option value="on">⌨️ 开启伴敲</option>
              <option value="off">关闭伴敲</option>
            </select>
          </div>
        </div>

        <div className="grid-3" style={{ marginTop: 12 }}>
          <div className="form-field">
            <label>👻 鼠标穿透模式（幽灵防遮挡 · Option+G）</label>
            <select
              value={settings.pet.ghostMode ? 'on' : 'off'}
              onChange={async (e) => {
                const nextGhost = e.target.value === 'on';
                const next = await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, ghostMode: nextGhost }
                });
                setSettings(next);
                flashBanner(
                  nextGhost
                    ? '👻 已开启鼠标穿透（随时可在此处、侧边栏顶部或按 Option+G 恢复！）'
                    : '✨ 已关闭鼠标穿透，桌面宠物恢复点击拖拽！'
                );
              }}
            >
              <option value="off">✨ 正常互动模式（可点击/拖拽/右键/投喂）</option>
              <option value="on">👻 幽灵鼠标穿透模式（半透明防遮挡）</option>
            </select>
          </div>

          <div className="settings-field">
            <label htmlFor="proactive-clipboard">剪贴板智能提示</label>
            <select id="proactive-clipboard" value={settings.pet.proactiveHintsEnabled === false ? 'off' : 'on'}
              onChange={async (event) => {
                setSettings(await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, proactiveHintsEnabled: event.target.value === 'on' }
                }));
              }}>
              <option value="on">开启</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div className="form-field">
            <label>✨ 全局划词灵爪悬浮伴侣（Option+Q）</label>
            <select
              value={settings.pet.selectionCompanionEnabled !== false ? 'on' : 'off'}
              onChange={async (e) => {
                const next = await window.pilotAPI.updateSettings({
                  pet: {
                    ...settings.pet,
                    selectionCompanionEnabled: e.target.value === 'on'
                  }
                });
                setSettings(next);
              }}
            >
              <option value="on">✨ 选中外部文字自动弹出（翻译/润色/解释/存记忆）</option>
              <option value="off">仅按 Option+Q 手动唤醒</option>
            </select>
          </div>

          <div className="form-field">
            <label>📐 桌面宠物缩放尺寸 ({Math.round((settings.pet.petScale || 1) * 100)}%)</label>
            <select
              value={String(settings.pet.petScale || 1)}
              onChange={async (e) => {
                const next = await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, petScale: Number(e.target.value) || 1 }
                });
                setSettings(next);
              }}
            >
              <option value="0.8">紧凑 80%</option>
              <option value="1">标准 100%</option>
              <option value="1.2">大号 120%</option>
              <option value="1.35">特大 135%</option>
            </select>
          </div>
        </div>
      </div>

      <div className="panel-card">
        <h3>🎨 可视化捏脸定制新形象</h3>
        <div className="studio-row">
          <div style={{ textAlign: 'center', background: 'var(--canvas)', borderRadius: 12, padding: 8 }}>
            <canvas ref={diyCanvasRef} style={{ width: 200, height: 200 }} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="grid-3">
              <div className="form-field">
                <label>形象名称</label>
                <input
                  type="text"
                  value={diyDraft.name}
                  onChange={(e) => setDiyDraft({ ...diyDraft, name: e.target.value })}
                />
              </div>
              <div className="form-field">
                <label>基础体型</label>
                <select
                  value={diyDraft.baseShape}
                  onChange={(e) => setDiyDraft({ ...diyDraft, baseShape: e.target.value })}
                >
                  <option value="bunny">🐰 垂耳兔</option>
                  <option value="cat">🐱 小猫咪</option>
                  <option value="fox">🦊 小狐狸</option>
                  <option value="shiba">🐶 小柴犬</option>
                  <option value="capybara">🦫 卡皮巴拉</option>
                  <option value="slime">👾 果冻史莱姆</option>
                </select>
              </div>
              <div className="form-field">
                <label>头顶配饰</label>
                <select
                  value={diyDraft.accessory}
                  onChange={(e) => setDiyDraft({ ...diyDraft, accessory: e.target.value })}
                >
                  <option value="crown">👑 金色小皇冠</option>
                  <option value="headset">🎧 霓虹耳机</option>
                  <option value="tangerine">🍊 幸运小橘子</option>
                  <option value="wizard">🧙 魔法尖帽</option>
                  <option value="halo">😇 天使光环</option>
                  <option value="ribbon">🎀 蝴蝶结</option>
                  <option value="none">无配饰</option>
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
              <label>
                主毛色{' '}
                <input
                  type="color"
                  value={diyDraft.primary}
                  onChange={(e) => setDiyDraft({ ...diyDraft, primary: e.target.value })}
                />
              </label>
              <label>
                肚皮色{' '}
                <input
                  type="color"
                  value={diyDraft.belly}
                  onChange={(e) => setDiyDraft({ ...diyDraft, belly: e.target.value })}
                />
              </label>
              <label>
                点缀色{' '}
                <input
                  type="color"
                  value={diyDraft.earInner}
                  onChange={(e) => setDiyDraft({ ...diyDraft, earInner: e.target.value })}
                />
              </label>
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  const newChar = {
                    id: `diy_${Date.now()}`,
                    type: 'procedural',
                    ...diyDraft,
                    secondary: diyDraft.primary,
                    accent: diyDraft.earInner,
                    blush: 'rgba(255, 112, 148, 0.48)'
                  };
                  const next = await window.pilotAPI.updateSettings({
                    pet: {
                      ...settings.pet,
                      customCharacters: [...(settings.pet.customCharacters || []), newChar],
                      currentCharacter: newChar.id
                    }
                  });
                  setSettings(next);
                }}
              >
                ✨ 保存并立即变身
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="panel-card">
        <h3>👾 导入外部 PNG 像素精灵图集</h3>
        <div className="grid-3">
          <div className="form-field">
            <label>选择 PNG 精灵图集文件</label>
            <input
              type="file"
              accept="image/png,image/webp,image/gif"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const reader = new FileReader();
                reader.onload = (ev) => {
                  if (typeof ev.target?.result === 'string') {
                    setSpriteDraft((d) => ({
                      ...d,
                      name: f.name.replace(/\.[^.]+$/, '').slice(0, 14) || d.name,
                      imageDataUrl: ev.target!.result as string
                    }));
                  }
                };
                reader.readAsDataURL(f);
              }}
            />
          </div>
          <div className="form-field">
            <label>角色名称</label>
            <input
              type="text"
              value={spriteDraft.name}
              onChange={(e) => setSpriteDraft({ ...spriteDraft, name: e.target.value })}
            />
          </div>
          <div className="form-field">
            <label>图集行数 × 列数</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="number"
                min={1}
                value={spriteDraft.rows}
                onChange={(e) =>
                  setSpriteDraft({ ...spriteDraft, rows: Number(e.target.value) || 1 })
                }
              />
              <input
                type="number"
                min={1}
                value={spriteDraft.cols}
                onChange={(e) =>
                  setSpriteDraft({ ...spriteDraft, cols: Number(e.target.value) || 1 })
                }
              />
            </div>
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!spriteDraft.imageDataUrl}
            onClick={async () => {
              const r = spriteDraft.rows;
              const c = spriteDraft.cols;
              const spriteChar = {
                id: `sprite_${Date.now()}`,
                type: 'sprite',
                name: spriteDraft.name,
                emoji: spriteDraft.emoji,
                imageDataUrl: spriteDraft.imageDataUrl,
                rows: r,
                cols: c,
                fps: spriteDraft.fps,
                spriteScale: spriteDraft.spriteScale,
                animMap: {
                  idle: { row: 0, frames: c },
                  walk: { row: Math.min(r - 1, 1), frames: c },
                  tap: { row: Math.min(r - 1, 2), frames: c },
                  happy: { row: Math.min(r - 1, 3), frames: c }
                }
              };
              const next = await window.pilotAPI.updateSettings({
                pet: {
                  ...settings.pet,
                  customCharacters: [...(settings.pet.customCharacters || []), spriteChar],
                  currentCharacter: spriteChar.id
                }
              });
              setSettings(next);
            }}
          >
            🚀 导入并切换为该像素宠物
          </button>
        </div>
      </div>
    </div>
  );
}
