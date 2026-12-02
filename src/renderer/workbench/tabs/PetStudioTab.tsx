import React, { useEffect, useRef, useState } from 'react';
import type { AppSettings } from '../../../shared/types';

const PetStudioTab: React.FC<{
  settings: AppSettings;
  setSettings: (s: AppSettings) => void;
  flashBanner: (msg: string) => void;
}> = ({ settings, setSettings, flashBanner }) => {
  const diyCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [diyDraft, setDiyDraft] = useState({
    name: '星云奶兔',
    emoji: '🐰',
    baseShape: 'bunny',
    accessory: 'crown',
    primary: '#FFAEC9',
    belly: '#FFF7FA',
    earInner: '#FF7597',
    eyeColor: '#381626',
    outline: '#4A2033'
  });

  const [spriteDraft, setSpriteDraft] = useState({
    name: '外部像素精灵',
    emoji: '👾',
    imageDataUrl: '',
    rows: 4,
    cols: 4,
    fps: 7,
    spriteScale: 2.75
  });

  const builtinChars = window.PetCatalog ? Object.values(window.PetCatalog.BUILTIN_CHARACTERS) : [];

  useEffect(() => {
    let raf = 0;
    const cv = diyCanvasRef.current;
    if (!cv || !window.PetCatalog) return;
    const dpr = Math.max(2, window.devicePixelRatio || 2);
    cv.width = 200 * dpr;
    cv.height = 200 * dpr;
    const c = cv.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);

    const start = performance.now();
    const render = (now: number) => {
      const t = (now - start) / 1000;
      c.clearRect(0, 0, 200, 200);
      window.PetCatalog.drawCharacter(
        c,
        {
          type: 'procedural',
          ...diyDraft,
          secondary: diyDraft.primary,
          accent: diyDraft.earInner,
          blush: 'rgba(255, 112, 148, 0.48)'
        },
        100,
        178,
        {
          time: t,
          mode: 'roam',
          motion: 'idle',
          facing: 1,
          lookX: Math.sin(t * 1.4) * 0.45,
          lookY: 0.1
        }
      );
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [diyDraft]);

  return (
    <div className="page-scroll">
      <div className="panel-card">
        <h3>🎭 切换桌面宠物化身与智能感知开关</h3>
        <div className="char-grid">
          {[...builtinChars, ...(settings.pet.customCharacters || [])].map((c: any) => (
            <div
              key={c.id}
              className={`char-tile ${settings.pet.currentCharacter === c.id ? 'active' : ''}`}
              onClick={async () => {
                const next = await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, currentCharacter: c.id }
                });
                setSettings(next);
              }}
            >
              <span style={{ fontSize: 22 }}>{c.emoji || '🐾'}</span>
              <div>
                <div style={{ fontWeight: 700 }}>{c.name}</div>
                <div style={{ fontSize: 11, color: '#94a3b8' }}>
                  {c.type === 'sprite' ? '像素精灵图集' : c.subtitle || '自定义萌宠'}
                </div>
              </div>
            </div>
          ))}
        </div>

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
            <label>💡 主动情境感知“灵光灯泡”</label>
            <select
              value={settings.pet.proactiveHintsEnabled !== false ? 'on' : 'off'}
              onChange={async (e) => {
                const next = await window.pilotAPI.updateSettings({
                  pet: { ...settings.pet, proactiveHintsEnabled: e.target.value === 'on' }
                });
                setSettings(next);
              }}
            >
              <option value="on">💡 开启（复制报错/JSON/外文时亮灯提示）</option>
              <option value="off">关闭主动灯泡提示</option>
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
              <option value="on">✨ 选中外部文字自动弹出</option>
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
          <div style={{ textAlign: 'center', background: '#0b1120', borderRadius: 12, padding: 8 }}>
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
};

export default PetStudioTab;
