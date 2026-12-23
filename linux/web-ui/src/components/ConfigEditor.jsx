import React, { useEffect, useMemo, useRef, useState } from 'react';
import { apiJson } from '../api.js';
import { configIndex, selectConfig } from '../utils/configIndex.js';
import { ToolQuickInsertBar, insertTextAtCursor } from './ToolsManagePanel.jsx';

const PROMPT_TOOL_PATHS = new Set(['persona.roleText', 'persona.customRules']);

function PromptTextareaWithTools({ value, placeholder, onChange, config, peerId, botId, label }) {
  const taRef = useRef(null);
  return (
    <div className="col" style={{ gap: 6, width: '100%' }}>
      <ToolQuickInsertBar
        peerId={peerId}
        botId={botId}
        config={config}
        onPickTool={(toolId) => insertTextAtCursor(taRef.current, value ?? '', toolId, onChange)}
      />
      <textarea
        ref={taRef}
        aria-label={label}
        className="f-textarea"
        rows={5}
        value={value ?? ''}
        placeholder={placeholder || ''}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function getByPath(obj, dotted) {
  if (!obj || !dotted) return undefined;
  let cur = obj;
  for (const part of dotted.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(obj, dotted, value) {
  const clone = structuredClone(obj || {});
  const parts = dotted.split('.');
  let cur = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return clone;
}

export default function ConfigEditor({ schema, config, onChange, onSave, saving, peerId, botId,
  qqOnly = false, initialQuery = '', onNavigate, title, subtitle }) {
  const index = useMemo(() => configIndex(schema), [schema]);
  const [activeGroupId, setActiveGroupId] = useState(qqOnly ? 'group-0' : 'group-1');
  const [tierMode, setTierMode] = useState('all');
  const [presets, setPresets] = useState([]);
  const [presetMsg, setPresetMsg] = useState('');
  const [undoStack, setUndoStack] = useState([]);
  const [query, setQuery] = useState(initialQuery);
  const searching = Boolean(query.trim());
  const { groups, active, pages, sections, count } = useMemo(() => selectConfig(index,
    { query, groupId: activeGroupId, basic: tierMode === 'basic', qqOnly }),
  [index, query, activeGroupId, tierMode, qqOnly]);
  const searchRef = useRef(null);
  const rootRef = useRef(null);

  useEffect(() => {
    if (qqOnly) return;
    apiJson('/api/host/presets').then((r) => {
      if (Array.isArray(r?.presets)) setPresets(r.presets);
    }).catch(() => {});
  }, [qqOnly]);

  const applyPreset = (preset) => {
    if (!preset?.patch) return;
    const mergeSafe = (dst, src) => {
      const out = structuredClone(dst || {});
      for (const [k, v] of Object.entries(src)) {
        if (['providers', 'providerKeys', 'allow', 'deny', 'persona', 'customPersonas', 'onebot', 'server', 'mcp'].includes(k)) continue;
        if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
          out[k] = mergeSafe(out[k], v);
        } else {
          out[k] = structuredClone(v);
        }
      }
      return out;
    };
    const next = mergeSafe(config, preset.patch);
    next.behaviorPreset = preset.id;
    setUndoStack((prev) => [...prev.slice(-19), { label: `套用预设「${preset.name}」`, snapshot: structuredClone(config || {}) }]);
    onChange(next);
    setPresetMsg(`已套用预设「${preset.name}」（保留 Key/白名单/人设），可点「撤销修改」还原或点「保存并重载」生效`);
  };

  const exportPresetJson = async () => {
    try {
      const r = await apiJson('/api/host/presets/export', {
        method: 'POST',
        body: JSON.stringify({ config, name: config?.behaviorPreset || '自定义行为预设' })
      });
      const text = JSON.stringify(r?.preset || {}, null, 2);
      await navigator.clipboard?.writeText(text);
      setPresetMsg('已复制脱敏行为预设 JSON 到剪贴板（不含任何密钥与白名单）');
    } catch (err) {
      setPresetMsg(`导出失败：${err.message}`);
    }
  };

  const importPresetJson = async () => {
    const raw = window.prompt('请粘贴脱敏行为预设 JSON（自动过滤密钥与白名单）：');
    if (!raw || !raw.trim()) return;
    try {
      const parsed = JSON.parse(raw);
      const r = await apiJson('/api/host/presets/import', {
        method: 'POST',
        body: JSON.stringify({ preset: parsed })
      });
      if (r?.preset?.patch) applyPreset(r.preset);
    } catch (err) {
      setPresetMsg(`导入失败：${err.message}`);
    }
  };

  useEffect(() => {
    const onKey = (e) => {
      // 仅当前可见标签页响应 Ctrl+S / Ctrl+F，杜绝后台隐藏标签页误保存
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!saving && index.total) onSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onSave, saving, index.total]);

  const updateField = (path, val) => {
    setUndoStack((prev) => [...prev.slice(-19), { label: path, snapshot: structuredClone(config || {}) }]);
    onChange(setByPath(config, path, val));
  };

  const handleUndo = () => {
    setUndoStack((prev) => {
      if (!prev.length) return prev;
      const last = prev[prev.length - 1];
      onChange(last.snapshot);
      setPresetMsg(`已撤销最近一次修改（${last.label}）`);
      return prev.slice(0, -1);
    });
  };

  const renderField = (f) => {
    const raw = getByPath(config, f.path);
    const factor = f.factor && f.factor > 0 ? f.factor : 1;
    if (f.readOnly) return <span className="muted">{String(raw ?? f.values?.[0] ?? '—')}（只读）</span>;

    if (f.type === 'bool') {
      const checked = raw === undefined ? Boolean(f.defBool) : Boolean(raw);
      return (
        <label className="row" style={{ cursor: 'pointer' }}>
          <input type="checkbox" aria-label={f.label} checked={checked} onChange={(e) => updateField(f.path, e.target.checked)} />
          <span className="muted">{checked ? '已开启' : '已关闭'}</span>
        </label>
      );
    }

    if (f.type === 'int' || f.type === 'dec') {
      const display = raw === undefined || raw === null ? '' : Number((Number(raw) / factor).toFixed(4));
      return (
        <input
          className="f-input"
          type="number"
          aria-label={f.label}
          step={f.type === 'dec' ? '0.01' : '1'}
          value={display}
          placeholder={f.hasRange ? `${f.min} ~ ${f.max}` : ''}
          onChange={(e) => {
            if (e.target.value === '') return;
            const num = Number(e.target.value) * factor;
            updateField(f.path, f.type === 'int' ? Math.round(num) : num);
          }}
        />
      );
    }

    if (f.type === 'enum' && Array.isArray(f.values)) {
      // 旧配置未存档位时显示核心默认值，选中后仍写数字；其他枚举保持原来的字符串语义。
      const expressionLevel = f.path === 'sticker.encourage' || f.path === 'sticker.kaomojiEncourage';
      return (
        <select className="f-select" aria-label={f.label}
          value={raw ?? (expressionLevel ? 2 : f.values[0] ?? '')}
          onChange={(e) => updateField(f.path, expressionLevel ? Number(e.target.value) : e.target.value)}>
          {f.values.map((v, i) => (
            <option key={v} value={v}>{(f.valueLabels && f.valueLabels[i]) || v}</option>
          ))}
        </select>
      );
    }

    if (f.type === 'multi') {
      if (PROMPT_TOOL_PATHS.has(f.path)) {
        return (
          <PromptTextareaWithTools
            peerId={peerId} botId={botId} label={f.label}
            value={raw ?? ''}
            placeholder={f.placeholder || ''}
            config={config}
            onChange={(nextVal) => updateField(f.path, nextVal)}
          />
        );
      }
      return (
        <textarea
          className="f-textarea"
          rows={3}
          aria-label={f.label}
          value={raw ?? ''}
          placeholder={f.placeholder || ''}
          onChange={(e) => updateField(f.path, e.target.value)}
        />
      );
    }

    if (f.type === 'list') {
      const arr = Array.isArray(raw) ? raw : [];
      return (
        <input
          className="f-input"
          value={arr.join(', ')}
          aria-label={f.label}
          placeholder="多项以英文逗号分隔"
          onChange={(e) => updateField(f.path, e.target.value.split(',').map((s) => s.trim()).filter(Boolean))}
        />
      );
    }

    if (f.type === 'map') {
      const text = raw && typeof raw === 'object' ? JSON.stringify(raw) : '{}';
      return (
        <input
          key={`${f.path}:${text}`}
          className="f-input mono"
          defaultValue={text}
          aria-label={f.label}
          placeholder='JSON 映射，如 {"123456": 0.3}'
          onBlur={(e) => {
            try {
              const parsed = JSON.parse(e.target.value || '{}');
              if (JSON.stringify(parsed) !== text) updateField(f.path, parsed);
            } catch {}
          }}
        />
      );
    }

    return (
      <input
        className="f-input"
        aria-label={f.label}
        value={raw ?? ''}
        placeholder={f.placeholder || ''}
        onChange={(e) => updateField(f.path, e.target.value)}
      />
    );
  };

  return (
    <div ref={rootRef} className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <div className="f-card">
        <div className="row-between">
          <div>
            <div style={{ fontWeight: 600, fontSize: 15 }}>
              {title} · {index.groups.length} 组 {index.total} 项
            </div>
            <div className="caption">{subtitle}</div>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {!searching && <div className="segmented" role="group" aria-label="显示范围">
              <button aria-pressed={tierMode === 'all'} className={`segmented-btn ${tierMode === 'all' ? 'active' : ''}`} onClick={() => setTierMode('all')}>
                完整分组
              </button>
              <button aria-pressed={tierMode === 'basic'} className={`segmented-btn ${tierMode === 'basic' ? 'active' : ''}`} onClick={() => setTierMode('basic')}>
                常用快捷
              </button>
            </div>}
            <input
              ref={searchRef}
              type="search"
              className="f-input"
              style={{ width: 260, maxWidth: '100%' }}
              placeholder="搜索全部分组、路径、专页 (Ctrl+F)"
              aria-label="搜索全部配置与专页"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="f-btn" disabled={saving || undoStack.length === 0} onClick={handleUndo} title="撤销最近一次配置更改（对齐手机端逆向撤销）">
              ↶ 撤销 ({undoStack.length})
            </button>
            <button className="f-btn primary" disabled={saving || !index.total} onClick={onSave} title="保存并热重载 (Ctrl+S)">
              {saving ? '保存中…' : '保存并重载'}
            </button>
          </div>
        </div>
        {presets.length > 0 && (
          <div className="row-between" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--colorNeutralStroke2)', flexWrap: 'wrap', gap: 8 }}>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="caption" style={{ fontWeight: 600 }}>行为场景预设：</span>
              {presets.map((p) => (
                <button
                  key={p.id}
                  className={`f-btn sm ${(config?.behaviorPreset || 'daily-friend') === p.id ? 'primary' : 'subtle'}`}
                  title={p.summary}
                  onClick={() => applyPreset(p)}
                >
                  {p.name}
                </button>
              ))}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button className="f-btn sm subtle" onClick={exportPresetJson}>导出脱敏 JSON</button>
              <button className="f-btn sm subtle" onClick={importPresetJson}>导入预设</button>
            </div>
          </div>
        )}
        {presetMsg && <div className="caption" style={{ marginTop: 6, color: 'var(--colorBrandForeground1)' }}>{presetMsg}</div>}
        {!searching && ['core', 'qq'].map(owner => {
          const owned = groups.filter(g => g.owner === owner);
          if (!owned.length) return null;
          return <div key={owner} className="row" style={{ marginTop: 'var(--spacingVerticalM)' }}>
            <strong>{owner === 'qq' ? 'QQ 相关' : '机器人本体'}</strong>
            {owned.map(g => <button key={g.id} aria-pressed={active?.id === g.id}
              className={`f-btn sm ${active?.id === g.id ? 'primary' : 'subtle'}`}
              onClick={() => setActiveGroupId(g.id)}>{g.title} ({g.count})</button>)}
          </div>;
        })}
        {onNavigate && pages.length > 0 && <div className="row" style={{ marginTop: 'var(--spacingVerticalM)' }}>
          <strong>专页</strong>
          {pages.map(p => (
            <button className="f-btn sm" key={p.id} onClick={() => onNavigate(p)}>{p.title}</button>
          ))}
        </div>}
        <div className="caption" role="status" style={{ marginTop: 'var(--spacingVerticalM)' }}>
          {!index.total ? '未取得配置目录，请刷新后重试。' : searching
            ? (count || pages.length ? `全部分组中找到 ${count} 项配置、${pages.length} 个专页` : '未找到匹配项，请尝试其他名称或路径。')
            : !count ? '该组没有常用项，请切换到「完整分组」。' : `当前分组显示 ${count} / ${active.count} 项`}
        </div>
      </div>

      {sections.map((sec, idx) => (
        <div className="f-card" key={`${sec.groupTitle}-${sec.title}-${idx}`}>
          <div className="f-card-header">
            <h2 className="f-card-title">{sec.owner === 'qq' ? 'QQ 相关' : '机器人本体'} / {sec.groupTitle} / {sec.title}</h2>
            <span className="f-pill">{sec.fields.length} 项</span>
          </div>
          {sec.note && <div className="caption" style={{ marginBottom: 10 }}>{sec.note}</div>}
          <div>
            {sec.fields.map((f) => (
              <div
                key={f.path}
                data-config-path={f.path}
                className="f-list-row"
                style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', overflowWrap: 'anywhere' }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{f.label}</div>
                  {f.hint && <div className="caption">{f.hint}</div>}
                  <div className="caption mono">{f.path}</div>
                </div>
                <div>{qqOnly && sec.owner !== 'qq'
                  ? <button className="f-btn sm" onClick={() => onNavigate({ id: 'global-config', query: f.path })}>在工作台定位</button>
                  : renderField(f)}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
